//! Sampling of an admitted cgroup using its caller-supplied identifier.
use crate::wire::{Kind, Series, Values};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::PathBuf;
use std::sync::Arc;

const MAX_IO_DEVICES: usize = 1;

/// An opaque identifier and its verified cgroup binding.
#[derive(Clone)]
pub struct Subject {
    /// Identifier used verbatim in emitted series.
    pub id: String,
    /// Absolute path to the selected cgroup.
    pub cgroup: PathBuf,
    /// Expected inode, or zero when the binding is unavailable.
    pub inode: u64,
}

/// Samples a binding while retaining schema and continuity across reads.
pub struct Group {
    /// Current identity and binding for this group.
    entry: Subject,
    root: PathBuf,
    /// Held directory when the binding has been opened and verified.
    pub directory: Option<File>,
    sources: BTreeMap<String, File>,
    /// Most recently observed schema, retained when a source disappears.
    pub fields: Vec<(String, Kind, String)>,
    fresh: bool,
    /// Caller-assigned admission order, retained across replacements.
    pub admitted: Option<u64>,
    columns: Arc<Vec<Series>>,
    /// Whether observed devices exceed the supported series limit.
    pub io_overflow: bool,
}
impl Group {
    /// The identity and binding remain fixed for the lifetime of this group.
    ///
    /// ```compile_fail
    /// # use container_pods_collector::group::{Group, Subject};
    /// # let mut group = Group::open(Subject { id: "a".into(), cgroup: "/missing".into(), inode: 0 }, "/".into());
    /// group.subject().id = "b".into();
    /// ```
    ///
    /// ```compile_fail
    /// # use container_pods_collector::group::{Group, Subject};
    /// # let mut group = Group::open(Subject { id: "a".into(), cgroup: "/missing".into(), inode: 0 }, "/".into());
    /// group.entry.id = "b".into();
    /// ```
    pub fn subject(&self) -> &Subject {
        &self.entry
    }
    /// Prepare a group; source files are opened lazily when sampled.
    pub fn open(entry: Subject, root: PathBuf) -> Self {
        let mut group = Self {
            entry,
            root,
            directory: None,
            sources: BTreeMap::new(),
            fields: vec![
                ("cpu.usage_usec".into(), Kind::Counter, "us".into()),
                ("memory.current".into(), Kind::Gauge, "bytes".into()),
                ("memory.anon".into(), Kind::Gauge, "bytes".into()),
                ("memory.file".into(), Kind::Gauge, "bytes".into()),
            ],
            fresh: true,
            admitted: None,
            columns: Arc::new(Vec::new()),
            io_overflow: false,
        };
        group.update_columns();
        group
    }
    /// Rebuild columns after restoring a retained schema.
    pub fn update_columns(&mut self) {
        let subject = &self.entry.id;
        self.columns = Arc::new(crate::subject::series(subject, &self.fields));
    }
    fn valid(&self) -> bool {
        self.directory.as_ref().is_some_and(|file| {
            let resolved = fs::canonicalize(format!("/proc/self/fd/{}", file.as_raw_fd())).ok();
            file.metadata()
                .ok()
                .zip(fs::metadata(&self.entry.cgroup).ok())
                .is_some_and(|(held, path)| {
                    held.is_dir()
                        && held.ino() == self.entry.inode
                        && path.ino() == self.entry.inode
                        && held.dev() == path.dev()
                        && resolved.is_some_and(|resolved| resolved.starts_with(&self.root))
                })
        })
    }
    fn reopen(&mut self) {
        if self.entry.inode == 0 {
            return;
        }
        self.directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&self.entry.cgroup)
            .ok()
            .filter(|file| {
                file.metadata()
                    .ok()
                    .is_some_and(|m| m.is_dir() && m.ino() == self.entry.inode)
                    && fs::canonicalize(format!("/proc/self/fd/{}", file.as_raw_fd()))
                        .is_ok_and(|path| path.starts_with(&self.root))
            });
        self.sources.clear();
        if let Some(dir) = &self.directory {
            let base = PathBuf::from(format!("/proc/self/fd/{}", dir.as_raw_fd()));
            for name in [
                "cpu.stat",
                "cpu.max",
                "memory.current",
                "memory.stat",
                "io.stat",
                "cpu.pressure",
                "memory.pressure",
                "io.pressure",
            ] {
                if let Ok(file) = File::open(base.join(name)) {
                    self.sources.insert(name.into(), file);
                }
            }
            self.fresh = true;
        }
    }
    fn read(&self, name: &str) -> Option<String> {
        let file = self.sources.get(name)?;
        let mut bytes = vec![0; 4096];
        let mut offset = 0;
        loop {
            match file.read_at(&mut bytes[offset..], offset as u64) {
                Ok(0) => return String::from_utf8(bytes[..offset].to_vec()).ok(),
                Ok(n) => offset += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return None,
            }
            if offset == bytes.len() {
                if offset >= 1024 * 1024 {
                    return None;
                }
                bytes.resize(offset * 2, 0);
            }
        }
    }
    pub fn sample(&mut self) -> (Arc<Vec<Series>>, Values, Vec<bool>) {
        let mut valid = self.valid();
        if self.directory.is_some() && !valid {
            self.directory = None;
            self.sources.clear();
        }
        if self.directory.is_none() {
            self.reopen();
            valid = self.valid();
        }
        let cpu = valid
            .then(|| self.read("cpu.stat"))
            .flatten()
            .unwrap_or_default();
        let memory = valid
            .then(|| self.read("memory.stat"))
            .flatten()
            .unwrap_or_default();
        let io = valid.then(|| self.read("io.stat")).flatten();
        let quota = valid.then(|| self.read("cpu.max")).flatten().and_then(|s| {
            let value = s.split_whitespace().next()?;
            if value == "max" {
                Some(false)
            } else {
                value.parse::<u64>().ok().map(|_| true)
            }
        });
        if valid {
            let mut fields = vec![("cpu.usage_usec".into(), Kind::Counter, "us".into())];
            if quota.unwrap_or_else(|| {
                self.fields
                    .iter()
                    .any(|(field, _, _)| field == "cpu.throttled_count")
            }) {
                fields.extend([
                    ("cpu.throttled_count".into(), Kind::Counter, "count".into()),
                    ("cpu.throttled_usec".into(), Kind::Counter, "us".into()),
                ]);
            }
            for name in ["memory.current", "memory.anon", "memory.file"] {
                fields.push((name.into(), Kind::Gauge, "bytes".into()));
            }
            if let Some(io) = &io {
                let devices: BTreeSet<_> = io
                    .lines()
                    .filter_map(|line| line.split_whitespace().next())
                    .filter_map(|id| {
                        let (a, b) = id.split_once(':')?;
                        Some((a.parse::<u32>().ok()?, b.parse::<u32>().ok()?))
                    })
                    .collect();
                self.io_overflow = devices.len() > MAX_IO_DEVICES;
                for (major, minor) in devices.into_iter().take(MAX_IO_DEVICES) {
                    for name in ["rbytes", "wbytes"] {
                        fields.push((
                            format!("io.{major}:{minor}.{name}"),
                            Kind::Counter,
                            "bytes".into(),
                        ));
                    }
                }
            } else {
                fields.extend(
                    self.fields
                        .iter()
                        .filter(|(name, _, _)| name.starts_with("io."))
                        .cloned(),
                );
            }
            for (resource, levels) in [
                ("cpu", &["some"][..]),
                ("memory", &["some", "full"][..]),
                ("io", &["some", "full"][..]),
            ] {
                if self.sources.contains_key(&format!("{resource}.pressure")) {
                    for level in levels {
                        fields.push((
                            format!("psi.{resource}.{level}"),
                            Kind::Counter,
                            "us".into(),
                        ));
                    }
                }
            }
            if self.fields != fields {
                self.fields = fields;
                self.update_columns();
            }
        }
        let mut values = Vec::new();
        for (field, _, _) in &self.fields {
            let value = if !valid {
                None
            } else if field == "cpu.usage_usec" {
                key(&cpu, "usage_usec")
            } else if field == "cpu.throttled_count" {
                (quota == Some(true))
                    .then(|| key(&cpu, "nr_throttled"))
                    .flatten()
            } else if field == "cpu.throttled_usec" {
                (quota == Some(true))
                    .then(|| key(&cpu, "throttled_usec"))
                    .flatten()
            } else if field == "memory.current" {
                self.read("memory.current")
                    .and_then(|s| s.trim().parse().ok())
            } else if let Some(name) = field.strip_prefix("memory.") {
                key(&memory, name)
            } else if let Some(rest) = field.strip_prefix("io.") {
                let (device, name) = rest.split_once('.').unwrap();
                io.as_deref()
                    .and_then(|s| {
                        s.lines()
                            .find(|line| line.split_whitespace().next() == Some(device))
                    })
                    .and_then(|line| {
                        line.split_whitespace()
                            .find_map(|part| part.strip_prefix(&format!("{name}="))?.parse().ok())
                    })
            } else if let Some(rest) = field.strip_prefix("psi.") {
                let (resource, level) = rest.split_once('.').unwrap();
                self.read(&format!("{resource}.pressure")).and_then(|s| {
                    s.lines()
                        .find(|line| line.split_whitespace().next() == Some(level))
                        .and_then(|line| {
                            line.split_whitespace()
                                .find_map(|part| part.strip_prefix("total=")?.parse().ok())
                        })
                })
            } else {
                None
            };
            values.push(value);
        }
        let breaks = values.iter().map(|v| self.fresh && v.is_some()).collect();
        if valid {
            self.fresh = false;
        }
        (self.columns.clone(), values, breaks)
    }
}
fn key(text: &str, name: &str) -> Option<u64> {
    text.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        (parts.next()? == name)
            .then(|| parts.next()?.parse().ok())
            .flatten()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subject_identifier_survives_sampling() {
        let mut group = Group::open(
            Subject {
                id: "free form / identifier".into(),
                cgroup: "/missing".into(),
                inode: 0,
            },
            "/".into(),
        );
        let (columns, _, _) = group.sample();
        assert_eq!(group.subject().id, "free form / identifier");
        assert!(!columns.is_empty());
        assert!(
            columns
                .iter()
                .all(|column| column.subject == "free form / identifier")
        );
    }
}
