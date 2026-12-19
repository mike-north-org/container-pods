//! LXD requests and verification of process cgroup bindings.
use serde_json::Value;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

/// Paths used to resolve an instance binding.
pub struct Config {
    pub socket: PathBuf,
    pub cgroup: PathBuf,
    pub proc: PathBuf,
}

/// Classify an instance's state, preserving absent or malformed state as unknown.
pub fn running(instance: &Value) -> Option<bool> {
    instance
        .get("status")
        .and_then(Value::as_str)
        .map(|status| status == "Running")
}

/// Fetch the available projects from the local service.
pub fn projects(socket: &Path) -> io::Result<Value> {
    get(socket, "/1.0/projects?recursion=1")
}

/// Fetch instance records for a project, including their current state.
pub fn instances(socket: &Path, project: &str) -> io::Result<Value> {
    get(
        socket,
        &format!("/1.0/instances?recursion=2&project={}", escape(project)),
    )
}

/// A process identity and cgroup binding captured for later revalidation.
pub struct Binding {
    pub path: PathBuf,
    pub inode: u64,
    init: u64,
    start: u64,
    project: String,
    instance: String,
}

impl Binding {
    /// The service identity whose process and cgroup were verified.
    pub fn identity(&self) -> (&str, &str) {
        (&self.project, &self.instance)
    }
}

/// The outcome for one project and instance, including its exclusion reason.
pub struct Resolution {
    pub project: String,
    pub instance: String,
    pub binding: io::Result<Binding>,
}

/// Resolve one instance while retaining its identity on both success and failure.
pub fn resolve(
    config: &Config,
    root: &Path,
    project: &str,
    instance: &str,
    record: &Value,
) -> Resolution {
    Resolution {
        project: project.to_owned(),
        instance: instance.to_owned(),
        binding: verify(config, root, project, instance, record),
    }
}

/// Resolve an instance's process and cgroup; errors explain its exclusion.
pub fn verify(
    config: &Config,
    root: &Path,
    project: &str,
    name: &str,
    instance: &Value,
) -> io::Result<Binding> {
    if running(instance) != Some(true) {
        return Err(invalid("instance is not running"));
    }
    let init = state_pid(config, project, name, instance)?;
    let start = start_time(&config.proc, init)?;
    let (path, inode) = binding(config, init, root)?;
    Ok(Binding {
        path,
        inode,
        init,
        start,
        project: project.to_owned(),
        instance: name.to_owned(),
    })
}

/// Detect replacement of either the process or its cgroup before publication.
pub fn unchanged(config: &Config, root: &Path, found: &Binding) -> bool {
    let value = get(
        &config.socket,
        &format!(
            "/1.0/instances/{}/state?project={}",
            escape(&found.instance),
            escape(&found.project)
        ),
    );
    value
        .ok()
        .and_then(|value| value.pointer("/metadata/pid").and_then(Value::as_u64))
        == Some(found.init)
        && start_time(&config.proc, found.init).ok() == Some(found.start)
        && binding(config, found.init, root).ok() == Some((found.path.clone(), found.inode))
        && fs::metadata(&found.path)
            .ok()
            .map(|metadata| metadata.ino())
            == Some(found.inode)
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_owned())
}

pub fn escape(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

pub fn get(socket: &Path, path: &str) -> io::Result<Value> {
    let mut stream = UnixStream::connect(socket)?;
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    write!(
        stream,
        "GET {path} HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n"
    )?;
    let mut bytes = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "LXD response timed out"))?;
        stream.set_read_timeout(Some(remaining))?;
        let mut buffer = [0; 8192];
        let n = stream.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..n]);
        if bytes.len() > 4 * 1024 * 1024 {
            return Err(invalid("LXD response too large"));
        }
    }
    let split = bytes
        .windows(4)
        .position(|s| s == b"\r\n\r\n")
        .ok_or_else(|| invalid("invalid HTTP response"))?;
    let header =
        std::str::from_utf8(&bytes[..split]).map_err(|_| invalid("invalid HTTP headers"))?;
    let mut lines = header.lines();
    let status = lines.next().ok_or_else(|| invalid("missing HTTP status"))?;
    if !status.starts_with("HTTP/1.0 200 ") && !status.starts_with("HTTP/1.1 200 ") {
        return Err(invalid("LXD HTTP error"));
    }
    let body = &bytes[split + 4..];
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("transfer-encoding") {
                return Err(invalid("unsupported transfer encoding"));
            }
            if name.eq_ignore_ascii_case("content-length")
                && value.trim().parse::<usize>().ok() != Some(body.len())
            {
                return Err(invalid("incomplete HTTP body"));
            }
        }
    }
    let value: Value = serde_json::from_slice(body)?;
    if value.get("type").and_then(Value::as_str) != Some("sync")
        || value.get("status_code").and_then(Value::as_u64) != Some(200)
    {
        return Err(invalid("LXD API error"));
    }
    Ok(value)
}

