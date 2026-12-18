//! Host sources are opened once and sampled with offset-zero reads.
use crate::wire::{Kind, Series, Values};
use std::collections::BTreeMap;
use std::fs::File;
use std::io;
use std::os::unix::fs::FileExt;
use std::path::Path;

/// Maximum online CPUs supported so even the largest schema fits with payload margin.
pub const MAX_ONLINE_CPUS: usize = 64;
pub const MAX_CPU_NUMBER: u32 = 8191;

struct Source(Option<File>);

impl Source {
    fn open(root: &Path, path: &str) -> Self {
        Self(File::open(root.join(path)).ok())
    }

    fn read<'a>(&self, buffer: &'a mut Vec<u8>) -> Option<&'a str> {
        let file = self.0.as_ref()?;
        let mut offset = 0;
        loop {
            match file.read_at(&mut buffer[offset..], offset as u64) {
                Ok(0) => return std::str::from_utf8(&buffer[..offset]).ok(),
                Ok(count) => offset += count,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return None,
            }
            if offset == buffer.len() {
                buffer.resize(buffer.len() * 2, 0);
            }
        }
    }
}

pub struct Host {
    stat: Source,
    online: Source,
    memory: Source,
    load: Source,
    cpu_pressure: Source,
    memory_pressure: Source,
    io_pressure: Source,
    buffer: Vec<u8>,
    cpus: Vec<u32>,
    series: Vec<Series>,
}

impl Host {
    pub fn open(proc: &Path, sys: &Path) -> Self {
        let mut host = Self {
            stat: Source::open(proc, "stat"),
            online: Source::open(sys, "devices/system/cpu/online"),
            memory: Source::open(proc, "meminfo"),
            load: Source::open(proc, "loadavg"),
            cpu_pressure: Source::open(proc, "pressure/cpu"),
            memory_pressure: Source::open(proc, "pressure/memory"),
            io_pressure: Source::open(proc, "pressure/io"),
            buffer: vec![0; 4096],
            cpus: Vec::new(),
            series: Vec::new(),
        };
        host.update_schema(Vec::new());
        host
    }

    fn update_schema(&mut self, cpus: Vec<u32>) {
        use Kind::{Counter, Gauge};
        let mut series = Vec::new();
        let mut add = |field: String, kind, unit: &str, scale| {
            series.push(Series {
                id: format!("machine:{field}"),
                subject: "machine".into(),
                field,
                kind,
                unit: unit.into(),
                scale,
            });
        };
        for cpu in &cpus {
            add(format!("cpu{cpu}.busy"), Counter, "jiffies", 1);
            add(format!("cpu{cpu}.total"), Counter, "jiffies", 1);
        }
        add("memory.used".into(), Gauge, "KiB", 1);
        add("memory.total".into(), Gauge, "KiB", 1);
        add("load1".into(), Gauge, "load", 100);
        add("workloads.excluded".into(), Gauge, "count", 1);
        for (resource, levels) in [
            ("cpu", &["some"][..]),
            ("memory", &["some", "full"][..]),
            ("io", &["some", "full"][..]),
        ] {
            for level in levels {
                add(format!("psi.{resource}.{level}"), Counter, "us", 1);
            }
        }
        self.series = series;
        self.cpus = cpus;
    }

    pub fn sample(&mut self) -> io::Result<(&[Series], Values)> {
        let cpu_rows = self
            .stat
            .read(&mut self.buffer)
            .map(cpu_rows)
            .unwrap_or_default();
        let online = self
            .online
            .read(&mut self.buffer)
            .and_then(online_cpus)
            .or_else(|| (!cpu_rows.is_empty()).then(|| cpu_rows.keys().copied().collect()));
        if let Some(cpus) = online {
            if let Some(cpu) = cpus.iter().find(|cpu| **cpu > MAX_CPU_NUMBER) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "online CPU number {cpu} exceeds the supported maximum of {MAX_CPU_NUMBER}"
                    ),
                ));
            }
            if cpus.len() > MAX_ONLINE_CPUS {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "{} online CPUs exceed the supported cap of {MAX_ONLINE_CPUS}",
                        cpus.len()
                    ),
                ));
            }
            if cpus != self.cpus {
                self.update_schema(cpus);
            }
        }

        let mut values: Values = self
            .cpus
            .iter()
            .flat_map(|cpu| cpu_rows.get(cpu).copied().unwrap_or([None, None]))
            .collect();
        let memory = self.memory.read(&mut self.buffer).unwrap_or("");
        let total = memory_kib(memory, "MemTotal:");
        let used = total
            .zip(memory_kib(memory, "MemAvailable:"))
            .and_then(|(total, available)| {
                (available <= total).then(|| (total - available) as u64)
            });
        values.extend([used, total.map(|n| n as u64)]);
        values.push(self.load.read(&mut self.buffer).and_then(load1));
        values.push(None);
        for (source, full) in [
            (&self.cpu_pressure, false),
            (&self.memory_pressure, true),
            (&self.io_pressure, true),
        ] {
            let text = source.read(&mut self.buffer).unwrap_or("");
            values.push(pressure(text, "some"));
            if full {
                values.push(pressure(text, "full"));
            }
        }
        Ok((&self.series, values))
    }
}

fn cpu_rows(text: &str) -> BTreeMap<u32, [Option<u64>; 2]> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let cpu = fields.next()?.strip_prefix("cpu")?.parse().ok()?;
            let fields: [Option<u64>; 8] = std::array::from_fn(|_| fields.next()?.parse().ok());
            let sum = |indices: &[usize]| {
                indices
                    .iter()
                    .try_fold(0_u64, |sum, &index| sum.checked_add(fields[index]?))
            };
            Some((
                cpu,
                [sum(&[0, 1, 2, 5, 6, 7]), sum(&[0, 1, 2, 3, 4, 5, 6, 7])],
            ))
        })
        .collect()
}

fn online_cpus(text: &str) -> Option<Vec<u32>> {
    let mut cpus = Vec::new();
    for range in text.trim().split(',') {
        let (first, last) = range.split_once('-').unwrap_or((range, range));
        let (first, last) = (first.parse::<u32>().ok()?, last.parse::<u32>().ok()?);
        if first > last {
            return None;
        }
        if last > MAX_CPU_NUMBER {
            return Some(vec![last]);
        }
        cpus.extend(first..=last);
    }
    cpus.sort_unstable();
    cpus.dedup();
    Some(cpus)
}

fn memory_kib(text: &str, key: &str) -> Option<i64> {
    let mut fields = text
        .lines()
        .find_map(|line| line.strip_prefix(key))?
        .split_whitespace();
    let value: i64 = fields.next()?.parse().ok()?;
    (value >= 0 && fields.next()? == "kB").then_some(value)
}

fn load1(text: &str) -> Option<u64> {
    let (whole, fraction) = text.split_whitespace().next()?.split_once('.')?;
    if fraction.len() != 2 {
        return None;
    }
    let value = whole
        .parse::<i64>()
        .ok()?
        .checked_mul(100)?
        .checked_add(fraction.parse().ok()?)?;
    (value >= 0).then_some(value as u64)
}

fn pressure(text: &str, level: &str) -> Option<u64> {
    for line in text
        .split_inclusive('\n')
        .filter(|line| line.ends_with('\n'))
    {
        let mut fields = line.split_whitespace();
        if fields.next() == Some(level) {
            return fields
                .find_map(|field| field.strip_prefix("total="))?
                .parse()
                .ok();
        }
    }
    None
}
