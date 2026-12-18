use super::*;
use serde_json::Value;

const VECTORS: &str = include_str!("../../fixtures/wire.json");

fn uint(json: &Value, key: &str) -> u64 {
    json[key].as_str().unwrap().parse().unwrap()
}

fn text(json: &Value, key: &str) -> String {
    json[key].as_str().unwrap().into()
}

fn values(json: &Value) -> Values {
    json.as_array()
        .unwrap()
        .iter()
        .map(|value| {
            value.as_str().map(|number| {
                number
                    .parse::<u64>()
                    .unwrap_or_else(|_| number.parse::<i64>().unwrap() as u64)
            })
        })
        .collect()
}

fn cursor(json: &Value) -> Option<Request> {
    json.is_object().then(|| Request {
        timeline: text(json, "timeline"),
        seq: uint(json, "seq"),
        revision: uint(json, "revision"),
    })
}

fn decoder(vector: &Value) -> Decoder {
    let start = &vector["position"];
    let position = cursor(start).map(|cursor| Position {
        cursor,
        series: serde_json::from_value(start["series"].clone()).unwrap(),
        values: values(&start["values"]),
    });
    let mut line = RequestLine::default();
    let raw = if vector["requestHex"].is_null() {
        b"null\n".to_vec()
    } else {
        hex(vector["requestHex"].as_str().unwrap())
    };
    assert!(line.push(&raw).unwrap());
    Decoder::new(line.parse().unwrap(), position)
}

fn expected(json: &Value) -> Frame {
    let num = |key| uint(json, key);
    match json["kind"].as_str().unwrap() {
        "hello" => Frame::Hello {
            host: text(json, "host"),
            timeline: text(json, "timeline"),
            oldest: num("oldest"),
            newest: num("newest"),
            opening: match json["opening"].as_str().unwrap() {
                "cold" => OpeningMode::Cold,
                "warm" => OpeningMode::Warm,
                _ => unreachable!(),
            },
        },
        "schema" => Frame::Schema {
            revision: num("revision"),
            series: serde_json::from_value(json["series"].clone()).unwrap(),
        },
        "checkpoint" => Frame::Checkpoint {
            revision: num("revision"),
            seq: num("seq"),
            wall: num("wall"),
            boot: num("boot"),
            breaks: serde_json::from_value(json["breaks"].clone()).unwrap(),
            values: values(&json["values"]),
        },
        "tick" => Frame::Tick {
            revision: num("revision"),
            seq: num("seq"),
            elapsed: num("elapsed"),
            values: values(&json["values"]),
        },
        "replay-end" => Frame::ReplayEnd(num("seq")),
        "gap" => Frame::Gap {
            first: num("first"),
            last: num("last"),
        },
        "end" => Frame::End(match json["reason"].as_str().unwrap() {
            "timeline-changed" => End::TimelineChanged,
            "evicted" => End::Evicted,
            "shutdown" => End::Shutdown,
            _ => unreachable!(),
        }),
        _ => unreachable!(),
    }
}

fn bytes(json: &Value) -> Vec<u8> {
    hex(json["hex"].as_str().unwrap())
}

fn hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|offset| u8::from_str_radix(&text[offset..offset + 2], 16).unwrap())
        .collect()
}

fn decode_all(decoder: &mut Decoder, mut input: impl Read) -> io::Result<Vec<Frame>> {
    let mut frames = Vec::new();
    while let Some(frame) = decoder.read(&mut input)? {
        frames.push(frame);
    }
    Ok(frames)
}

struct ByteReads<'a>(&'a [u8]);

impl Read for ByteReads<'_> {
    fn read(&mut self, dest: &mut [u8]) -> io::Result<usize> {
        self.0.read(&mut dest[..1])
    }
}

#[test]
fn golden_round_trips() {
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in file["valid"].as_array().unwrap() {
        let name = vector["name"].as_str().unwrap();
        let wire = bytes(vector);
        let expected: Vec<_> = vector["decoded"]
            .as_array()
            .unwrap()
            .iter()
            .map(expected)
            .collect();
        assert_eq!(
            decode_all(&mut decoder(vector), ByteReads(&wire))
                .unwrap_or_else(|error| panic!("{name}: {error}")),
            expected,
            "{name}"
        );
        for split in 0..=wire.len() {
            let (first, second) = wire.split_at(split);
            assert_eq!(
                decode_all(&mut decoder(vector), first.chain(second)).unwrap(),
                expected,
                "{name} at {split}"
            );
        }
        let mut columns = decoder(vector)
            .position
            .map_or_else(Vec::new, |position| position.series);
        let mut actual = Vec::new();
        for frame in expected {
            actual.extend(encode(&frame, &columns).unwrap());
            if let Frame::Schema { series, .. } = frame {
                columns = series;
            }
        }
        assert_eq!(actual, wire, "{name}");
    }
}

