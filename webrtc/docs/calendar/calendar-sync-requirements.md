# Calendar sync — Requirements

The engine lives in `webrtc/src-rust/calendar-sync` (moved from the retired `moreinlaw-calendar-sync` crate, December 2026).

Status: draft v3, 9 December 2026
Replaces draft v2 (one-way only). One-way stays the default; two-way is added as an opt-in mode.

---

## 1. The model

A firm's existing calendar **stays where it is**. By default MoreInLaw only **reads** it and copies it, one way, into every MoreInLaw instance the firm or lawyer is connected to, so it shows in MoreInLaw web and the MoreInLaw mobile app.

A firm that wants MoreInLaw bookings to appear in its own calendar too can **opt in to two-way sync**. MoreInLaw then also writes its own bookings into a calendar the firm has authorised. It never edits or deletes the firm's own events.

```
                        default: read only
Firm's calendar  ─────────────────────────────────►  MoreInLaw instance(s) ──► web + mobile
(website, Google,
 Strapi, Outlook…) ◄─────────────────────────────────  (two-way only: MoreInLaw's own bookings)
```

### Sync modes

| Mode | Who takes bookings | MoreInLaw's Book button | Data flow | Default? |
|---|---|---|---|---|
| **One-way, website-owned** | Firm's website | Redirects to the website | Firm → MoreInLaw | **Yes** |
| **MoreInLaw-owned** | A MoreInLaw instance | Books in MoreInLaw | None needed | — |
| **One-way + busy feed** | Both | Books in MoreInLaw | Firm → MoreInLaw; firm's calendar *subscribes* to a MoreInLaw busy-only feed | Opt-in |
| **Two-way** | Both | Books in MoreInLaw | Firm → MoreInLaw; MoreInLaw *writes* its bookings into the firm's calendar | Opt-in |

The busy feed and two-way both let a lawyer take bookings in two places. The feed needs no credentials but can lag by hours. Two-way needs write access but lands within one sync interval.

### Ownership rule (all modes)

Every event has exactly **one owner**: the system where it was created.
- Only the owner's changes propagate.
- A synced copy is read-only on the other side; changes made to the copy are not propagated back (see FR-36 for what happens instead).
- Ownership is recorded on every synced copy (origin marker), which is also what prevents loops.

---

## 2. Goals

| ID | Goal |
|----|------|
| G1 | A firm's existing calendar is read into **every** MoreInLaw instance the organization or lawyer is connected to. |
| G2 | By default, MoreInLaw never writes to the firm's calendar. |
| G3 | Synced events are visible in MoreInLaw **web** and MoreInLaw **mobile**, including on the lawyer's own schedule. |
| G4 | An organization listed on a MoreInLaw instance (e.g. morein.ph) can send booking, video conference and other features to its own website instead. |
| G5 | Setup works for non-technical firms: paste a calendar link, pick lawyers, done. |
| G6 | A firm can opt in to two-way sync, so MoreInLaw bookings appear in its own calendar without anyone copying them by hand. |

---

## 3. Facts these requirements rest on

Verified in the code (MoreInLaw-Online `main`, MoreInLaw-Offline `main-dev`, kernel 0.6):

1. **Mobile native screens read only the instance database.** Booking, lawyer and staff calendar screens call `/db_api/lawyer_unavailable_slots` and `/db_api/lawyer_bookings`. The app has no Nostr calendar (31922/31923) code; only web pages embedded under `/app` read Nostr.
2. **Web reads both** Nostr calendar events and `/db_api/lawyer_unavailable_slots`.
3. **The instance backend does no Nostr calendar I/O**; busy blocks are signed and published in the lawyer's browser.
4. **Private keys never leave the browser**, so a server process cannot sign as a lawyer.
5. **Busy-block d tags are `autodrafter-slot-{db id}`**; synced events need their own space.
6. **Slots are 50 minutes**; overlap is decided by the kernel's `slots_overlap`.
7. **Cancelled events still block time** on the web client page today.
8. **MoreInLaw-Online's backend is on kernel 0.6**; Kernel 0.7 (external blocks, origin marker) is published and the upgrade is pending.

**Consequence:** synced events must land in each instance's **database**. Publishing them to Nostr alone would leave the mobile app's native screens blind.

---

## 4. Functional requirements — one-way (default)

### 4.1 Sources

