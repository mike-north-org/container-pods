//! The request line precedes hello and is bounded independently of frames.
use super::{Request, invalid, valid_timeline};
use std::io;

pub const MAX_REQUEST: usize = 256;
const MALFORMED: &str = "malformed request";

#[derive(Default)]
pub struct RequestLine {
    bytes: Vec<u8>,
}

impl RequestLine {
    /// Accept bytes through the first LF, including it in the limit.
    pub fn push(&mut self, bytes: &[u8]) -> io::Result<bool> {
        if self.bytes.last() == Some(&b'\n') {
            return Ok(true);
        }
        let prefix = &bytes[..bytes.len().min(MAX_REQUEST - self.bytes.len())];
        if let Some(lf) = prefix.iter().position(|&byte| byte == b'\n') {
            self.bytes.extend_from_slice(&prefix[..=lf]);
            return Ok(true);
        }
        self.bytes.extend_from_slice(prefix);
        if self.bytes.len() == MAX_REQUEST {
            return Err(invalid("oversized request line"));
        }
        Ok(false)
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn parse(&self) -> io::Result<Option<Request>> {
        let bytes = self
            .bytes
            .strip_suffix(b"\n")
            .ok_or_else(|| invalid("unterminated request line"))?;
        let line = std::str::from_utf8(bytes).map_err(|_| invalid("invalid request UTF-8"))?;
        if line == "null" {
            return Ok(None);
        }
        let (timeline, tail) = line
            .strip_prefix("{\"timeline\":\"")
            .and_then(|tail| tail.split_once("\",\"seq\":\""))
            .ok_or_else(|| invalid(MALFORMED))?;
        let (seq, revision) = tail
            .strip_suffix("\"}")
            .and_then(|tail| tail.split_once("\",\"revision\":\""))
            .ok_or_else(|| invalid(MALFORMED))?;
        if timeline.contains(['"', '\\']) || !plain_decimal(seq) || !plain_decimal(revision) {
            return Err(invalid(MALFORMED));
        }
        if !valid_timeline(timeline) {
            return Err(invalid("invalid request timeline"));
        }
        let uint = |digits: &str| digits.parse().map_err(|_| invalid("request u64 overflow"));
        Ok(Some(Request {
            timeline: timeline.into(),
            seq: uint(seq)?,
            revision: uint(revision)?,
        }))
    }
}

fn plain_decimal(digits: &str) -> bool {
    !digits.is_empty()
        && (digits.len() == 1 || !digits.starts_with('0'))
        && digits.bytes().all(|byte| byte.is_ascii_digit())
}
