# Collector core

This library samples Linux resource counters, discovers LXD bindings, retains
samples in a bounded ring, and encodes and transports a replayable stream.
Callers supply opaque subject identifiers and bind them to cgroup paths and
inodes. The inode identifies the observed cgroup incarnation: replacing a
cgroup can break continuity even if its path and subject identifier are reused.
Identifiers are labels, not instructions to interpret a subject's kind.

## Wire format

Each frame has version byte 1, a kind byte and a four-byte little-endian payload
length, followed by at most 65536 payload bytes. Integers use unsigned LEB128;
signed gauge values use zigzag encoding. Strings are UTF-8 prefixed by their
byte length. A timeline contains 1 to 64 ASCII letters, digits, dots, underscores
or hyphens. A schema is length-prefixed JSON with ordered series rows containing
unique id, subject, field, kind, unit and nonzero integer scale with magnitude
at most 2^53-1. Values are raw integers;
divide by scale to obtain the declared unit.

| Kind | Code | Payload |
| --- | --- | --- |
| hello | 1 | Host, timeline, oldest and newest sequence, cold or warm opening |
| schema | 2 | Revision and series JSON |
| checkpoint | 3 | Revision, sequence, wall and boot anchors in milliseconds, presence and break bitmaps, absolute values |
| tick | 4 | Revision, sequence, elapsed boot milliseconds, presence bitmap and differences |
| replay-end | 5 | Last replayed sequence |
| gap | 6 | First and last missing sequence |
| end | 7 | Reason: timeline changed, evicted, or shutdown |

Bitmaps follow schema order, least significant bit first, with zero padding.
Absent values have no encoded integer. A checkpoint break marks an interval
that cannot yield a rate; it establishes a new baseline. Schema changes are
immediately followed by a checkpoint. Samples advance sequence by exactly one.
Invalid framing, ordering, lengths, padding or integer ranges end the stream.

## Replay and transport

The reader first sends `null` followed by LF, or the compact form
`{"timeline":"T","seq":"N","revision":"N"}` followed by LF. The entire
line is at most 256 bytes, including LF. Keys appear exactly in that order;
there is no whitespace, BOM, CR, or JSON escape. Numbers are quoted canonical
unsigned decimal integers within u64 range. Only bytes through the first LF
belong to the request.

A matching retained cursor and revision permits a warm opening from the
reader's baseline. Otherwise a cold opening supplies a schema and checkpoint;
if a same-timeline cursor missed retained samples, a gap precedes them. Replay
ends at the newest sequence advertised by hello, then live samples follow.
An end during replay closes without replay-end. A reader must retain the
matching baseline for warm resume and reject inconsistent sequences.

The sampler does not wait for readers. The ring evicts complete segments;
the caller must enforce `MAX_CLIENTS` and drive polling, timeouts, and closure
when `prepare` returns false. Evicted or stalled clients can receive an evicted
end when possible. The library holds one pending frame unit per client and
requests a 256 KiB Linux socket send buffer; the per-write bound is derived
from the buffer granted by the kernel. After socket acceptance, Linux peer
credentials admit only explicitly allowed user IDs to streaming, including the
serving user where configured. Credentials come from the kernel, not from a
claim in the request.

The reference encoder and checked-in vectors are in `fixtures/`. Run
`node fixtures/check.ts` with Node 24 or later to check valid vector bytes.
