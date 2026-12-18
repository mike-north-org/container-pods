use crate::clock::status;
use crate::ring::Ring;
use crate::wire::{End, Frame, MAX_REQUEST, Request, RequestLine, encode, invalid, read_frame};
use std::fs::{self, File, Metadata};
use std::io::{self, BufRead, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{MetadataExt, chown};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const MAX_CLIENTS: usize = 4;
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

pub struct Socket {
    pub listener: UnixListener,
    path: PathBuf,
    metadata: Metadata,
}

impl Socket {
    pub fn bind(path: &Path) -> io::Result<Self> {
        let directory = fs::metadata(
            path.parent()
                .filter(|dir| !dir.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?;
        if !directory.is_dir()
            || directory.uid() != unsafe { libc::geteuid() }
            || directory.mode() & 0o777 != 0o750
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "socket directory must be owned by the collector and have mode 0750",
            ));
        }
        // Serialize stale-path recovery among collectors using this directory.
        let lock = File::open(
            path.parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?;
        status(unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) })?;
        match fs::symlink_metadata(path) {
            Ok(metadata) => {
                use std::os::unix::fs::FileTypeExt;
                if !metadata.file_type().is_socket() {
                    return Err(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        "socket path exists and is not a socket",
                    ));
                }
                match UnixStream::connect(path) {
                    Ok(_) => {
                        return Err(io::Error::new(
                            io::ErrorKind::AddrInUse,
                            "a live collector is already listening on the socket",
                        ));
                    }
                    Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => {
                        let current = fs::symlink_metadata(path)?;
                        if current.dev() != metadata.dev() || current.ino() != metadata.ino() {
                            return Err(io::Error::new(
                                io::ErrorKind::AddrInUse,
                                "socket changed during stale socket probe",
                            ));
                        }
                        fs::remove_file(path)?;
                    }
                    Err(error) => return Err(error),
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        // The server is single-threaded. Restrict access as part of bind, before
        // changing the group to the one that owns the containing directory.
        let mask = unsafe { libc::umask(0o117) };
        let listener = UnixListener::bind(path);
        unsafe { libc::umask(mask) };
        let listener = listener?;
        let socket = Self {
            listener,
            path: path.into(),
            metadata: fs::symlink_metadata(path)?,
        };
        chown(path, None, Some(directory.gid()))?;
        socket.listener.set_nonblocking(true)?;
        Ok(socket)
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.path).is_ok_and(|current| {
            current.dev() == self.metadata.dev() && current.ino() == self.metadata.ino()
        }) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = size_of::<libc::ucred>() as libc::socklen_t;
    status(unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    })?;
    Ok(cred.uid)
}

fn configure_client(stream: &UnixStream) -> io::Result<usize> {
    // Linux doubles SO_SNDBUF. Keep that resulting socket buffer at 256 KiB.
    let size: libc::c_int = 128 * 1024;
    status(unsafe {
        libc::setsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_SNDBUF,
            (&size as *const libc::c_int).cast(),
            size_of_val(&size) as libc::socklen_t,
        )
    })?;
    let mut granted: libc::c_int = 0;
    let mut len = size_of_val(&granted) as libc::socklen_t;
    status(unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_SNDBUF,
            (&mut granted as *mut libc::c_int).cast(),
            &mut len,
        )
    })?;
    stream.set_nonblocking(true)?;
    // Linux AF_UNIX stream sends at most sndbuf/2 - 64 bytes in one skb.
    // Limit each write to that single allocation so a nonblocking send either
    // queues the entire frame unit or fails before queuing any bytes.
    Ok((granted as usize / 2).saturating_sub(64))
}

#[derive(Clone, Copy)]
enum Outgoing {
    Hello,
    Sample,
    ReplayEnd,
    Gap,
}

struct Pending {
    bytes: Arc<[u8]>,
    progress: Instant,
    kind: Outgoing,
}

struct Replay {
    next: u64,
    through: u64,
    gap: Option<(u64, u64)>,
    replay: bool,
}

enum State {
    Request(RequestLine, Instant),
    Opening {
        request: Option<Request>,
        plan: Option<Replay>,
    },
    Stream(Replay),
}

