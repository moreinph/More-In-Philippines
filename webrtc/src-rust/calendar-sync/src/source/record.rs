//! Turns one row of a CSV or JSON calendar feed into a busy window. If a row has a missing or
//! impossible time it is skipped and counted, not imported half-read; a feed where every row
//! fails is refused so a format mistake can't clear the lawyer's schedule. This runs every time
//! a connected spreadsheet or JSON calendar is synced; a lawyer would report blocks missing from
//! their MoreInLaw calendar, or a "could not read" sync warning on the source.
//!
//! The field contract is documented for firms in `webrtc/docs/calendar/calendar-feed-formats.md`.

use std::collections::HashMap;

use chrono::{DateTime, Duration, NaiveDate, NaiveDateTime, Utc};
use chrono_tz::Tz;

use crate::error::{Error, Result};
use crate::event::{Detail, EventStatus, ExternalEvent};
use crate::mapping::{SourceConfig, day_range, local_to_utc, resolve_tz};
use crate::recurrence::Window;
use crate::source::finish;
use crate::source::ics::in_window;

/// One field of the feed contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Field {
    Id,
    Start,
    End,
    AllDay,
    Status,
    Title,
    Link,
    Timezone,
}

/// The field a column or key name stands for, ignoring case, spaces and `-`.
pub(crate) fn field_for(name: &str) -> Option<Field> {
    let name: String = name
        .trim()
        .chars()
        .map(|c| match c {
            ' ' | '-' => '_',
            c => c.to_ascii_lowercase(),
        })
        .collect();
    Some(match name.as_str() {
        "id" | "uid" | "event_id" => Field::Id,
        "start" | "start_time" | "starts_at" | "dtstart" => Field::Start,
        "end" | "end_time" | "ends_at" | "dtend" => Field::End,
        "all_day" | "allday" => Field::AllDay,
        "status" => Field::Status,
        "title" | "summary" | "subject" => Field::Title,
        "link" | "url" | "meeting_link" => Field::Link,
        "timezone" | "tz" | "time_zone" => Field::Timezone,
        _ => return None,
    })
}

/// One row as text, before any of it is interpreted.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct RawRecord {
    pub id: Option<String>,
    pub start: Option<String>,
    pub end: Option<String>,
    pub all_day: Option<String>,
    pub status: Option<String>,
    pub title: Option<String>,
    pub link: Option<String>,
    pub timezone: Option<String>,
}

impl RawRecord {
    /// Stores `value` trimmed; an empty value counts as absent.
    pub(crate) fn set(&mut self, field: Field, value: &str) {
        let value = value.trim();
        let value = (!value.is_empty()).then(|| value.to_owned());
        let slot = match field {
            Field::Id => &mut self.id,
            Field::Start => &mut self.start,
            Field::End => &mut self.end,
            Field::AllDay => &mut self.all_day,
            Field::Status => &mut self.status,
            Field::Title => &mut self.title,
            Field::Link => &mut self.link,
            Field::Timezone => &mut self.timezone,
        };
        *slot = value;
    }
}

/// What a CSV or JSON read returns: the events, plus how many rows could not be read (so a
/// health check can report it).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ReadReport {
    pub events: Vec<ExternalEvent>,
    pub skipped: usize,
}

/// Interprets every row, keeps those inside the sync window, and ends in [`finish`].
/// A later row with the same id replaces an earlier one.
pub(crate) fn to_events(
    rows: Vec<RawRecord>,
    config: &SourceConfig,
    now: DateTime<Utc>,
    format: &'static str,
) -> Result<ReadReport> {
    config.limits.check_events(rows.len())?;
    let window = Window::around(now, &config.limits);
    let total = rows.len();

    let mut skipped = 0;
    let mut order: Vec<String> = Vec::new();
    let mut latest: HashMap<String, Option<ExternalEvent>> = HashMap::new();
    for row in &rows {
        match to_event(row, config.fallback_tz) {
            Ok((id, event)) => {
                if !latest.contains_key(&id) {
                    order.push(id.clone());
                }
                latest.insert(id, event);
            }
            Err(_) => skipped += 1,
        }
    }

    // Every row failing almost always means the wrong format or columns, not an empty calendar.
    if total > 0 && skipped == total {
        return Err(Error::Parse {
            format,
            reason: "no readable events",
        });
    }

    let events = order
        .into_iter()
        .filter_map(|id| latest.remove(&id).flatten())
        .filter(|e| in_window(e.start, e.end, window))
        .collect();
    Ok(ReadReport {
        events: finish(events, config)?,
        skipped,
    })
}