pub fn mount_root(proc: &Path) -> io::Result<(PathBuf, PathBuf)> {
    let text = fs::read_to_string(proc.join("self/mountinfo"))?;
    for line in text.lines() {
        let Some((left, right)) = line.split_once(" - ") else {
            continue;
        };
        if right.split_whitespace().next() == Some("cgroup2") {
            let root = left
                .split_whitespace()
                .nth(3)
                .ok_or_else(|| invalid("invalid mountinfo"))?;
            let decoded = root
                .replace("\\040", " ")
                .replace("\\011", "\t")
                .replace("\\012", "\n")
                .replace("\\134", "\\");
            let mount = left
                .split_whitespace()
                .nth(4)
                .ok_or_else(|| invalid("invalid mountinfo"))?;
            let mount = mount
                .replace("\\040", " ")
                .replace("\\011", "\t")
                .replace("\\012", "\n")
                .replace("\\134", "\\");
            return Ok((PathBuf::from(decoded), PathBuf::from(mount)));
        }
    }
    Err(invalid("cgroup2 mount missing"))
}

pub fn start_time(proc: &Path, pid: u64) -> io::Result<u64> {
    let stat = fs::read_to_string(proc.join(pid.to_string()).join("stat"))?;
    stat.rsplit_once(')')
        .and_then(|(_, fields)| fields.split_whitespace().nth(19))
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| invalid("invalid PID start time"))
}

pub fn binding(config: &Config, pid: u64, root: &Path) -> io::Result<(PathBuf, u64)> {
    let text = fs::read_to_string(config.proc.join(pid.to_string()).join("cgroup"))?;
    let path = text
        .lines()
        .find_map(|line| line.strip_prefix("0::"))
        .ok_or_else(|| invalid("unified cgroup missing"))?;
    let path = Path::new(path);
    let rel = path
        .strip_prefix(root)
        .map_err(|_| invalid("cgroup outside mount root"))?;
    if rel.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(invalid("invalid cgroup path"));
    }
    let init = config.cgroup.join(rel);
    let payload = if init.file_name().is_some_and(|name| name == "init.scope") {
        init.parent().ok_or_else(|| invalid("missing payload"))?
    } else {
        init.as_path()
    };
    if payload == config.cgroup || !payload.starts_with(&config.cgroup) {
        return Err(invalid("no verified payload boundary"));
    }
    let metadata = fs::metadata(payload)?;
    if !metadata.is_dir() {
        return Err(invalid("payload is not a directory"));
    }
    Ok((payload.to_path_buf(), metadata.ino()))
}

pub fn metadata(value: &Value) -> io::Result<&Vec<Value>> {
    value
        .get("metadata")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("invalid LXD metadata"))
}

pub fn pid(instance: &Value) -> Option<u64> {
    instance
        .pointer("/state/pid")
        .and_then(Value::as_u64)
        .filter(|p| *p > 0)
}