pub struct Client {
    stream: UnixStream,
    state: State,
    pending: Option<Pending>,
    max_atomic: usize,
}

impl Client {
    pub fn accept(stream: UnixStream, allowed: &[u32], now: Instant) -> io::Result<Option<Self>> {
        if !allowed.contains(&peer_uid(&stream)?) {
            return Ok(None);
        }
        let max_atomic = configure_client(&stream)?;
        Ok(Some(Self {
            stream,
            state: State::Request(RequestLine::default(), now),
            pending: None,
            max_atomic,
        }))
    }

    fn queue(&mut self, kind: Outgoing, bytes: Arc<[u8]>, now: Instant) {
        self.pending = Some(Pending {
            kind,
            bytes,
            progress: now,
        });
    }

    pub fn poll_fd(&self) -> libc::pollfd {
        let events = if self.pending.is_some() {
            libc::POLLOUT
        } else if matches!(self.state, State::Request(..)) {
            libc::POLLIN
        } else {
            0
        };
        poll_fd(self.stream.as_raw_fd(), events)
    }

    pub fn timeout(&self, now: Instant) -> Option<Duration> {
        if let Some(pending) = &self.pending {
            return Some(WRITE_TIMEOUT.saturating_sub(now - pending.progress));
        }
        if let State::Request(_, since) = self.state {
            return Some(REQUEST_TIMEOUT.saturating_sub(now - since));
        }
        None
    }

    pub fn prepare(
        &mut self,
        ring: &Ring,
        host: &str,
        timeline: &str,
        now: Instant,
    ) -> io::Result<bool> {
        if self
            .timeout(now)
            .is_some_and(|remaining| remaining.is_zero())
        {
            self.end(End::Evicted);
            return Ok(false);
        }
        if let State::Opening { request, plan } = &mut self.state
            && plan.is_none()
            && let Some(window) = ring.window()
        {
            let opening = window.opening(timeline, request.as_ref());
            let hello = Frame::Hello {
                host: host.into(),
                timeline: timeline.into(),
                oldest: window.oldest,
                newest: window.newest,
                opening: opening.mode,
            };
            let bytes = encode(&hello, &[])?;
            *plan = Some(Replay {
                next: opening.next,
                through: window.newest,
                gap: opening.gap,
                replay: true,
            });
            self.queue(Outgoing::Hello, bytes.into(), now);
        } else if let State::Stream(stream) = &mut self.state {
            let window = ring
                .window()
                .expect("streams have a timeline and a baseline");
            if stream.next < window.oldest {
                self.end(End::Evicted);
                return Ok(false);
            }
            if self.pending.is_none() {
                if let Some((first, last)) = stream.gap.take() {
                    self.queue(
                        Outgoing::Gap,
                        encode(&Frame::Gap { first, last }, &[])?.into(),
                        now,
                    );
                } else if stream.replay && stream.next > stream.through {
                    let bytes = encode(&Frame::ReplayEnd(stream.through), &[])?;
                    self.queue(Outgoing::ReplayEnd, bytes.into(), now);
                } else if let Some(sample) = ring.get(stream.next) {
                    self.queue(Outgoing::Sample, Arc::clone(sample), now);
                }
            }
        }
        Ok(true)
    }