#[test]
fn malformed_vectors_are_rejected() {
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in file["invalid"].as_array().unwrap() {
        let wire = bytes(vector);
        let error = decode_all(&mut decoder(vector), ByteReads(&wire))
            .expect_err(vector["name"].as_str().unwrap());
        assert_eq!(
            error.to_string(),
            vector["error"].as_str().unwrap(),
            "{}",
            vector["name"]
        );
    }
}

#[test]
fn mutated_presence_padding_is_rejected() {
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    let vector = &file["valid"][0];
    let original = bytes(vector);
    let mut input = original.as_slice();
    let mut mutated = Vec::new();
    while let Some(mut frame) = read_frame(&mut input).unwrap() {
        if frame[1] == 4 {
            let mut fields = Input(&frame[HEADER..]);
            for _ in 0..3 {
                fields.uint().unwrap();
            }
            let offset = frame.len() - fields.0.len();
            frame[offset] |= 0x80;
            mutated.extend(frame);
            mutated.extend(input);
            break;
        }
        mutated.extend(frame);
    }
    assert_ne!(mutated, original);
    assert_eq!(
        decode_all(&mut decoder(vector), mutated.as_slice())
            .unwrap_err()
            .to_string(),
        "nonzero bitmap padding"
    );
}

fn request_line(chunks: impl IntoIterator<Item = impl AsRef<[u8]>>) -> io::Result<Option<Request>> {
    let mut line = RequestLine::default();
    for chunk in chunks {
        if line.push(chunk.as_ref())? {
            break;
        }
    }
    line.parse()
}

#[test]
fn request_byte_vectors_are_bounded_and_canonical() {
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in file["requests"]["valid"].as_array().unwrap() {
        let wire = bytes(vector);
        let expected = cursor(&vector["decoded"]);
        for split in 0..=wire.len() {
            let (first, second) = wire.split_at(split);
            assert_eq!(
                request_line([first, second]).unwrap(),
                expected,
                "{}",
                vector["name"]
            );
        }
        assert_eq!(request_line(wire.chunks(1)).unwrap(), expected);
    }
    for vector in file["requests"]["invalid"].as_array().unwrap() {
        let wire = bytes(vector);
        let error = request_line(wire.chunks(1)).expect_err(vector["name"].as_str().unwrap());
        assert_eq!(
            error.to_string(),
            vector["error"].as_str().unwrap(),
            "{}",
            vector["name"]
        );
    }
}

#[test]
fn end_cannot_interrupt_a_schema_checkpoint_pair() {
    let hello = Frame::Hello {
        host: "host".into(),
        timeline: "timeline".into(),
        oldest: 0,
        newest: 0,
        opening: OpeningMode::Cold,
    };
    let schema = Frame::Schema {
        revision: 1,
        series: vec![],
    };
    let frames = [hello, schema, Frame::End(End::Shutdown)];
    let bytes: Vec<_> = frames
        .iter()
        .flat_map(|frame| encode(frame, &[]).unwrap())
        .collect();
    let error = decode_all(&mut Decoder::default(), bytes.as_slice()).unwrap_err();
    assert_eq!(error.to_string(), "opening or schema order");
}

#[test]
fn applied_samples_preserve_raw_widths_and_scale_absolute_values() {
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in file["valid"].as_array().unwrap() {
        let Some(samples) = vector["samples"].as_array() else {
            continue;
        };
        let mut expected = samples.iter().peekable();
        let wire = bytes(vector);
        let mut input = ByteReads(&wire);
        let mut decoder = decoder(vector);
        while decoder.read(&mut input).unwrap().is_some() {
            let Some(actual) = decoder.applied_sample() else {
                continue;
            };
            if expected
                .peek()
                .is_none_or(|sample| uint(sample, "seq") != actual.seq)
            {
                continue;
            }
            let values = expected.next().unwrap()["values"].as_array().unwrap();
            assert_eq!(actual.values.len(), values.len());
            for (value, expected) in actual.values.iter().zip(values) {
                let raw = value.raw.map(|value| match value {
                    RawValue::Counter(value) => value.to_string(),
                    RawValue::Gauge(value) => value.to_string(),
                });
                assert_eq!(raw.as_deref(), expected["raw"].as_str());
                assert_eq!(value.value, expected["value"].as_f64());
                assert_eq!(
                    Some(value.interval_eligible),
                    expected["intervalEligible"].as_bool()
                );
            }
        }
        assert!(expected.next().is_none(), "{}", vector["name"]);
    }
}
