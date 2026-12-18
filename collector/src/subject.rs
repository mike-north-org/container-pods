//! Identifiers supplied by a caller are preserved in measurement series.

use crate::wire::{Kind, Series};

/// Build the schema for an opaque identifier without interpreting it.
pub fn series(subject: &str, fields: &[(String, Kind, String)]) -> Vec<Series> {
    fields
        .iter()
        .map(|(field, kind, unit)| Series {
            id: format!("{subject}:{field}"),
            subject: subject.to_owned(),
            field: field.clone(),
            kind: *kind,
            unit: unit.clone(),
            scale: 1,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::Kind;

    #[test]
    fn opaque_identifier_is_preserved() {
        let columns = series(
            "opaque identifier / Ω",
            &[("cpu.usage_usec".into(), Kind::Counter, "us".into())],
        );
        assert_eq!(columns[0].subject, "opaque identifier / Ω");
        assert_eq!(columns[0].id, "opaque identifier / Ω:cpu.usage_usec");
    }
}