    pub fn drive(&mut self, events: i16, _now: Instant) -> io::Result<()> {
        if events & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        if events & libc::POLLOUT != 0 {
            let pending = self
                .pending
                .as_mut()
                .expect("only poll for writes with pending bytes");
            if pending.bytes.len() > self.max_atomic {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "frame unit exceeds the granted socket send buffer",
                ));
            }
            let count = self.stream.write(&pending.bytes)?;
            if count != pending.bytes.len() {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "incomplete socket frame write",
                ));
            }
            match (&mut self.state, pending.kind) {
                (State::Opening { plan, .. }, Outgoing::Hello) => {
                    self.state = State::Stream(plan.take().expect("hello has a replay plan"));
                }
                (State::Stream(stream), Outgoing::Sample) => stream.next += 1,
                (State::Stream(stream), Outgoing::ReplayEnd) => stream.replay = false,
                (State::Stream(_), Outgoing::Gap) => {}
                _ => unreachable!("outgoing frame does not match the client state"),
            }
            self.pending = None;
        }
        if events & libc::POLLIN != 0
            && let State::Request(line, _) = &mut self.state
        {
            let mut bytes = [0; MAX_REQUEST];
            let remaining = MAX_REQUEST - line.as_bytes().len();
            let count = self.stream.read(&mut bytes[..remaining])?;
            if count == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            if line.push(&bytes[..count])? {
                self.state = State::Opening {
                    request: line.parse()?,
                    plan: None,
                };
            }
        }
        Ok(())
    }

    pub fn timeline_changed(&mut self) -> bool {
        match &mut self.state {
            State::Request(..) => true,
            State::Opening { plan, .. } => {
                // Keep the request, but discard an old hello before any of its bytes are sent.
                *plan = None;
                self.pending = None;
                true
            }
            _ => {
                self.end(End::TimelineChanged);
                false
            }
        }
    }

    pub fn end(&mut self, reason: End) {
        if matches!(self.state, State::Stream(_)) {
            let bytes = encode(&Frame::End(reason), &[]).expect("end fits in one frame");
            if bytes.len() <= self.max_atomic {
                let _ = self.stream.write(&bytes);
            }
        }
    }
}

pub fn poll_fd(fd: RawFd, events: i16) -> libc::pollfd {
    libc::pollfd {
        fd,
        events,
        revents: 0,
    }
}

pub fn poll(fds: &mut [libc::pollfd], timeout: i32) -> io::Result<()> {
    status(unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) })
}

pub fn relay(socket: &Path) -> io::Result<()> {
    let mut bytes = Vec::with_capacity(MAX_REQUEST);
    io::stdin()
        .lock()
        .take(MAX_REQUEST as u64)
        .read_until(b'\n', &mut bytes)?;
    let mut line = RequestLine::default();
    line.push(&bytes)?;
    line.parse()?;

    let mut stream = UnixStream::connect(socket)?;
    stream.write_all(line.as_bytes())?;
    forward_frames(&mut stream, &mut io::stdout().lock())
}