/// A start or end as written.
enum Point {
    Exact(DateTime<Utc>),
    Local(NaiveDateTime),
    Date(NaiveDate),
}

const LOCAL_FORMATS: [&str; 3] = [
    "%Y-%m-%dT%H:%M:%S%.f",
    "%Y-%m-%dT%H:%M:%S",
    "%Y-%m-%dT%H:%M",
];

fn parse_point(text: &str) -> Result<Point> {
    // Spreadsheets write "2026-12-09 09:00"; RFC 3339 parsing wants the `T`.
    let text = match text.as_bytes().get(10) {
        Some(b' ') => format!("{}T{}", &text[..10], text[11..].trim_start()),
        _ => text.to_owned(),
    };
    if let Ok(t) = DateTime::parse_from_rfc3339(&text) {
        return Ok(Point::Exact(t.with_timezone(&Utc)));
    }
    for format in LOCAL_FORMATS {
        if let Ok(n) = NaiveDateTime::parse_from_str(&text, format) {
            return Ok(Point::Local(n));
        }
    }
    NaiveDate::parse_from_str(&text, "%Y-%m-%d")
        .map(Point::Date)
        .map_err(|_| Error::Time {
            reason: "unreadable time",
        })
}

fn to_utc(point: &Point, tz: Tz) -> Result<DateTime<Utc>> {
    match point {
        Point::Exact(t) => Ok(*t),
        Point::Local(n) => local_to_utc(*n, tz),
        Point::Date(_) => Err(Error::Time {
            reason: "date without time on a timed event",
        }),
    }
}

fn date_of(point: &Point, tz: Tz) -> NaiveDate {
    match point {
        Point::Exact(t) => t.with_timezone(&tz).date_naive(),
        Point::Local(n) => n.date(),
        Point::Date(d) => *d,
    }
}

fn parse_bool(text: &str) -> Result<bool> {
    match text.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "y" => Ok(true),
        "false" | "0" | "no" | "n" => Ok(false),
        _ => Err(Error::Time {
            reason: "unreadable all-day flag",
        }),
    }
}

/// `None` for statuses that never block time. Unknown statuses block: a missed block is a
/// double booking, an extra one is only a lost slot.
fn status_of(text: Option<&str>) -> Option<EventStatus> {
    match text.map(str::to_ascii_lowercase).as_deref() {
        Some("cancelled" | "canceled") => Some(EventStatus::Cancelled),
        Some("tentative") => Some(EventStatus::Tentative),
        Some("free") => None,
        _ => Some(EventStatus::Confirmed),
    }
}

