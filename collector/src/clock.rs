//! Linux boot-time scheduling and wall-clock cancellation detection.
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::path::Path;

pub const SECOND: u64 = 1_000_000_000;
const TOLERANCE: i128 = 2 * SECOND as i128;

pub fn nanos(id: libc::clockid_t) -> io::Result<u64> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    status(unsafe { libc::clock_gettime(id, &mut time) })?;
    Ok(time.tv_sec as u64 * SECOND + time.tv_nsec as u64)
}

pub fn status(result: libc::c_int) -> io::Result<()> {
    if result < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[derive(Clone, Copy)]
pub struct Time {
    pub boot: u64,
    pub wall: u64,
}

impl Time {
    pub fn now() -> io::Result<Self> {
        Ok(Self {
            boot: nanos(libc::CLOCK_BOOTTIME)?,
            wall: nanos(libc::CLOCK_REALTIME)?,
        })
    }

    pub fn offset(self) -> i128 {
        i128::from(self.wall) - i128::from(self.boot)
    }
}

pub struct Timer(File);

impl Timer {
    pub fn boot(first: u64) -> io::Result<Self> {
        let timer = Self::open(libc::CLOCK_BOOTTIME)?;
        timer.arm(first, SECOND, libc::TFD_TIMER_ABSTIME)?;
        Ok(timer)
    }

    pub fn wall() -> io::Result<Self> {
        let timer = Self::open(libc::CLOCK_REALTIME)?;
        timer.arm_wall()?;
        Ok(timer)
    }

    fn open(id: libc::clockid_t) -> io::Result<Self> {
        let fd = unsafe { libc::timerfd_create(id, libc::TFD_NONBLOCK | libc::TFD_CLOEXEC) };
        status(fd)?;
        Ok(Self(unsafe { File::from_raw_fd(fd) }))
    }

    fn arm(&self, first: u64, interval: u64, flags: libc::c_int) -> io::Result<()> {
        let timespec = |time| libc::timespec {
            tv_sec: (time / SECOND) as _,
            tv_nsec: (time % SECOND) as _,
        };
        let time = libc::itimerspec {
            it_value: timespec(first),
            it_interval: timespec(interval),
        };
        status(unsafe { libc::timerfd_settime(self.fd(), flags, &time, std::ptr::null_mut()) })
    }

    fn arm_wall(&self) -> io::Result<()> {
        loop {
            let first = nanos(libc::CLOCK_REALTIME)? + 86_400 * SECOND;
            match self.arm(
                first,
                0,
                libc::TFD_TIMER_ABSTIME | libc::TFD_TIMER_CANCEL_ON_SET,
            ) {
                // Linux installs the new timer even when reporting a concurrent clock step.
                Err(error) if error.raw_os_error() == Some(libc::ECANCELED) => continue,
                result => return result,
            }
        }
    }

    pub fn fd(&self) -> RawFd {
        self.0.as_raw_fd()
    }

    pub fn expirations(&mut self) -> io::Result<u64> {
        let mut bytes = [0; 8];
        loop {
            match self.0.read(&mut bytes) {
                Ok(8) => return Ok(u64::from_ne_bytes(bytes)),
                Ok(0) => return Err(io::Error::from_raw_os_error(libc::ECANCELED)),
                Ok(_) => return Err(io::Error::other("short timerfd read")),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(0),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
    }

    pub fn clock_changed(&mut self) -> io::Result<bool> {
        wall_event(self.expirations(), || self.arm_wall())
    }
}

fn wall_event(
    expirations: io::Result<u64>,
    rearm: impl FnOnce() -> io::Result<()>,
) -> io::Result<bool> {
    let changed = match expirations {
        Ok(0) => return Ok(false),
        Ok(_) => false,
        Err(error) if error.raw_os_error() == Some(libc::ECANCELED) => true,
        Err(error) => return Err(error),
    };
    rearm()?;
    Ok(changed)
}

pub fn kernel_uuid(path: &Path) -> io::Result<u128> {
    let id = fs::read_to_string(path)?.trim().replace('-', "");
    if id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return u128::from_str_radix(&id, 16).map_err(io::Error::other);
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid kernel UUID",
    ))
}

/// Encode the full UUID as 22 unpadded base64url characters.
fn compact_uuid(id: u128) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut text = String::with_capacity(22);
    for shift in (2..128).step_by(6).rev() {
        text.push(char::from(ALPHABET[((id >> shift) & 63) as usize]));
    }
    text.push(char::from(ALPHABET[((id & 3) << 4) as usize]));
    text
}

pub struct Timeline {
    boot_id: String,
    incarnation: String,
    segment: u64,
    offset: i128,
}

impl Timeline {
    pub fn new(boot_id: u128, incarnation: u128, now: Time) -> Self {
        Self {
            boot_id: compact_uuid(boot_id),
            incarnation: compact_uuid(incarnation),
            segment: 0,
            offset: now.offset(),
        }
    }

    pub fn id(&self) -> String {
        format!("{}.{}.{:x}", self.boot_id, self.incarnation, self.segment)
    }

    pub fn observe(&mut self, now: Time, cancelled: bool) -> bool {
        if cancelled || (now.offset() - self.offset).abs() > TOLERANCE {
            self.segment += 1;
            self.offset = now.offset();
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeline_uses_the_full_ids_in_a_bounded_ascii_string() {
        let now = Time { boot: 0, wall: 0 };
        let mut timeline = Timeline::new(0, u128::MAX, now);
        timeline.segment = u64::MAX;
        assert_eq!(
            timeline.id(),
            "AAAAAAAAAAAAAAAAAAAAAA._____________________w.ffffffffffffffff"
        );
        assert_eq!(timeline.id().len(), 62);
    }

    #[test]
    fn cancellation_and_expiry_rearm_the_wall_timer() {
        let mut rearms = 0;
        let mut rearm = || {
            rearms += 1;
            Ok(())
        };
        assert!(!wall_event(Ok(0), &mut rearm).unwrap());
        assert!(!wall_event(Ok(1), &mut rearm).unwrap());
        assert!(
            wall_event(
                Err(io::Error::from_raw_os_error(libc::ECANCELED)),
                &mut rearm
            )
            .unwrap()
        );
        assert_eq!(rearms, 2);
    }
}