fn forward_frames(input: &mut impl Read, output: &mut impl Write) -> io::Result<()> {
    let mut first = true;
    // Flush each complete frame so live ticks are available immediately.
    while let Some(mut frame) = read_frame(input)? {
        if first && frame[1] != 1 {
            return Err(invalid("hello order"));
        }
        first = false;
        if frame[1] == 2 {
            let checkpoint = read_frame(input)?
                .filter(|next| next[1] == 3)
                .ok_or_else(|| invalid("schema was not followed by a checkpoint"))?;
            frame.extend(checkpoint);
        }
        output.write_all(&frame)?;
        output.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::OpeningMode;

    #[test]
    fn stale_socket_is_recovered_but_live_socket_is_preserved() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Command, Stdio};
        if let Some(path) = std::env::var_os("COLLECTOR_TEST_SOCKET_CHILD") {
            let _socket = Socket::bind(Path::new(&path)).unwrap();
            std::thread::sleep(Duration::from_secs(30));
            return;
        }
        struct TestDirectory(PathBuf);
        impl Drop for TestDirectory {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        struct TestChild(std::process::Child);
        impl Drop for TestChild {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let dir =
            std::env::temp_dir().join(format!("collector-socket-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let _directory = TestDirectory(dir.clone());
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o750)).unwrap();
        let path = dir.join("socket");
        let mut child = TestChild(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "transport::tests::stale_socket_is_recovered_but_live_socket_is_preserved",
                ])
                .env("COLLECTOR_TEST_SOCKET_CHILD", &path)
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        for _ in 0..500 {
            if path.exists() {
                break;
            }
            assert!(child.0.try_wait().unwrap().is_none());
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(path.exists());
        let before = fs::symlink_metadata(&path).unwrap();
        let error = Socket::bind(&path).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::AddrInUse);
        assert!(error.to_string().contains("live collector"));
        assert_eq!(fs::symlink_metadata(&path).unwrap().ino(), before.ino());
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        let recovered = Socket::bind(&path).unwrap();
        drop(recovered);
        assert!(!path.exists());
    }

    #[test]
    fn small_send_buffer_drops_before_an_oversized_schema_unit() {
        let now = Instant::now();
        let (server, mut reader) = UnixStream::pair().unwrap();
        let mut client = Client::accept(server, &[unsafe { libc::geteuid() }], now)
            .unwrap()
            .unwrap();
        let size: libc::c_int = 4096;
        status(unsafe {
            libc::setsockopt(
                client.stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_SNDBUF,
                (&size as *const libc::c_int).cast(),
                size_of_val(&size) as libc::socklen_t,
            )
        })
        .unwrap();
        let mut granted: libc::c_int = 0;
        let mut len = size_of_val(&granted) as libc::socklen_t;
        status(unsafe {
            libc::getsockopt(
                client.stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_SNDBUF,
                (&mut granted as *mut libc::c_int).cast(),
                &mut len,
            )
        })
        .unwrap();
        client.max_atomic = (granted as usize / 2).saturating_sub(64);
        let mut ring = Ring::new(crate::ring::CAPACITY);
        let series: Vec<_> = (0..256)
            .map(|cpu| crate::wire::Series {
                id: format!("machine:cpu{cpu}.busy"),
                subject: "machine".into(),
                field: format!("cpu{cpu}.busy"),
                kind: crate::wire::Kind::Counter,
                unit: "jiffies".into(),
                scale: 1,
            })
            .collect();
        let mut unit = encode(
            &Frame::Schema {
                revision: 1,
                series: series.clone(),
            },
            &[],
        )
        .unwrap();
        unit.extend(
            encode(
                &Frame::Checkpoint {
                    revision: 1,
                    seq: 0,
                    wall: 0,
                    boot: 0,
                    breaks: vec![false; series.len()],
                    values: vec![Some(0); series.len()],
                },
                &series,
            )
            .unwrap(),
        );
        assert!(unit.len() > client.max_atomic);
        ring.append(0, 1, unit, true);
        reader.write_all(b"null\n").unwrap();
        client.drive(libc::POLLIN, now).unwrap();
        client.prepare(&ring, "host", "timeline", now).unwrap();
        client.drive(libc::POLLOUT, now).unwrap();
        client.prepare(&ring, "host", "timeline", now).unwrap();
        assert!(client.drive(libc::POLLOUT, now).is_err());
        drop(client);
        let mut decoder = crate::wire::Decoder::default();
        assert!(matches!(
            decoder.read(&mut reader).unwrap(),
            Some(Frame::Hello { .. })
        ));
        assert!(read_frame(&mut reader).unwrap().is_none());
    }

    #[test]
    fn relay_only_forwards_complete_schema_pairs() {
        let hello = encode(
            &Frame::Hello {
                host: "host".into(),
                timeline: "timeline".into(),
                oldest: 0,
                newest: 0,
                opening: OpeningMode::Cold,
            },
            &[],
        )
        .unwrap();
        let schema = encode(
            &Frame::Schema {
                revision: 1,
                series: Vec::new(),
            },
            &[],
        )
        .unwrap();
        let end = encode(&Frame::End(End::Shutdown), &[]).unwrap();
        let mut bytes = [hello.as_slice(), schema.as_slice(), end.as_slice()].concat();
        let mut output = Vec::new();
        assert!(forward_frames(&mut bytes.as_slice(), &mut output).is_err());
        assert_eq!(output, hello);

        let checkpoint = encode(
            &Frame::Checkpoint {
                revision: 1,
                seq: 0,
                wall: 0,
                boot: 0,
                breaks: Vec::new(),
                values: Vec::new(),
            },
            &[],
        )
        .unwrap();
        bytes = [hello, schema, checkpoint, end].concat();
        output.clear();
        forward_frames(&mut bytes.as_slice(), &mut output).unwrap();
        assert_eq!(output, bytes);
    }
}
