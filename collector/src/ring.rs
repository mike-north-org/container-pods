//! The ring keeps encoded samples in whole independently decodable segments.
use crate::wire::{OpeningMode, Request, skipped};
use std::collections::VecDeque;
use std::sync::Arc;

pub const CAPACITY: usize = 4 * 1024 * 1024;

struct Segment {
    first: u64,
    bytes: usize,
    samples: Vec<Arc<[u8]>>,
}

pub struct Ring {
    segments: VecDeque<Segment>,
    bytes: usize,
    limit: usize,
    revision: u64,
}

#[derive(Clone, Copy)]
pub struct Window {
    pub oldest: u64,
    pub newest: u64,
    pub revision: u64,
}

pub struct Opening {
    pub mode: OpeningMode,
    pub next: u64,
    pub gap: Option<(u64, u64)>,
}

impl Ring {
    pub fn new(limit: usize) -> Self {
        Self {
            segments: VecDeque::new(),
            bytes: 0,
            limit,
            revision: 0,
        }
    }

    pub fn clear(&mut self) {
        self.segments.clear();
        self.bytes = 0;
    }

    pub fn append(&mut self, seq: u64, revision: u64, bytes: Vec<u8>, starts_segment: bool) {
        debug_assert!(
            self.window()
                .map_or(seq == 0, |window| window.newest + 1 == seq)
        );
        if starts_segment {
            self.segments.push_back(Segment {
                first: seq,
                bytes: 0,
                samples: Vec::new(),
            });
        }
        let current = self
            .segments
            .back_mut()
            .expect("a sample must start with a schema and checkpoint");
        current.bytes += bytes.len();
        self.bytes += bytes.len();
        self.revision = revision;
        current.samples.push(bytes.into());

        // At most 60 samples and one schema frame fit in any segment, even at
        // the maximum payload width, so the newest segment fits the real cap.
        debug_assert!(current.bytes <= self.limit);
        while self.bytes > self.limit {
            self.bytes -= self.segments.pop_front().unwrap().bytes;
        }
    }

    pub fn window(&self) -> Option<Window> {
        let first = self.segments.front()?;
        let last = self.segments.back().unwrap();
        Some(Window {
            oldest: first.first,
            newest: last.first + (last.samples.len() - 1) as u64,
            revision: self.revision,
        })
    }

    pub fn get(&self, seq: u64) -> Option<&Arc<[u8]>> {
        let index = self
            .segments
            .partition_point(|segment| segment.first <= seq)
            .checked_sub(1)?;
        let segment = &self.segments[index];
        segment
            .samples
            .get(usize::try_from(seq - segment.first).ok()?)
    }
}

impl Window {
    pub fn opening(&self, timeline: &str, request: Option<&Request>) -> Opening {
        let same_timeline = request.filter(|request| request.timeline == timeline);
        if let Some(cursor) = same_timeline
            && cursor.revision == self.revision
            && (self.oldest..=self.newest).contains(&cursor.seq)
        {
            return Opening {
                mode: OpeningMode::Warm,
                next: cursor.seq + 1,
                gap: None,
            };
        }
        Opening {
            mode: OpeningMode::Cold,
            next: self.oldest,
            gap: same_timeline.and_then(|cursor| skipped(cursor.seq, self.oldest)),
        }
    }
}