/// The row's id and its event; the event is `None` for a `free` row, which still replaces an
/// earlier row with the same id.
fn to_event(row: &RawRecord, fallback: Tz) -> Result<(String, Option<ExternalEvent>)> {
    let tz = row
        .timezone
        .as_deref()
        .map_or(fallback, |name| resolve_tz(name, fallback));
    let start = parse_point(row.start.as_deref().ok_or(Error::Time {
        reason: "missing start",
    })?)?;
    let end = row.end.as_deref().map(parse_point).transpose()?;
    let all_day = match row.all_day.as_deref() {
        Some(flag) => parse_bool(flag)?,
        None => matches!(start, Point::Date(_)),
    };

    let (start, end) = if all_day {
        let first = date_of(&start, tz);
        let last = end.as_ref().map_or(first, |e| date_of(e, tz));
        day_range(first, last + Duration::days(1), tz)?
    } else {
        let start = to_utc(&start, tz)?;
        let end = to_utc(
            end.as_ref().ok_or(Error::Time {
                reason: "missing end",
            })?,
            tz,
        )?;
        if end < start {
            return Err(Error::Time {
                reason: "end before start",
            });
        }
        (start, end)
    };

    let id = row.id.clone().unwrap_or_else(|| {
        format!(
            "row-{}-{}",
            start.format("%Y%m%dT%H%M%SZ"),
            end.format("%Y%m%dT%H%M%SZ")
        )
    });
    let event = status_of(row.status.as_deref()).map(|status| ExternalEvent {
        source_id: String::new(),
        external_id: id.clone(),
        start,
        end,
        all_day,
        status,
        detail: Some(Detail {
            title: row.title.clone(),
            link: row.link.clone(),
        }),
    });
    Ok((id, event))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::diff::diff;
    use crate::mapping::{SourceKind, SourceUrl};
    use chrono::TimeZone;

    pub(crate) fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 9, 0, 0, 0).unwrap()
    }

    pub(crate) fn utc(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(y, mo, d, h, mi, 0).unwrap()
    }

    pub(crate) fn config(kind: SourceKind) -> SourceConfig {
        SourceConfig::new(
            "website",
            kind,
            SourceUrl::new("https://example.test/cal"),
            1,
            "Asia/Manila",
        )
        .unwrap()
    }

    fn row(id: Option<&str>, start: &str, end: Option<&str>) -> RawRecord {
        RawRecord {
            id: id.map(str::to_owned),
            start: Some(start.to_owned()),
            end: end.map(str::to_owned),
            ..RawRecord::default()
        }
    }

    fn read(rows: Vec<RawRecord>) -> Result<ReadReport> {
        to_events(rows, &config(SourceKind::Csv), now(), "csv")
    }

    #[test]
    fn rfc3339_with_offset_is_exact() {
        let r = read(vec![row(
            Some("a"),
            "2026-12-10T09:00:00+08:00",
            Some("2026-12-10T10:00:00+08:00"),
        )])
        .unwrap();
        assert_eq!(r.events[0].start, utc(2026, 12, 10, 1, 0));
        assert_eq!(r.events[0].end, utc(2026, 12, 10, 2, 0));
        assert!(!r.events[0].all_day);
    }

    #[test]
    fn naive_time_uses_row_timezone_then_fallback() {
        let mut berlin = row(Some("b"), "2026-12-10 09:00", Some("2026-12-10 10:00"));
        berlin.timezone = Some("Europe/Berlin".into());
        let manila = row(Some("m"), "2026-12-10T09:00", Some("2026-12-10T10:00"));
        let r = read(vec![berlin, manila]).unwrap();
        assert_eq!(r.events[0].start, utc(2026, 12, 10, 8, 0));
        assert_eq!(r.events[1].start, utc(2026, 12, 10, 1, 0));
    }

    #[test]
    fn date_only_start_is_all_day_and_end_date_is_inclusive() {
        let r = read(vec![row(Some("a"), "2026-12-10", Some("2026-12-11"))]).unwrap();
        let e = &r.events[0];
        assert!(e.all_day);
        // Manila midnight on the 10th to midnight after the 11th.
        assert_eq!(e.start, utc(2026, 12, 9, 16, 0));
        assert_eq!(e.end, utc(2026, 12, 11, 16, 0));
    }

    #[test]
    fn all_day_without_end_is_one_day() {
        let r = read(vec![row(Some("a"), "2026-12-10", None)]).unwrap();
        assert_eq!(r.events[0].end - r.events[0].start, Duration::hours(24));
    }

    #[test]
    fn missing_id_gets_stable_derived_id() {
        let rows = || {
            vec![row(
                None,
                "2026-12-10T01:00:00Z",
                Some("2026-12-10T02:00:00Z"),
            )]
        };
        let first = read(rows()).unwrap();
        assert_eq!(
            first.events[0].external_id,
            "row-20261210T010000Z-20261210T020000Z"
        );
        assert!(diff(&first.events, &read(rows()).unwrap().events).is_empty());
    }

    #[test]
    fn aliases_map_to_fields() {
        assert_eq!(field_for(" UID "), Some(Field::Id));
        assert_eq!(field_for("Start Time"), Some(Field::Start));
        assert_eq!(field_for("ends-at"), Some(Field::End));
        assert_eq!(field_for("AllDay"), Some(Field::AllDay));
        assert_eq!(field_for("Subject"), Some(Field::Title));
        assert_eq!(field_for("meeting_link"), Some(Field::Link));
        assert_eq!(field_for("tz"), Some(Field::Timezone));
        assert_eq!(field_for("client_name"), None);
    }

    #[test]
    fn cancelled_and_free_rows_do_not_block() {
        let mut cancelled = row(
            Some("c"),
            "2026-12-10T01:00:00Z",
            Some("2026-12-10T02:00:00Z"),
        );
        cancelled.status = Some("Canceled".into());
        let mut free = row(
            Some("f"),
            "2026-12-10T03:00:00Z",
            Some("2026-12-10T04:00:00Z"),
        );
        free.status = Some("free".into());
        let busy = row(
            Some("b"),
            "2026-12-10T05:00:00Z",
            Some("2026-12-10T06:00:00Z"),
        );
        let r = read(vec![cancelled, free, busy]).unwrap();
        assert_eq!(r.skipped, 0);
        let blocking: Vec<_> = r.events.iter().filter(|e| e.blocks_time()).collect();
        assert_eq!(blocking.len(), 1);
        assert_eq!(blocking[0].external_id, "b");
    }

    #[test]
    fn end_before_start_row_is_skipped_and_counted() {
        let r = read(vec![
            row(
                Some("bad"),
                "2026-12-10T05:00:00Z",
                Some("2026-12-10T04:00:00Z"),
            ),
            row(
                Some("ok"),
                "2026-12-10T05:00:00Z",
                Some("2026-12-10T06:00:00Z"),
            ),
        ])
        .unwrap();
        assert_eq!(r.skipped, 1);
        assert_eq!(r.events.len(), 1);
    }

    #[test]
    fn spring_forward_gap_row_is_skipped() {
        let mut gap = row(Some("gap"), "2027-03-14T02:30", Some("2027-03-14T03:30"));
        gap.timezone = Some("America/New_York".into());
        let ok = row(
            Some("ok"),
            "2026-12-10T05:00:00Z",
            Some("2026-12-10T06:00:00Z"),
        );
        assert_eq!(read(vec![gap, ok]).unwrap().skipped, 1);
    }

    #[test]
    fn every_row_unreadable_is_a_parse_error() {
        assert_eq!(
            read(vec![row(Some("a"), "next tuesday", None)]),
            Err(Error::Parse {
                format: "csv",
                reason: "no readable events"
            })
        );
    }

    #[test]
    fn no_rows_is_an_empty_calendar() {
        assert_eq!(read(vec![]).unwrap(), ReadReport::default());
    }

    #[test]
    fn events_outside_window_are_dropped() {
        let r = read(vec![
            row(
                Some("old"),
                "2026-11-01T01:00:00Z",
                Some("2026-11-01T02:00:00Z"),
            ),
            row(
                Some("far"),
                "2027-06-01T01:00:00Z",
                Some("2027-06-01T02:00:00Z"),
            ),
            row(
                Some("in"),
                "2026-12-10T01:00:00Z",
                Some("2026-12-10T02:00:00Z"),
            ),
        ])
        .unwrap();
        assert_eq!(r.events.len(), 1);
        assert_eq!(r.events[0].external_id, "in");
    }

    #[test]
    fn duplicate_id_last_wins() {
        let r = read(vec![
            row(
                Some("a"),
                "2026-12-10T01:00:00Z",
                Some("2026-12-10T02:00:00Z"),
            ),
            row(
                Some("a"),
                "2026-12-10T03:00:00Z",
                Some("2026-12-10T04:00:00Z"),
            ),
        ])
        .unwrap();
        assert_eq!(r.events.len(), 1);
        assert_eq!(r.events[0].start, utc(2026, 12, 10, 3, 0));
    }

    #[test]
    fn timed_event_without_end_is_skipped() {
        let r = read(vec![
            row(Some("a"), "2026-12-10T01:00:00Z", None),
            row(
                Some("b"),
                "2026-12-10T01:00:00Z",
                Some("2026-12-10T02:00:00Z"),
            ),
        ])
        .unwrap();
        assert_eq!(r.skipped, 1);
    }
}