- **FR-1** Read adapters: iCal/ICS URL (covers Google Calendar and Outlook), CSV URL, generic JSON endpoint. CSV and JSON fields: [calendar-feed-formats.md](calendar-feed-formats.md).
- **FR-2** A firm with an unusual source (e.g. a CMS such as Strapi) exposes a small JSON or ICS endpoint from its own website rather than needing a custom adapter in this crate.
- **FR-3** Read adapters have no write path. Writing lives only in separate write adapters (§5), which are compiled in and configured only for two-way.
- **FR-4** Source URLs can be secret (e.g. Google's "secret address in iCal format"). Treat them as credentials: stored encrypted on the instance, never logged, never shown back in full.

### 4.2 Where the sync runs

- **FR-5 Pull mode (default).** Each instance fetches the source itself, on a schedule, using this crate as a library inside MoreInLaw-Online's backend. The firm only pastes a link into its settings on that instance. Every connected instance pulls independently, which satisfies G1 without the instances coordinating.
- **FR-6 Push mode (optional).** A CLI (`moreinlaw-calendar-sync`) the firm runs itself, for sources that aren't reachable from the internet. It writes to each instance through an authenticated, scoped API endpoint. *(Dropped: the sync runs only inside the backend.)*
- **FR-7** Fetch interval configurable; default 5 minutes. Respect HTTP caching (`ETag`, `Last-Modified`).

### 4.3 Mapping

- **FR-8** Map each source calendar (or each person in a shared source) to a lawyer on the instance.
- **FR-9** Store times in UTC; interpret source times in the source's time zone, with a configured fallback for sources that omit one (e.g. Asia/Manila).
- **FR-10** An external event that doesn't align with 50-minute slots blocks **every slot it overlaps** (`slots_overlap`).
- **FR-11** All-day events block the whole day.
- **FR-12** Recurring events (RRULE, EXDATE, overrides) are expanded over a horizon, default the next 90 days.

### 4.4 Importing

- **FR-13** Each external event becomes an **external block** in the instance database, marked with its source and external id, separate from MoreInLaw's own bookings and unavailable slots.
- **FR-14** Edits move the block; events deleted or cancelled at the source are removed. Cancelled events never block time (also fix fact 7 for Nostr events).
- **FR-15** Idempotent: re-running with an unchanged source changes nothing. A run that fails part-way leaves the previous good state in place.
- **FR-16** A source that goes unreachable keeps its last good blocks and shows a "last synced" warning to the lawyer and firm admin. It does not wipe the lawyer's schedule.
- **FR-17** Events carrying a MoreInLaw origin marker (they came from the busy feed or two-way writes) are **skipped** on import, so MoreInLaw bookings never come back as external blocks.

### 4.5 Visibility

- **FR-18** Client booking pages (web and mobile native) treat external blocks as unavailable, through `/db_api/lawyer_unavailable_slots`.
- **FR-19** The lawyer's own calendar (web and mobile) shows external blocks alongside MoreInLaw bookings, labelled by source (e.g. "Website").
- **FR-20** What the lawyer sees depends on the detail setting (§7, D2): busy-only or with title and meeting link.
- **FR-21** Optional Nostr mirror: external blocks published as kind 31923 under the kernel's external d-tag prefix (§8). Not required for visibility.

### 4.6 Busy feed (opt-in)

- **FR-22** Each instance can serve a per-lawyer ICS feed of MoreInLaw bookings as **busy-only** (no client names, no case text), at a secret URL the lawyer can rotate.
- **FR-23** Each feed event carries the MoreInLaw origin marker (e.g. UID `{booking-id}.{instance-host}@moreinlaw`) so FR-17 can skip it.
- **FR-24** The settings screen states plainly that subscribed calendars refresh on the provider's schedule, so double bookings are possible until the feed refreshes.

### 4.7 Redirects for listed organizations

- **FR-25** Each organization, and optionally each lawyer, has a per-feature setting: handled by MoreInLaw, or redirected to a URL. Features at minimum: booking, video conference, pro bono request, payment.
- **FR-26** A redirect URL must be on a domain the organization has **verified** (DNS TXT record or a file under `/.well-known/`). Unverified URLs are rejected.
- **FR-27** Clients see that they are leaving MoreInLaw and where they are going before the redirect.
- **FR-28** The mobile app honours the setting: in website-owned mode the native Book button opens the firm's URL instead of `BookSchedulePage`.
- **FR-29** If listings are shown across instances, the redirect settings and verification result are part of the federated organization profile (kernel types), so every instance renders them the same way.

---

## 5. Functional requirements — two-way (opt-in)

Everything in §4 still applies. Two-way adds the outbound direction.

### 5.1 Turning it on

- **FR-30** Two-way is off unless a firm admin turns it on for a lawyer and authorises a **write target**. Turning it off stops all writes; optionally removes MoreInLaw-written events from the target.
- **FR-31** Write adapters, first set: Google Calendar API (OAuth), CalDAV (covers many hosted calendars), Strapi REST (API token). Microsoft Graph for Outlook later.
- **FR-32** Credentials use the narrowest scope the target offers (e.g. events on one calendar only), are stored encrypted on the instance, and can be revoked from settings. A revoked or expired credential pauses outbound sync and alerts the firm admin; inbound keeps working.
- **FR-33** Write target may be the same calendar as the read source or a separate one (e.g. a dedicated "MoreInLaw bookings" calendar). Recommend a separate calendar: it keeps MoreInLaw's writes visibly apart and easy to remove.

### 5.2 Writing

- **FR-34** Each instance writes **only the bookings it owns** into the target: create on booking, update on reschedule, delete or mark cancelled on cancellation. When a lawyer is connected to several instances, each writes its own bookings; none touches another's.
- **FR-35** Every written event carries the MoreInLaw origin marker (instance host + booking id), so FR-17 skips it on import and the writer can find its own events again.
- **FR-36** The writer never edits or deletes an event it didn't write. If someone edits or deletes a MoreInLaw-written event on the firm's side:
  - an **edit** is overwritten on the next run (MoreInLaw owns it), and
  - a **deletion** is **not** treated as a cancellation. The event is not re-created, and the lawyer is alerted to cancel in MoreInLaw if that's what they meant. Cancelling a client's booking has consequences (notifications, payments), so it only happens in the system that owns the booking.
- **FR-37** Detail written outbound: busy-only by default ("Busy — MoreInLaw"). Client name and meeting link are an opt-in per firm, since the target is the firm's own private calendar.
- **FR-38** Outbound runs on every booking change (event-driven) plus a periodic reconcile pass that repairs drift. It must not depend on the lawyer opening their calendar page.

### 5.3 Conflicts

- **FR-39** Before confirming a MoreInLaw booking for a two-way or busy-feed lawyer, the instance re-reads the source (a fresh pull for that lawyer, short timeout) to narrow the window for double bookings. If the source can't be reached in time, the booking proceeds on the last good data.
- **FR-40** A double booking (a firm-owned event and a MoreInLaw booking overlapping) is **flagged** to the lawyer and firm admin. Neither event is cancelled or moved automatically.
- **FR-41** Where the target supports change notifications (Google push notifications, Strapi webhooks), use them to trigger an immediate pull, in addition to the interval.

---

## 6. Non-functional requirements

- **NFR-1 Privacy.** Nothing beyond start, end and "Busy" goes to public relays or the busy feed. Logs never contain event titles, client names, source URLs or credentials.
- **NFR-2 Keys.** The sync never holds a lawyer's nsec.
- **NFR-3 Isolation.** One failing source, target or lawyer doesn't stop the others. Outbound failure never blocks inbound.
- **NFR-4 Bounded work.** Limits on feed size, number of events and recurrence expansion; rate limits and backoff on write targets.
- **NFR-5 Simple setup.** One-way: paste a link, map it to a lawyer, preview the next week's blocks, save. Two-way: one extra "Connect Google Calendar" (or similar) step.
- **NFR-6 Safe by default.** Nothing is written outside MoreInLaw unless two-way has been explicitly turned on.

---

## 7. Decisions to make

### D1. Where the sync runs by default
Pull inside each instance (FR-5) vs. a firm-run CLI (FR-6). **Leaning: pull.** It needs nothing from the firm but a link, and reaches every connected instance automatically. Two-way also runs inside the instance, since the instance owns the bookings it writes.

### D2. How much detail reaches the instance
For listed firms, syncing details puts the firm's client data on morein.ph's server.

| Option | Lawyer sees in app | Where client details live |
|---|---|---|
| **Busy-only** | "Busy (Website)" | Only on the firm's side |
| **Full detail** | Title, client, meeting link | Also on the instance |
| **Busy on instance + app reads the source on the phone** | Full detail, merged on device | Only on the firm's side and the lawyer's phone |

**Leaning:** busy-only by default; full detail opt-in per firm; on-device reading as a later phase.

### D3. Nostr mirror in v1?
Not needed for visibility. If wanted, it needs a signing answer (NIP-46 remote signer or a delegated firm key). **Leaning:** not in v1.

### D4. First write targets for two-way
Google Calendar API, CalDAV, Strapi. Which do the first firms need first?

**Decided (December 2026): CalDAV first.** It needs no OAuth app (Google's consent screen and
verification are weeks of lead time and a callback route on every instance host), and the
iCalendar UID can be the origin marker itself, so an instance finds its own events again without a
lookup table. It covers Fastmail, iCloud, Nextcloud, Zimbra and most hosted calendars, but **not
Google Calendar**, whose CalDAV endpoint also needs OAuth. Google and Strapi follow as further
`WriteTarget` implementations; nothing in the reconcile changes for them.

### D5. Phasing
**Leaning:** v1 = one-way + redirects. v1.1 = busy feed. v2 = two-way. Two-way depends on the origin marker and external block storage from v1, so nothing in v1 needs redoing.

---

## 8. Changes required in other repos

### MoreInLaw-Kernel (0.7)
- External block type and the external d-tag prefix (e.g. `moreinlaw-ext-{source}-{id}`), with a builder and test vectors.
- Origin marker format, shared by the busy feed and two-way writes (FR-23, FR-35).
- Organization profile types for per-feature redirects and domain verification (FR-25, FR-29), if federated.
- Correct the `calendar.rs` comment saying the phone app reads Nostr calendar events.

### MoreInLaw-Online
- Upgrade the backend from kernel 0.6 to 0.7.
- Depend on this crate; run the pull worker (FR-5).
- Database: external blocks (source, external id, lawyer, start, end, optional detail); sync state; for two-way, a table mapping each booking to the event id it was written as in each target.
- Include external blocks in `/db_api/lawyer_unavailable_slots`; include them, labelled, in the lawyer calendar API.
- Settings UI: calendar sources, detail level, redirects with domain verification, busy feed URL, two-way toggle with "Connect calendar" (OAuth) flow.
- Booking flow: fresh source check before confirming (FR-39); booking-change hook for outbound (FR-38).
- Conflict alerts (FR-40) and credential/sync health alerts (FR-16, FR-32).
- Optional: busy ICS feed (FR-22), push-mode endpoint (FR-6).
- Fixes: cancelled events treated as busy; one relay list from the kernel's `DEFAULT_RELAYS`.

### MoreInLaw-Offline
- Show external blocks with their source label on the lawyer and staff calendar screens.
- Show conflict and sync-health alerts.
- Honour booking redirects on the native Book button (FR-28).
- Later: read the lawyer's calendar source on the device (D2, third option).

### A firm's own website
- One-way: only if its source has no ICS export, a small endpoint that returns appointments as ICS or JSON.
- Two-way with Strapi as the target: an API token scoped to the appointments collection, and a field to hold the MoreInLaw origin marker.

---

## 9. This crate's shape

- **Library:**
  - Read adapters (ICS, CSV, JSON), recurrence expansion, mapping to kernel types, diffing against the previous run.
  - Write adapters (CalDAV built; Google Calendar and Strapi later) behind a `sync` Cargo feature, so default builds contain no write code. The backend has its own `sync` feature that switches it on, off by default.
  - Origin-marker handling and the ownership rules (FR-17, FR-35, FR-36).
  - No database code; the caller supplies storage through a trait.
- **Packaging:** the `calendar-sync` crate in MoreInLaw-Online's backend workspace, not published. No CLI: the backend worker replaces it, so push mode (FR-6) is dropped.
- The kernel stays I/O-free; all fetching, parsing and writing of outside calendars lives here.

---

## 10. Acceptance criteria

### One-way (default)

| Goal | Test |
|---|---|
| G1 | An event added to the firm's calendar appears as unavailable on **each** connected instance within one fetch interval. |
| G2 | With two-way off, no request from the sync modifies anything outside MoreInLaw; a one-way build contains no write adapters. |
| G3 | The same event blocks the time on the web booking page and the mobile native booking screen, and appears on the lawyer's calendar on web and mobile. |
| G3 | Deleting or cancelling the event at the source frees the time everywhere within one interval. |
| G4 | With booking redirected, the Book button on web and mobile opens the firm's verified URL; an unverified URL can't be saved. |
| G5 | A firm connects a Google Calendar by pasting its ICS link, with no code or server. |
| — | Two consecutive runs with an unchanged source make no changes. |
| — | If the source is down, existing blocks stay and a "last synced" warning shows. |

### Two-way (opt-in)

| Goal | Test |
|---|---|
| G6 | A booking made on a MoreInLaw instance (web or mobile) appears in the firm's target calendar within one interval, without the lawyer opening any page. |
| G6 | Rescheduling or cancelling it in MoreInLaw updates or removes it in the target. |
| — | MoreInLaw-written events are not imported back as external blocks. |
| — | The sync never edits or deletes an event it didn't write. |
| — | Deleting a MoreInLaw-written event on the firm's side does not cancel the MoreInLaw booking; the lawyer is alerted. |
| — | Overlapping bookings on both sides are flagged; neither is changed automatically. |
| — | Revoking the credential pauses outbound with an alert; inbound continues. |
| — | Two instances writing for the same lawyer never touch each other's events. |

---

## 11. Open questions

1. **Each firm's source:** where its appointments live, and whether it has an ICS export or needs an endpoint on its website. Answered per firm during setup.
2. **Each firm's mode:** one-way website-owned, MoreInLaw-owned, or two-way.
3. **D2:** busy-only by default with full detail opt-in?
4. **D4:** for a firm going two-way, which target first: Google Calendar, CalDAV or Strapi?
5. **D5:** agree with v1 one-way + redirects, v2 two-way?
6. **Redirect settings:** federated through the kernel, or local to morein.ph for now?
7. **Features to redirect:** booking, video conference, pro bono request, payment. Anything else?
