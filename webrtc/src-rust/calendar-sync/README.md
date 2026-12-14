# calendar-sync

Shows a law firm's existing calendar inside MoreInLaw. The firm keeps its calendar where it is
(Google Calendar, Outlook, its own website); this crate reads it and turns each appointment into a
busy block on every MoreInLaw instance the firm or lawyer is connected to. Clients booking on
MoreInLaw web or the mobile app then can't pick a time the lawyer is already taken.

It only **reads** the firm's calendar. **Two-way** sync is planned: a firm will be able to opt in, and
MoreInLaw's own bookings would then be written into a calendar the firm has authorised. Even then it
will never edit or delete an event the firm created.

## How it fits

```
                              read only
Firm's calendar  ────────────────────────────►  MoreInLaw instance database ──► web + mobile
(ICS, CSV or JSON link)         ◄─────────────  (two-way, planned: MoreInLaw's own bookings)
```

- **Pull mode.** The backend in this workspace uses this crate as a library and runs `sync_source` for
  the firm's calendar link on a schedule (for example every 5 minutes). The firm only pastes a link
  into its settings. Each connected instance pulls on its own.

Synced events land in the instance's **database**, not only on Nostr, because the mobile app's
built-in booking and calendar screens read only the database.

## What it guarantees

- **Read-only today.** This version contains no code that writes to an outside calendar. Two-way
  sync (planned) will be opt-in.
- **One owner per event.** An event is only ever changed by the system that created it. MoreInLaw's
  own events carry an origin marker (`{booking-id}.{instance-host}@moreinlaw`), so they are never
  imported back as busy blocks.
- **Busy-only by default.** Only start and end times reach the instance. Titles and meeting links
  are kept only if the firm opts in.
- **Safe on failure.** A feed that is too large, malformed or over the limits is rejected instead
  of being partly imported. If a calendar can't be fetched or read, the sync run keeps its last
  good blocks and leaves `last_ok` unchanged, so the instance can show a "last synced" warning
  instead of clearing the lawyer's schedule.
- **Private.** Calendar links are treated as passwords. Errors and logs never contain links, event
  titles or client names.
- **No database code.** The caller supplies storage by implementing the `Store` trait.

## Features

| Feature | Default | Adds |
|---|---|---|
| `fetch` | yes | Fetching calendars over HTTP (respects `ETag` / `Last-Modified`) and the sync run |

Planned: a `kernel` feature (mapping events to 50-minute slots) and a `sync` feature (two-way).

## Modules

| Module | Holds |
|---|---|
| `event` | `ExternalEvent`: one busy window in UTC, with optional `Detail` (title, link) |
| `origin` | `OriginMarker` and `is_moreinlaw_origin`: recognising events MoreInLaw wrote itself |
| `mapping` | `SourceConfig` (one calendar mapped to one lawyer), `DetailLevel`, time-zone conversion |
| `source` | `ReadSource`, the trait every reader implements; `ics`, `csv` and `json` readers. CSV and JSON share one field contract: `webrtc/docs/calendar/calendar-feed-formats.md` |
| `fetch` | HTTP fetching (`fetch` feature): `client`, with `ETag` / `Last-Modified` caching and a size limit |
| `sync` | `sync_source` and `SyncOutcome`: one run for one source (fetch, parse, diff, store). Keeps the last good blocks on failure and fetches in full at least daily (`fetch` feature) |
| `recurrence` | Expanding repeating events over the next 90 days |
| `diff` | `diff` and `Changes`: what to add, change or remove since the last run |
| `store` | `Store`, the storage trait the caller implements, and `MemoryStore` for tests and dry runs |
| `limits` | `Limits`: caps on feed size, event count and repeats |
| `error` | `Error` and `Result` |

## Status

Early. Working: the ICS reader (Google Calendar, Outlook) with repeating events, the CSV and JSON
readers, HTTP fetching with caching and size limits, diffing, the in-memory store, the sync run and
the backend wiring (tables, worker). Not yet built: slot mapping and the two-way writers. Expect the API to change before 1.0.

## Tests

```bash
cargo test -p calendar-sync
cargo test -p calendar-sync --all-features
```

## History

This was the separate `moreinlaw-calendar-sync` crate (crates.io 0.1.0 and 0.2.0). It was moved here
with its commit history so the sync lives with the app that runs it. The command-line tool was
dropped; the backend worker replaces it. Requirements and design decisions:
`webrtc/docs/calendar/calendar-sync-requirements.md`.