pub fn state_pid(config: &Config, project: &str, name: &str, instance: &Value) -> io::Result<u64> {
    if let Some(pid) = pid(instance) {
        return Ok(pid);
    }
    let value = get(
        &config.socket,
        &format!(
            "/1.0/instances/{}/state?project={}",
            escape(name),
            escape(project)
        ),
    )?;
    value
        .pointer("/metadata/pid")
        .and_then(Value::as_u64)
        .filter(|p| *p > 0)
        .ok_or_else(|| invalid("invalid instance PID"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Consume a bounded request header so server behavior does not depend on socket read boundaries.
    fn read_request_headers(reader: &mut impl Read) -> io::Result<Vec<u8>> {
        const LIMIT: usize = 1024;
        let mut request = Vec::new();
        while request.len() < LIMIT {
            let mut byte = [0; 1];
            if reader.read(&mut byte)? == 0 {
                return Ok(request);
            }
            request.push(byte[0]);
            if request.ends_with(b"\r\n\r\n") {
                return Ok(request);
            }
        }
        Err(invalid("request headers too large"))
    }

    #[test]
    fn request_headers_handle_short_reads_eof_and_limit() {
        struct OneByte<R>(R);
        impl<R: Read> Read for OneByte<R> {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.0.read(&mut buf[..1])
            }
        }

        let request = b"GET / HTTP/1.0\r\nHost: local\r\n\r\n";
        assert_eq!(
            read_request_headers(&mut OneByte(&request[..])).unwrap(),
            request
        );
        assert_eq!(
            read_request_headers(&mut &b"incomplete"[..]).unwrap(),
            b"incomplete"
        );
        assert!(read_request_headers(&mut &vec![b'x'; 1025][..]).is_err());
    }

    #[test]
    fn recheck_uses_verified_identity() {
        let root = std::env::temp_dir().join(format!(
            "identity-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let cg = root.join("cg");
        let proc = root.join("proc");
        fs::create_dir_all(cg.join("payload")).unwrap();
        fs::create_dir_all(proc.join("42")).unwrap();
        fs::write(proc.join("42/cgroup"), "0::/payload\n").unwrap();
        fs::write(
            proc.join("42/stat"),
            format!("42 (x) {} 7", "0 ".repeat(19)),
        )
        .unwrap();
        let config = Config {
            socket: root.join("socket"),
            cgroup: cg,
            proc,
        };
        let record = serde_json::json!({"status":"Running", "state":{"pid":42}});
        let found = verify(&config, Path::new("/"), "p", "a", &record).unwrap();
        assert_eq!(found.identity(), ("p", "a"));
        let listener = UnixListener::bind(&config.socket).unwrap();
        let worker = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_request_headers(&mut stream).unwrap();
            let request = String::from_utf8_lossy(&request);
            assert!(request.starts_with("GET /1.0/instances/a/state?project=p "));
            stream.write_all(b"HTTP/1.0 404 Not Found\r\n\r\n").unwrap();
        });
        assert!(!unchanged(&config, Path::new("/"), &found));
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);

    #[test]
    fn instance_state_distinguishes_absent_from_stopped() {
        assert_eq!(
            running(&serde_json::json!({"status": "Running"})),
            Some(true)
        );
        assert_eq!(
            running(&serde_json::json!({"status": "Stopped"})),
            Some(false)
        );
        assert_eq!(running(&serde_json::json!({})), None);
    }

    #[test]
    fn verification_excludes_nonrunning_instance() {
        let config = Config {
            socket: "/missing".into(),
            cgroup: "/missing".into(),
            proc: "/missing".into(),
        };
        let instance = serde_json::json!({"status": "Stopped", "state": {"pid": 42}});
        assert_eq!(
            verify(&config, Path::new("/"), "p", "i", &instance)
                .err()
                .unwrap()
                .to_string(),
            "instance is not running"
        );
    }

    #[test]
    fn exclusion_retains_instance_identity() {
        let config = Config {
            socket: "/missing".into(),
            cgroup: "/missing".into(),
            proc: "/missing".into(),
        };
        let instance = serde_json::json!({"status": "Stopped"});
        let result = resolve(&config, Path::new("/"), "p", "i", &instance);
        assert_eq!(
            (result.project.as_str(), result.instance.as_str()),
            ("p", "i")
        );
        assert_eq!(
            result.binding.err().unwrap().to_string(),
            "instance is not running"
        );
    }

    #[test]
    fn missing_process_is_excluded() {
        let config = Config {
            socket: "/missing".into(),
            cgroup: "/missing".into(),
            proc: "/missing".into(),
        };
        let instance = serde_json::json!({"status": "Running", "state": {"pid": 42}});
        assert!(verify(&config, Path::new("/"), "project", "instance", &instance).is_err());
    }
    #[test]
    fn binding_uses_payload_with_or_without_init_scope_and_io() {
        let root = std::env::temp_dir().join(format!(
            "collector-binding-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let cg = root.join("cg");
        let proc = root.join("proc");
        fs::create_dir_all(cg.join("payload/init.scope")).unwrap();
        fs::create_dir_all(proc.join("42")).unwrap();
        fs::write(cg.join("cpu.stat"), "usage_usec 9\n").unwrap();
        fs::write(cg.join("io.stat"), "8:0 rbytes=9\n").unwrap();
        let config = Config {
            socket: root.join("socket"),
            cgroup: cg.clone(),
            proc: proc.clone(),
        };
        fs::write(proc.join("42/cgroup"), "0::/payload/init.scope\n").unwrap();
        assert_eq!(
            binding(&config, 42, Path::new("/")).unwrap().0,
            cg.join("payload")
        );
        fs::write(proc.join("42/cgroup"), "0::/payload\n").unwrap();
        assert_eq!(
            binding(&config, 42, Path::new("/")).unwrap().0,
            cg.join("payload")
        );
        fs::write(cg.join("payload/io.stat"), "").unwrap();
        assert_eq!(
            binding(&config, 42, Path::new("/")).unwrap().0,
            cg.join("payload")
        );
        fs::write(proc.join("42/cgroup"), "0::/\n").unwrap();
        assert!(binding(&config, 42, Path::new("/")).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_invalid_oversized_and_slow_responses() {
        for response in 0..3 {
            let dir = std::env::temp_dir().join(format!(
                "collector-lxd-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&dir).unwrap();
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
            let socket = dir.join("socket");
            let listener = UnixListener::bind(&socket).unwrap();
            let server = std::thread::spawn(move || {
                let (mut connection, _) = listener.accept().unwrap();
                read_request_headers(&mut connection).unwrap();
                match response {
                    0 => {
                        let _ = connection.write_all(b"garbage");
                    }
                    1 => {
                        let _ = connection.write_all(&vec![b'x'; 4 * 1024 * 1024 + 1]);
                    }
                    _ => std::thread::sleep(Duration::from_millis(2200)),
                }
            });
            assert!(get(&socket, "/1.0/projects?recursion=1").is_err());
            server.join().unwrap();
            fs::remove_dir_all(dir).unwrap();
        }
    }
}
