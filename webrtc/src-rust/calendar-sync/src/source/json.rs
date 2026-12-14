//! Reads a JSON list of appointments (from a firm's website or a CMS such as Strapi) into busy
//! windows. A body that isn't JSON, or holds no list of events, is refused and the last good
//! blocks stay. This runs every time a lawyer's connected JSON calendar is synced; a lawyer would
//! report appointments booked on the firm's website not blocking time in MoreInLaw.

use chrono::{DateTime, Utc};
use serde_json::{Map, Value};

use crate::error::{Error, Result};
use crate::event::ExternalEvent;
use crate::mapping::SourceConfig;
use crate::source::ReadSource;
use crate::source::record::{Field, RawRecord, ReadReport, field_for, to_events};

/// The JSON read adapter.
#[derive(Debug, Clone, Copy, Default)]
pub struct JsonSource;

impl ReadSource for JsonSource {
    fn parse_at(
        &self,
        bytes: &[u8],
        config: &SourceConfig,
        now: DateTime<Utc>,
    ) -> Result<Vec<ExternalEvent>> {
        self.parse_report(bytes, config, now).map(|r| r.events)
    }
}

fn invalid(reason: &'static str) -> Error {
    Error::Parse {
        format: "json",
        reason,
    }
}

impl JsonSource {
    /// Like [`ReadSource::parse_at`], but also counts the events that had to be skipped.
    pub fn parse_report(
        &self,
        bytes: &[u8],
        config: &SourceConfig,
        now: DateTime<Utc>,
    ) -> Result<ReadReport> {
        config.limits.check_bytes(bytes.len())?;
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        let value: Value = serde_json::from_slice(bytes).map_err(|_| invalid("malformed JSON"))?;
        let items = match value {
            Value::Array(items) => items,
            Value::Object(mut wrapper) => {
                match wrapper.remove("events").or_else(|| wrapper.remove("data")) {
                    Some(Value::Array(items)) => items,
                    _ => return Err(invalid("no list of events")),
                }
            }
            _ => return Err(invalid("no list of events")),
        };
        config.limits.check_events(items.len())?;

        // A non-object element becomes an empty row, which fails as "missing start" and is
        // counted as skipped like any other unreadable row.
        let rows = items
            .iter()
            .map(|item| item.as_object().map(row_of).unwrap_or_default())
            .collect();
        to_events(rows, config, now, "json")
    }
}

/// Strapi wraps each entry as `{"id": 1, "attributes": {...}}`; the fields are read from
/// `attributes` and the outer `id` is kept.
fn row_of(object: &Map<String, Value>) -> RawRecord {
    let mut row = RawRecord::default();
    let Some(Value::Object(attributes)) = object.get("attributes") else {
        fill(&mut row, object);
        return row;
    };
    fill(&mut row, attributes);
    if let Some(id) = object.get("id").and_then(text_of) {
        row.set(Field::Id, &id);
    }
    row
}

fn fill(row: &mut RawRecord, fields: &Map<String, Value>) {
    for (key, value) in fields {
        if let (Some(field), Some(text)) = (field_for(key), text_of(value)) {
            row.set(field, &text);
        }
    }
}

fn text_of(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::Limit;
    use crate::mapping::{DetailLevel, SourceKind};
    use crate::source::record::tests::{config, now, utc};

    fn read(text: &str) -> Result<ReadReport> {
        JsonSource.parse_report(text.as_bytes(), &config(SourceKind::Json), now())
    }

    const EVENT: &str = r#"{"id":"a","start":"2026-12-10T01:00:00Z","end":"2026-12-10T02:00:00Z"}"#;

    #[test]
    fn top_level_array() {
        let r = read(&format!("[{EVENT}]")).unwrap();
        assert_eq!(r.events.len(), 1);
        assert_eq!(r.events[0].start, utc(2026, 12, 10, 1, 0));
    }

    #[test]
    fn events_wrapper() {
        assert_eq!(
            read(&format!(r#"{{"events":[{EVENT}]}}"#))
                .unwrap()
                .events
                .len(),
            1
        );
    }

    #[test]
    fn strapi_data_attributes_are_flattened() {
        let mut c = config(SourceKind::Json);
        c.detail = DetailLevel::Full;
        let body = r#"{"data":[{"id":7,"attributes":{"starts_at":"2026-12-10T09:00:00+08:00",
            "ends_at":"2026-12-10T10:00:00+08:00","title":"Consult"}}],"meta":{}}"#;
        let r = JsonSource.parse_report(body.as_bytes(), &c, now()).unwrap();
        let e = &r.events[0];
        assert_eq!(e.external_id, "7");
        assert_eq!(e.start, utc(2026, 12, 10, 1, 0));
        assert_eq!(e.detail.as_ref().unwrap().title.as_deref(), Some("Consult"));
    }

    #[test]
    fn numeric_id_becomes_string() {
        let r = read(r#"[{"id":42,"start":"2026-12-10T01:00:00Z","end":"2026-12-10T02:00:00Z"}]"#)
            .unwrap();
        assert_eq!(r.events[0].external_id, "42");
    }

    #[test]
    fn bool_or_string_all_day() {
        let r = read(
            r#"[{"id":"a","start":"2026-12-10","all_day":true},
                {"id":"b","start":"2026-12-11T00:00:00","all_day":"yes"}]"#,
        )
        .unwrap();
        assert!(r.events.iter().all(|e| e.all_day));
        assert_eq!(r.skipped, 0);
    }

    #[test]
    fn non_object_element_is_skipped() {
        let r = read(&format!("[{EVENT}, 5, \"x\"]")).unwrap();
        assert_eq!(r.events.len(), 1);
        assert_eq!(r.skipped, 2);
    }

    #[test]
    fn wrong_shape_is_parse_error() {
        assert_eq!(read(r#"{"items":[]}"#), Err(invalid("no list of events")));
        assert_eq!(read("42"), Err(invalid("no list of events")));
    }

    #[test]
    fn malformed_json_is_parse_error() {
        assert_eq!(read("[{"), Err(invalid("malformed JSON")));
    }

    #[test]
    fn over_limits_are_limit_errors() {
        let mut c = config(SourceKind::Json);
        c.limits.max_events = 1;
        let body = format!("[{EVENT},{EVENT}]");
        let r = JsonSource.parse_report(body.as_bytes(), &c, now());
        assert_eq!(r, Err(Error::Limit(Limit::Events)));

        c.limits.max_bytes = 4;
        let r = JsonSource.parse_report(body.as_bytes(), &c, now());
        assert_eq!(r, Err(Error::Limit(Limit::Bytes)));
    }
}
