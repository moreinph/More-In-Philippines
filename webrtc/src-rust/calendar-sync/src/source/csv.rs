//! Reads a spreadsheet exported as CSV (one appointment per row, with a header row) into busy
//! windows. A file without a start column, or one that isn't text, is refused and the last good
//! blocks stay. This runs every time a lawyer's connected CSV calendar is synced; a lawyer would
//! report appointments from their spreadsheet not blocking time in MoreInLaw.

use chrono::{DateTime, Utc};

use crate::error::{Error, Result};
use crate::event::ExternalEvent;
use crate::mapping::SourceConfig;
use crate::source::ReadSource;
use crate::source::record::{Field, RawRecord, ReadReport, field_for, to_events};

/// The CSV read adapter.
#[derive(Debug, Clone, Copy, Default)]
pub struct CsvSource;

impl ReadSource for CsvSource {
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
        format: "csv",
        reason,
    }
}

impl CsvSource {
    /// Like [`ReadSource::parse_at`], but also counts the rows that had to be skipped.
    pub fn parse_report(
        &self,
        bytes: &[u8],
        config: &SourceConfig,
        now: DateTime<Utc>,
    ) -> Result<ReadReport> {
        config.limits.check_bytes(bytes.len())?;
        let text = std::str::from_utf8(bytes).map_err(|_| invalid("not UTF-8"))?;
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        if text.trim().is_empty() {
            return Ok(ReadReport::default());
        }

        let mut reader = csv::ReaderBuilder::new()
            .delimiter(delimiter(text))
            .flexible(true)
            .from_reader(text.as_bytes());
        let columns: Vec<Option<Field>> = reader
            .headers()
            .map_err(|_| invalid("malformed header"))?
            .iter()
            .map(field_for)
            .collect();
        if !columns.contains(&Some(Field::Start)) {
            return Err(invalid("no start column"));
        }

        let mut rows = Vec::new();
        for record in reader.records() {
            let record = record.map_err(|_| invalid("malformed row"))?;
            config.limits.check_events(rows.len() + 1)?;
            let mut row = RawRecord::default();
            for (field, value) in columns.iter().zip(record.iter()) {
                if let Some(field) = field {
                    row.set(*field, value);
                }
            }
            rows.push(row);
        }
        to_events(rows, config, now, "csv")
    }
}

/// Excel in locales with a decimal comma exports `;`-separated files.
fn delimiter(text: &str) -> u8 {
    let header = text.lines().next().unwrap_or_default();
    if !header.contains(',') && header.contains(';') {
        b';'
    } else {
        b','
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::Limit;
    use crate::mapping::{DetailLevel, SourceKind};
    use crate::source::record::tests::{config, now, utc};

    fn read(text: &str) -> Result<ReadReport> {
        CsvSource.parse_report(text.as_bytes(), &config(SourceKind::Csv), now())
    }

    const HEADER: &str = "id,start,end,title,link\n";

    #[test]
    fn reads_header_and_rows() {
        let r = read(&format!(
            "{HEADER}a,2026-12-10T01:00:00Z,2026-12-10T02:00:00Z,Hearing,\n\
             b,2026-12-11 09:00,2026-12-11 10:00,,\n"
        ))
        .unwrap();
        assert_eq!(r.events.len(), 2);
        assert_eq!(r.events[0].external_id, "a");
        assert_eq!(r.events[1].start, utc(2026, 12, 11, 1, 0));
        assert_eq!(r.events[0].source_id, "website");
    }

    #[test]
    fn quoted_fields_with_commas_and_newlines() {
        let mut c = config(SourceKind::Csv);
        c.detail = DetailLevel::Full;
        let text = format!(
            "{HEADER}a,2026-12-10T01:00:00Z,2026-12-10T02:00:00Z,\"Smith, J. \"\"re\"\"\nline 2\",\n"
        );
        let r = CsvSource.parse_report(text.as_bytes(), &c, now()).unwrap();
        let title = r.events[0].detail.as_ref().unwrap().title.as_deref();
        assert_eq!(title, Some("Smith, J. \"re\"\nline 2"));
    }

    #[test]
    fn semicolon_delimiter_is_detected() {
        let r = read("id;start;end\na;2026-12-10T01:00:00Z;2026-12-10T02:00:00Z\n").unwrap();
        assert_eq!(r.events.len(), 1);
    }

    #[test]
    fn bom_is_stripped() {
        let r = read("\u{feff}start,end\n2026-12-10T01:00:00Z,2026-12-10T02:00:00Z\n").unwrap();
        assert_eq!(r.events.len(), 1);
    }

    #[test]
    fn empty_and_header_only_files_are_empty_calendars() {
        assert!(read("").unwrap().events.is_empty());
        assert!(read(HEADER).unwrap().events.is_empty());
    }

    #[test]
    fn missing_start_column_is_parse_error() {
        assert_eq!(read("id,when\na,today\n"), Err(invalid("no start column")));
    }

    #[test]
    fn not_utf8_is_parse_error() {
        let r = CsvSource.parse_report(&[0xff, 0xfe, 0x00], &config(SourceKind::Csv), now());
        assert_eq!(r, Err(invalid("not UTF-8")));
    }

    #[test]
    fn over_max_bytes_is_limit_error() {
        let mut c = config(SourceKind::Csv);
        c.limits.max_bytes = 10;
        let r = CsvSource.parse_report(HEADER.as_bytes(), &c, now());
        assert_eq!(r, Err(Error::Limit(Limit::Bytes)));
    }

    #[test]
    fn over_max_events_is_limit_error() {
        let mut c = config(SourceKind::Csv);
        c.limits.max_events = 1;
        let text = format!(
            "{HEADER}a,2026-12-10T01:00:00Z,2026-12-10T02:00:00Z,,\n\
             b,2026-12-10T03:00:00Z,2026-12-10T04:00:00Z,,\n"
        );
        let r = CsvSource.parse_report(text.as_bytes(), &c, now());
        assert_eq!(r, Err(Error::Limit(Limit::Events)));
    }

    #[test]
    fn moreinlaw_origin_ids_are_skipped() {
        let r = read(&format!(
            "{HEADER}b42.morein.ph@moreinlaw,2026-12-10T01:00:00Z,2026-12-10T02:00:00Z,,\n\
             a,2026-12-10T03:00:00Z,2026-12-10T04:00:00Z,,\n"
        ))
        .unwrap();
        assert_eq!(r.events.len(), 1);
        assert_eq!(r.events[0].external_id, "a");
    }

    #[test]
    fn busy_only_strips_title_and_link() {
        let r = read(&format!(
            "{HEADER}a,2026-12-10T01:00:00Z,2026-12-10T02:00:00Z,Client,https://meet.example/x\n"
        ))
        .unwrap();
        assert_eq!(r.events[0].detail, None);
    }

    #[test]
    fn error_text_never_contains_row_content() {
        let err = read("start,end\nSecret Client Name,https://meet.example/secret\n").unwrap_err();
        let shown = format!("{err} {err:?}");
        assert!(!shown.contains("Secret"), "{shown}");
        assert!(!shown.contains("meet.example"), "{shown}");
    }
}
