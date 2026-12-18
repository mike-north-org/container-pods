//! Version 1 frame encoding and decoding. Values use u64 cells on the wire and
//! in baselines. A gauge cell holds the unchanged bits of an i64.
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{self, Read};

mod request;
pub use request::{MAX_REQUEST, RequestLine};

pub const MAX_PAYLOAD: usize = 64 * 1024;
pub const HEADER: usize = 6;
pub type Values = Vec<Option<u64>>;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Counter,
    Gauge,
}

impl Kind {
    pub fn difference(self, old: u64, new: u64) -> Option<u64> {
        match self {
            Self::Counter => new.checked_sub(old),
            Self::Gauge => (new as i64).checked_sub(old as i64).map(|n| n as u64),
        }
    }

    fn advance(self, old: u64, delta: u64) -> Option<u64> {
        match self {
            Self::Counter => old.checked_add(delta),
            Self::Gauge => (old as i64).checked_add(delta as i64).map(|n| n as u64),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Series {
    pub id: String,
    pub subject: String,
    pub field: String,
    pub kind: Kind,
    pub unit: String,
    pub scale: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum End {
    TimelineChanged = 0,
    Evicted = 1,
    Shutdown = 2,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OpeningMode {
    Cold = 0,
    Warm = 1,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Frame {
    Hello {
        host: String,
        timeline: String,
        oldest: u64,
        newest: u64,
        opening: OpeningMode,
    },
    Schema {
        revision: u64,
        series: Vec<Series>,
    },
    Checkpoint {
        revision: u64,
        seq: u64,
        wall: u64,
        boot: u64,
        breaks: Vec<bool>,
        values: Values,
    },
    Tick {
        revision: u64,
        seq: u64,
        elapsed: u64,
        values: Values,
    },
    ReplayEnd(u64),
    Gap {
        first: u64,
        last: u64,
    },
    End(End),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Request {
    pub timeline: String,
    pub seq: u64,
    pub revision: u64,
}

pub fn invalid(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

fn require(ok: bool, reason: &'static str) -> io::Result<()> {
    if ok { Ok(()) } else { Err(invalid(reason)) }
}

fn valid_timeline(timeline: &str) -> bool {
    !timeline.is_empty()
        && timeline.len() <= 64
        && timeline
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn schema_valid(series: &[Series]) -> io::Result<()> {
    let mut ids = HashSet::new();
    for column in series {
        require(
            column.scale != 0 && column.scale.unsigned_abs() < (1 << 53),
            "invalid schema",
        )?;
        require(ids.insert(&column.id), "duplicate series")?;
    }
    Ok(())
}

/// A reader's missing range ends right before the oldest retained sample.
pub fn skipped(cursor: u64, oldest: u64) -> Option<(u64, u64)> {
    let first = cursor.checked_add(1)?;
    (first < oldest).then(|| (first, oldest - 1))
}

#[derive(Default)]
struct Payload(Vec<u8>);

impl Payload {
    fn uint(&mut self, mut n: u64) {
        while n >= 128 {
            self.0.push(n as u8 | 128);
            n >>= 7;
        }
        self.0.push(n as u8);
    }

    fn text(&mut self, text: &str) {
        self.uint(text.len() as u64);
        self.0.extend(text.as_bytes());
    }

    fn bitmap(&mut self, count: usize, set: impl Fn(usize) -> bool) {
        let start = self.0.len();
        self.0.resize(start + count.div_ceil(8), 0);
        for index in 0..count {
            if set(index) {
                self.0[start + index / 8] |= 1 << (index % 8);
            }
        }
    }

    fn sample(
        &mut self,
        series: &[Series],
        values: &Values,
        breaks: Option<&[bool]>,
    ) -> io::Result<()> {
        require(
            values.len() == series.len() && breaks.is_none_or(|b| b.len() == series.len()),
            "sample bitmap width",
        )?;
        self.bitmap(values.len(), |i| values[i].is_some());
        if let Some(breaks) = breaks {
            self.bitmap(breaks.len(), |i| breaks[i]);
        }
        for (column, value) in series.iter().zip(values) {
            if let Some(value) = value {
                let raw = match column.kind {
                    Kind::Counter => *value,
                    Kind::Gauge => (value << 1) ^ ((*value as i64 >> 63) as u64),
                };
                self.uint(raw);
            }
        }
        Ok(())
    }

    fn frame(mut self, kind: u8) -> io::Result<Vec<u8>> {
        require(self.0.len() <= MAX_PAYLOAD, "oversized payload")?;
        let mut wire = Vec::with_capacity(HEADER + self.0.len());
        wire.extend([1, kind]);
        wire.extend((self.0.len() as u32).to_le_bytes());
        wire.append(&mut self.0);
        Ok(wire)
    }
}

pub fn encode(frame: &Frame, series: &[Series]) -> io::Result<Vec<u8>> {
    let mut p = Payload::default();
    let kind = match frame {
        Frame::Hello {
            host,
            timeline,
            oldest,
            newest,
            opening,
        } => {
            require(oldest <= newest, "retained range")?;
            require(valid_timeline(timeline), "invalid hello timeline")?;
            p.text(host);
            p.text(timeline);
            p.uint(*oldest);
            p.uint(*newest);
            p.0.push(*opening as u8);
            1
        }
        Frame::Schema { revision, series } => {
            schema_valid(series)?;
            p.uint(*revision);
            p.text(&serde_json::to_string(series)?);
            2
        }
        Frame::Checkpoint {
            revision,
            seq,
            wall,
            boot,
            breaks,
            values,
        } => {
            for value in [revision, seq, wall, boot] {
                p.uint(*value);
            }
            p.sample(series, values, Some(breaks))?;
            3
        }
        Frame::Tick {
            revision,
            seq,
            elapsed,
            values,
        } => {
            for value in [revision, seq, elapsed] {
                p.uint(*value);
            }
            p.sample(series, values, None)?;
            4
        }
        Frame::ReplayEnd(seq) => {
            p.uint(*seq);
            5
        }
        Frame::Gap { first, last } => {
            require(first <= last, "gap range")?;
            p.uint(*first);
            p.uint(*last);
            6
        }
        Frame::End(reason) => {
            p.0.push(*reason as u8);
            7
        }
    };
    p.frame(kind)
}

/// Read exactly one bounded frame, allowing any split between underlying reads.
pub fn read_frame(input: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0; HEADER];
    loop {
        match input.read(&mut header[..1]) {
            Ok(0) => return Ok(None),
            Ok(_) => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    read_exact(input, &mut header[1..])?;
    require(header[0] == 1, "unknown version")?;
    require((1..=7).contains(&header[1]), "unknown kind")?;
    let length = u32::from_le_bytes(header[2..].try_into().unwrap()) as usize;
    require(length <= MAX_PAYLOAD, "oversized payload")?;
    let mut frame = header.to_vec();
    frame.resize(HEADER + length, 0);
    read_exact(input, &mut frame[HEADER..])?;
    Ok(Some(frame))
}

fn read_exact(input: &mut impl Read, bytes: &mut [u8]) -> io::Result<()> {
    input.read_exact(bytes).map_err(|error| {
        if error.kind() == io::ErrorKind::UnexpectedEof {
            invalid("truncated frame")
        } else {
            error
        }
    })
}

struct Input<'a>(&'a [u8]);

impl<'a> Input<'a> {
    fn take(&mut self, count: usize) -> io::Result<&'a [u8]> {
        let (field, rest) = self
            .0
            .split_at_checked(count)
            .ok_or_else(|| invalid("truncated payload"))?;
        self.0 = rest;
        Ok(field)
    }

    fn uint(&mut self) -> io::Result<u64> {
        let mut value = 0;
        for shift in (0..64).step_by(7) {
            let byte = self.take(1)?[0];
            require(shift < 63 || byte <= 1, "u64 overflow")?;
            value |= u64::from(byte & 127) << shift;
            if byte < 128 {
                return Ok(value);
            }
        }
        Err(invalid("u64 overflow"))
    }

    fn text(&mut self) -> io::Result<&'a str> {
        let length = usize::try_from(self.uint()?).map_err(|_| invalid("truncated payload"))?;
        std::str::from_utf8(self.take(length)?).map_err(|_| invalid("invalid frame UTF-8"))
    }

    fn bitmap(&mut self, count: usize) -> io::Result<Vec<bool>> {
        let bytes = self.take(count.div_ceil(8))?;
        if let Some(last) = bytes.last()
            && !count.is_multiple_of(8)
        {
            require(last >> (count % 8) == 0, "nonzero bitmap padding")?;
        }
        Ok((0..count)
            .map(|i| bytes[i / 8] & (1 << (i % 8)) != 0)
            .collect())
    }

    fn values(&mut self, series: &[Series], presence: Vec<bool>) -> io::Result<Values> {
        series
            .iter()
            .zip(presence)
            .map(|(column, present)| {
                if !present {
                    return Ok(None);
                }
                let raw = self.uint()?;
                Ok(Some(match column.kind {
                    Kind::Counter => raw,
                    Kind::Gauge => (raw >> 1) ^ 0_u64.wrapping_sub(raw & 1),
                }))
            })
            .collect()
    }
}

fn decode(kind: u8, mut p: Input<'_>, series: &[Series]) -> io::Result<Frame> {
    let frame = match kind {
        1 => Frame::Hello {
            host: p.text()?.into(),
            timeline: p.text()?.into(),
            oldest: p.uint()?,
            newest: p.uint()?,
            opening: match p.take(1)?[0] {
                0 => OpeningMode::Cold,
                1 => OpeningMode::Warm,
                _ => return Err(invalid("unknown opening")),
            },
        },
        2 => {
            let revision = p.uint()?;
            let series: Vec<Series> =
                serde_json::from_str(p.text()?).map_err(|_| invalid("invalid schema"))?;
            schema_valid(&series)?;
            Frame::Schema { revision, series }
        }
        3 => {
            let (revision, seq, wall, boot) = (p.uint()?, p.uint()?, p.uint()?, p.uint()?);
            let presence = p.bitmap(series.len())?;
            let breaks = p.bitmap(series.len())?;
            Frame::Checkpoint {
                revision,
                seq,
                wall,
                boot,
                breaks,
                values: p.values(series, presence)?,
            }
        }
        4 => {
            let (revision, seq, elapsed) = (p.uint()?, p.uint()?, p.uint()?);
            let presence = p.bitmap(series.len())?;
            Frame::Tick {
                revision,
                seq,
                elapsed,
                values: p.values(series, presence)?,
            }
        }
        5 => Frame::ReplayEnd(p.uint()?),
        6 => Frame::Gap {
            first: p.uint()?,
            last: p.uint()?,
        },
        7 => Frame::End(match p.take(1)?[0] {
            0 => End::TimelineChanged,
            1 => End::Evicted,
            2 => End::Shutdown,
            _ => return Err(invalid("unknown end reason")),
        }),
        _ => return Err(invalid("unknown kind")),
    };
    require(p.0.is_empty(), "trailing payload")?;
    Ok(frame)
}

/// The baseline the reader already holds when it expects a warm opening.
pub struct Position {
    pub cursor: Request,
    pub series: Vec<Series>,
    pub values: Values,
}

#[derive(Default, Eq, PartialEq)]
enum Phase {
    #[default]
    Hello,
    Replay,
    Live,
    Ended,
}

#[derive(Eq, PartialEq)]
enum Pending {
    Gap(u64, u64),
    Schema,
    Checkpoint,
}

/// An absolute integer before applying the scale declared in its schema.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RawValue {
    Counter(u64),
    Gauge(i64),
}

#[derive(Clone, Debug, PartialEq)]
pub struct DecodedValue {
    pub raw: Option<RawValue>,
    pub value: Option<f64>,
    pub interval_eligible: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DecodedSample {
    pub seq: u64,
    pub values: Vec<DecodedValue>,
}

/// Validate the order and apply differences independently of transport read boundaries.
#[derive(Default)]
pub struct Decoder {
    request: Option<Request>,
    position: Option<Position>,
    phase: Phase,
    pending: Option<Pending>,
    series: Vec<Series>,
    base: HashMap<String, Option<u64>>,
    applied_sample: Option<DecodedSample>,
    revision: Option<u64>,
    cursor: Option<u64>,
    oldest: u64,
    newest: u64,
}

impl Decoder {
    pub fn new(request: Option<Request>, position: Option<Position>) -> Self {
        Self {
            request,
            position,
            ..Self::default()
        }
    }

    /// Return the raw wire frame and apply sample deltas to the current baseline.
    pub fn read(&mut self, input: &mut impl Read) -> io::Result<Option<Frame>> {
        self.applied_sample = None;
        let Some(bytes) = read_frame(input)? else {
            require(
                self.phase == Phase::Ended || (self.pending.is_none() && self.cursor.is_some()),
                "incomplete stream",
            )?;
            return Ok(None);
        };
        let frame = decode(bytes[1], Input(&bytes[HEADER..]), &self.series)?;
        self.accept(&frame)?;
        Ok(Some(frame))
    }

    /// Return the absolute sample in declared units when the last read applied one.
    pub fn applied_sample(&self) -> Option<&DecodedSample> {
        self.applied_sample.as_ref()
    }

    fn accept(&mut self, frame: &Frame) -> io::Result<()> {
        require(self.phase != Phase::Ended, "frame after end")?;
        require(
            (self.phase == Phase::Hello) == matches!(frame, Frame::Hello { .. }),
            "hello order",
        )?;
        if matches!(frame, Frame::Gap { .. }) {
            require(matches!(self.pending, Some(Pending::Gap(..))), "gap order")?;
        }
        let expected = match self.pending {
            None => true,
            Some(Pending::Gap(..)) => matches!(frame, Frame::Gap { .. }),
            Some(Pending::Schema) => matches!(frame, Frame::Schema { .. }),
            Some(Pending::Checkpoint) => matches!(frame, Frame::Checkpoint { .. }),
        };
        require(
            expected
                || (self.phase == Phase::Replay
                    && self.pending != Some(Pending::Checkpoint)
                    && matches!(frame, Frame::End(_))),
            "opening or schema order",
        )?;
        match frame {
            Frame::Hello {
                timeline,
                oldest,
                newest,
                opening,
                ..
            } => self.hello(timeline, *oldest, *newest, *opening)?,
            Frame::Schema { revision, series } => {
                self.series.clone_from(series);
                self.revision = Some(*revision);
                self.pending = Some(Pending::Checkpoint);
            }
            Frame::Checkpoint {
                revision,
                seq,
                values,
                breaks,
                ..
            } => {
                self.sample(*revision, *seq, values, Some(breaks))?;
            }
            Frame::Tick {
                revision,
                seq,
                values,
                ..
            } => self.sample(*revision, *seq, values, None)?,
            Frame::Gap { first, last } => {
                require(
                    self.pending == Some(Pending::Gap(*first, *last)),
                    "gap range",
                )?;
                self.cursor = Some(*last);
                self.pending = Some(Pending::Schema);
            }
            Frame::ReplayEnd(seq) => {
                require(
                    self.phase == Phase::Replay && self.cursor == Some(*seq) && self.newest == *seq,
                    "replay cursor",
                )?;
                self.phase = Phase::Live;
            }
            Frame::End(_) => self.phase = Phase::Ended,
        }
        Ok(())
    }

    fn hello(
        &mut self,
        timeline: &str,
        oldest: u64,
        newest: u64,
        opening: OpeningMode,
    ) -> io::Result<()> {
        require(oldest <= newest, "retained range")?;
        require(valid_timeline(timeline), "invalid hello timeline")?;
        self.phase = Phase::Replay;
        self.oldest = oldest;
        self.newest = newest;
        if opening == OpeningMode::Warm {
            let position = self
                .position
                .take()
                .ok_or_else(|| invalid("invalid warm position"))?;
            let cursor = &position.cursor;
            require(
                self.request.as_ref() == Some(cursor)
                    && cursor.timeline == timeline
                    && cursor.seq >= oldest
                    && cursor.seq <= newest,
                "invalid warm position",
            )?;
            schema_valid(&position.series)?;
            require(
                position.values.len() == position.series.len(),
                "sample bitmap width",
            )?;
            self.base = position
                .series
                .iter()
                .map(|column| column.id.clone())
                .zip(position.values)
                .collect();
            self.series = position.series;
            self.revision = Some(cursor.revision);
            self.cursor = Some(cursor.seq);
        } else {
            self.pending = Some(Pending::Schema);
            if let Some(request) = &self.request
                && request.timeline == timeline
                && let Some((first, last)) = skipped(request.seq, oldest)
            {
                self.pending = Some(Pending::Gap(first, last));
            }
        }
        Ok(())
    }

    fn sample(
        &mut self,
        revision: u64,
        seq: u64,
        values: &Values,
        breaks: Option<&[bool]>,
    ) -> io::Result<()> {
        require(self.revision == Some(revision), "sample revision")?;
        let next = match self.cursor {
            Some(cursor) => cursor.checked_add(1),
            None => Some(self.oldest),
        };
        require(next == Some(seq), "sample sequence")?;
        require(
            self.phase != Phase::Replay || seq <= self.newest,
            "sample past replay boundary",
        )?;
        let mut updated = HashMap::new();
        let mut decoded = Vec::with_capacity(self.series.len());
        for (index, (column, value)) in self.series.iter().zip(values).enumerate() {
            let previous = self.base.get(&column.id).copied().flatten();
            let absolute = match (value, breaks) {
                (None, _) => None,
                (Some(delta), None) => {
                    let old = previous.ok_or_else(|| invalid("tick requires baseline"))?;
                    Some(
                        column
                            .kind
                            .advance(old, *delta)
                            .ok_or_else(|| invalid("tick overflow"))?,
                    )
                }
                (Some(value), Some(breaks)) => {
                    if !self.base.is_empty() && !breaks[index] {
                        let old = previous
                            .ok_or_else(|| invalid("checkpoint requires break for new value"))?;
                        require(
                            column.kind.difference(old, *value).is_some(),
                            "checkpoint requires break for discontinuity",
                        )?;
                    }
                    Some(*value)
                }
            };
            updated.insert(column.id.clone(), absolute);
            let raw = absolute.map(|value| match column.kind {
                Kind::Counter => RawValue::Counter(value),
                Kind::Gauge => RawValue::Gauge(value as i64),
            });
            let value = raw.map(|value| {
                // Round the absolute integer once, then apply the declared scale.
                let absolute = match value {
                    RawValue::Counter(value) => value as f64,
                    RawValue::Gauge(value) => value as f64,
                };
                absolute / column.scale as f64
            });
            let interval_eligible =
                raw.is_some() && previous.is_some() && breaks.is_none_or(|bits| !bits[index]);
            decoded.push(DecodedValue {
                raw,
                value,
                interval_eligible,
            });
        }
        self.base = updated;
        self.applied_sample = Some(DecodedSample {
            seq,
            values: decoded,
        });
        self.cursor = Some(seq);
        self.pending = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
