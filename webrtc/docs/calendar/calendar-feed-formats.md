# Calendar feed formats: CSV and JSON

A firm whose appointments have no ICS export (a spreadsheet, a CMS such as Strapi, its own
website) can connect them to MoreInLaw as a **CSV** or **JSON** link instead (FR-1, FR-2 in
[calendar-sync-requirements.md](calendar-sync-requirements.md)). The lawyer picks the format under
Profile → Calendars or the Schedule page's "Add calendar" dialog. The link must be a public
`https://` address, and it is treated as a password.

MoreInLaw fetches the link every few minutes (respecting `ETag` / `Last-Modified`), and every
appointment in it blocks that time for bookings. Both formats use the same fields. The reader is
`webrtc/src-rust/calendar-sync/src/source/record.rs`.

## Fields

Names ignore case. A space or `-` counts as `_`, so `Start Time` is `start_time`. Unknown fields
are ignored.

| Field | Also accepted | Required | Meaning |
|---|---|---|---|
| `start` | `start_time`, `starts_at`, `dtstart` | yes | When it starts (formats below). |
| `end` | `end_time`, `ends_at`, `dtend` | timed events | When it ends, **exclusive**: an appointment ending at 10:00 leaves 10:00 free. For all-day events this is the **last day, inclusive**, and may be left out for a one-day event. |
| `id` | `uid`, `event_id` | recommended | Stable id. Without one, the id is made from the times, so a moved appointment is removed and re-added instead of updated. |
| `all_day` | `allday` | no | `true`/`false`, `yes`/`no`, `1`/`0`. A `start` with no time already means all-day. |
| `status` | | no | `confirmed` (default), `tentative` (still blocks), `cancelled`/`canceled` (frees the time), `free` (ignored). Any other value blocks. |
| `title` | `summary`, `subject` | no | Shown only to the lawyer, and only if the calendar is set to keep titles. |
| `link` | `url`, `meeting_link` | no | Meeting link; same rule as `title`. |
| `timezone` | `tz`, `time_zone` | no | IANA name, e.g. `Asia/Manila`, for times written without an offset. Otherwise the calendar's time zone (chosen when connecting) is used. |

### Time formats

- `2026-12-10T09:00:00+08:00` or `2026-12-10T01:00:00Z`: an exact moment.
- `2026-12-10T09:00`, `2026-12-10 09:00` or `2026-12-10 09:00:00`: local time in `timezone`.
- `2026-12-10`: a whole day.

A local time that doesn't exist (skipped by a daylight-saving change) makes that row unreadable.

## CSV

- First row is the header.
- Values containing commas, quotes or line breaks are quoted the standard way (`"Smith, J."`,
  `""` for a quote).
- `;` works as the separator too (Excel in many European locales).
- UTF-8, with or without a byte-order mark.

```csv
id,start,end,title,timezone
a-101,2026-12-10 09:00,2026-12-10 10:00,Consultation,Asia/Manila
a-102,2026-12-11T13:00:00+08:00,2026-12-11T14:30:00+08:00,Hearing,
leave,2026-12-24,2026-12-26,Holiday,
```

## JSON

Any of these shapes:

```json
[
  { "id": "a-101", "start": "2026-12-10T09:00:00+08:00", "end": "2026-12-10T10:00:00+08:00" },
  { "id": 102, "start": "2026-12-24", "end": "2026-12-26", "all_day": true }
]
```

```json
{ "events": [ { "start": "…", "end": "…" } ] }
```

```json
{ "data": [ { "id": 7, "attributes": { "starts_at": "…", "ends_at": "…", "title": "…" } } ] }
```

The last shape is Strapi's REST response: fields are read from `attributes`, and the outer `id` is
used. Numbers and booleans may be written as JSON values or as strings.

## What is read and what is refused

- **Repeating appointments are not expanded.** List each occurrence.
- Only appointments from 7 days ago to 90 days ahead are kept.
- Two rows with the same `id`: the later one wins.
- An `id` ending in `@moreinlaw` is skipped. Those are MoreInLaw's own bookings (FR-17).
- A row that can't be read (no start, a timed event with no end, an end before its start, an
  unreadable date) is skipped. The rest still count.
- The whole link is refused, and the times from the last good read keep blocking, when the file:
  - isn't UTF-8 or JSON;
  - has no `start` column, or no list of events;
  - is too large (5 MB, or more than 10,000 rows);
  - has rows that **all** fail.

  The lawyer then sees a sync warning on the calendar.
- An empty file, or a header with no rows, is an empty calendar: it frees all the time it blocked.
