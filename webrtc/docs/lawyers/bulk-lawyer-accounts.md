# Bulk lawyer accounts

A Host uploads a list of lawyers (CSV: `full_name`, optional `group` and `email`, at most 10,000
rows per batch) and gets one claim code per lawyer. No account exists until the lawyer claims it:
on `/claim` they enter the code, scan or upload the QR on their IBP card (or type the roll number
when IBP cannot be reached), and pick a new key or one they already hold. The claim creates an
approved lawyer under the Host's name, issues the badge and marks the roster for republishing.

## Moving parts

| Piece | Where |
|---|---|
| Batches, accounts, reissue, revoke, export | `src-rust/src/components/api/lawyer_batches.rs`, `/api/host/lawyer_batches` (Host only) |
| Claim | `src-rust/src/components/api/lawyer_claim.rs`, `POST /api/lawyer_claim` (public, shares `/idp_verify`'s rate limit) |
| Tables | `lawyer_account_batches`, `provisioned_lawyer_accounts` (migration 143) |
| Host UI | Accounts → Lawyer accounts (`SuperAdmin/Accounts/LawyerAccountsPanel.tsx`, `BulkLawyerDialog.tsx`, `ClaimCodesResult.tsx`) |
| Claim page | `src/components/Auth/ClaimPage.tsx` |

- Codes are stored only as an HMAC. The create and reissue answers (`Cache-Control: no-store`) are
  the only copy; the browser puts them in a ZIP of parts (mail-merge CSV, printable QR slips,
  links). The code travels after `#` in the link, so it never reaches a server log.
- Codes expire after `CLAIM_CODE_TTL_DAYS` (default 30, at most 365). Reissuing gives an unclaimed
  account a new code and kills the old one.
- A roll number already linked to another account refuses the claim, keeps the code valid and
  flags the account for the Host (`roll_conflict_at`).
- Only a roll number read from the IBP card, under the Host's name, is linked to the profile. A
  typed one, or one whose IBP name differs, is kept on the claim row (`unverified_roll_hmac`) and
  links nothing, so someone using another lawyer's number or card cannot lock that lawyer out;
  the Host sees "Roll number not verified" or "Name differs from IBP".

## Keys

Both are 64-character hex, set once (rotating either breaks what was hashed with it). Unset turns
the feature off: the Host routes and the claim answer 503.

- `CLAIM_CODE_HMAC_KEY`: hashes claim codes.
- `ROLL_NUMBER_HMAC_KEY`: hashes roll numbers; also used by account linking.

## Roster size

The Host-group roster is one Nostr event listing up to `MAX_ROSTER_MEMBERS` (from the kernel: 2,000
in 0.6.0, 10,000 in 0.5.1) as `p` tags, about 72 bytes each: 143 KB at 2,000 members, 713 KB at 10,000. **No default
relay took a 10,000-member roster**, and most refuse one of 2,000 (see the relay test below), so a
Host with more than about 2,000 members has a roster that most relays drop. Paged rosters are a
separate kernel task.

## Load check (2026-12-07)

Postgres 16 loaded with `db/dump.sql`, seeded with 10,000 claimed lawyers (users, profiles,
approvals, rooms, claimed account rows; half with refresh tokens, renewal dates spread over 60
days). The release backend image ran on an internal-only Docker network and was timed over HTTP
from the host. The upload step added 10,000 more accounts first, so the list timings ran over
30,000 rows. Target: median under 300 ms per API call.

| Call | Median | Max | Runs |
|---|---:|---:|---:|
| Batch upload, one chunk of 1,000 rows | 129 ms | 148 ms | 10 |
| Host list, page 1 (50, by name) | 111 ms | 130 ms | 21 |
| Host list, page 200 (100, by created) | 94 ms | 200 ms | 21 |
| Host list, name search | 9 ms | 11 ms | 21 |
| Host list, claimed in the seeded batch (10,000) | 37 ms | 62 ms | 21 |
| Host batch list | 33 ms | 42 ms | 21 |
| Host CSV export, one batch of 10,000 | 156 ms | 166 ms | 5 |
| `GET /db_api/lawyers`, first page | 76 ms | 84 ms | 21 |
| `GET /db_api/lawyers`, offset 9,000 | 99 ms | 203 ms | 21 |
| `GET /db_api/lawyers`, search | 105 ms | 151 ms | 21 |
| Login (challenge + verify) | 29 ms | 36 ms | 9 |

Background workers, timed as their queries (`EXPLAIN ANALYZE`):

| Pass | Time |
|---|---:|
| Renewal sweep, expired-session select | 23 ms |
| Renewal, inactivity select | 10 ms |
| Roster member fetch (10,074 members) | 8 ms |

## Relay test (2026-12-07)

Run from the dev machine with a throwaway key, against the kernel's 10 default relays. Rosters
used their own `d` tag (`moreinlaw-relay-size-test`) and were followed by NIP-09 deletions.

| Relay | Largest roster taken | Refused at | Badges (40) |
|---|---|---|---|
| relay.primal.net | 1,500 | 2,000: "too many tags" (limit 2,000 tags) | all |
| relay.snort.social | 5,000 | 10,000: connection dropped (512 KB limit) | all |
| relay.nostr.net | 1,500 | 2,000: "too many tags" | 21 of 40: "too many events from this key (60/60s)" |
| offchain.pub | 500 | 1,000: "event too large" (64 KB limit) | none: "not in our web of trust" |
| relay.damus.io | 250 | rate-limited, then banned this IP for the rest of the test | none (banned) |
| relay.nostrplebs.com | none | needs a Nostr Plebs NIP-05 | none |
| nostr.oxtr.dev | none | "No space left on device" | none |
| nostr-pub.wellorder.net | none | down (HTTP 503) | none |
| nos.lol, nostr.mom | none | unreachable from this network | none |

The damus ban came from this test's own rapid reconnects; its 1 MB NIP-11 limit suggests it would
take larger rosters, so it is worth retesting from the server.

**Badge rate.** The release image with a throwaway `HOST_OPERATOR_NSEC` and 40 pending badges,
on a schema-only database (no real users):

- kind 30777 only: 40 badges in 103 s, about 2.6 s each
- with NIP-58 on (definition + award, 3 events per badge): 40 in 133 s, about **3.3 s each, or
  roughly 1,100 an hour**. 10,000 claims take about 9 hours to badge; a wave of 500 takes about
  30 minutes. Logins are not delayed: lawyers are approved at claim.
- The first badge waits about 25 s while the pool connects. relay.nostr.net's 60 events a minute
  per key is below the outbox's pace with NIP-58 on; the missed events are retried on later sweeps.

Only 3 of the 10 defaults took every badge (primal, snort.social, mostly relay.nostr.net). Replacing
the dead, whitelisted and web-of-trust relays in `DEFAULT_RELAYS` is a kernel change, not PR 1.

## Relay test from serverlan (2026-12-09)

Run from serverlan with a throwaway key (`docs/plan-docs/relay-probe.mjs`, gitignored). serverlan
shares the office's public address with the dev machine, so this measures the office address,
not the production VM. One connection per relay, relays one after another, 15 s between test
events, and a relay dropped at its first refusal, so no relay saw two refusals in a row. Rate
steps went 6, 15 and then 30 events a minute; damus was not rate-probed (noteguard). Deletions
were sent afterwards.

| Relay | Badge | Largest roster taken | Refused at | Pace taken (per min) |
|---|---|---|---|---|
| relay.snort.social | yes | 1,999 | 5,000: publish timed out (took 5,000 on 12-07) | 30, no refusal |
| relay.primal.net | yes | 1,999 | 5,000: "too many tags: 5001" | timed out after 1-3 events at 6 |
| relay.nostr.net | yes | 1,999 | 5,000 not sent (over its 256 KB NIP-11 limit) | 30, no refusal |
| relay.damus.io | yes | 5,000 | 10,000: "too many tags: 10001" | not probed (noteguard) |
| offchain.pub | yes (refused on 12-07) | under 1,000 | 1,000: "event too large" (~64 KB) | not probed |
| nos.lol, nostr.mom | – | – | connection failed | – |
| relay.nostrplebs.com | "needs a Nostr Plebs NIP-05" | – | – | – |
| nostr.oxtr.dev | "No space left on device" | – | – | – |
| nostr-pub.wellorder.net | – | – | connection failed | – |
| relay.fountain.fm (not a default) | yes | 10,000 | – | 30, no refusal |
| relay.ditto.pub (not a default) | yes | 5,000 | 10,000: publish timed out | not probed |
| relay.nostrcheck.me (not a default) | yes | 1,999 | 5,000 not sent (2,000-tag NIP-11 limit) | 30, no refusal |
| nostr.bitcoiner.social, nostr.data.haus (not defaults) | yes | under 1,000 | 1,000: "event too large" | not probed |
| relay.coinos.io (not a default) | "kind 30777 not allowed" | – | – | – |

Re-run on 2026-12-10 (core relays and fountain.fm, same probe and pace):

| Relay | Badge | Largest roster taken | Refused at | Pace taken (per min) |
|---|---|---|---|---|
| relay.snort.social | yes | 5,000 | 10,000 not sent (NIP-11 limit) | 30, no refusal |
| relay.nostr.net | yes | 1,999 | 5,000 not sent (NIP-11 limit) | 30, no refusal |
| relay.damus.io | yes | 5,000 | 10,000: "too many tags: 10001" | not probed (noteguard) |
| relay.nostrcheck.me | yes | 1,999 | 5,000 not sent (NIP-11 limit) | 30, no refusal |
| relay.fountain.fm | yes | 1,999 | 5,000: publish timed out | not reached |

fountain.fm failed its first re-verification day (it took 10,000 on 12-09) and returned none of
the probe's events at cleanup, so it stays a candidate. Deletions timed out on relay.nostr.net
again; damus refused the cleanup connection once, then accepted a plain connection minutes later.

The numbers in `services/relay_policy.rs` come from this table. Deletions were accepted everywhere
except relay.snort.social and relay.nostr.net (publish timed out; re-send with
`MODE=cleanup node relay-probe.mjs`, key in `docs/plan-docs/relay-probe-key.env`). Relays
that failed to connect could not be cleaned.

## Relay pacing

Sending every badge to every relay at once got this server's address banned by relay.damus.io.
Its noteguard filter allows a few notes a minute per IP, and after enough refusals in a row it
bans the IP for an hour by default, possibly at Cloudflare as well. So publishing now goes one
relay at a time:

- **Tiers, order and limits** live in `services/relay_policy.rs`, each relay with its events
  per minute and its size and tag limits (owner's decision, 2026-12-10):
  - **core**, always used even when not configured, in this order: relay.snort.social,
    relay.nostr.net, relay.damus.io, relay.nostrcheck.me;
  - **backup**, after core: relay.primal.net, nos.lol, nostr.mom, offchain.pub, then any relay
    from `HOST_BADGE_RELAYS` the table doesn't list (5 a minute, 64 KB, 1,000 tags);
  - **candidate**, never used until re-verified on several days: relay.fountain.fm,
    relay.ditto.pub, nostr.bitcoiner.social, nostr.data.haus;
  - **skip**, each with its reason: relay.nostrplebs.com, nostr.oxtr.dev,
    nostr-pub.wellorder.net, relay.coinos.io.
- **One overall cap.** All relays together get at most 60 events a minute from this server
  (`relay_pacer.rs`), on top of each relay's own limit; the per-relay limits add up to 114.
- **Revocations go first.** A revoked badge is sent before new badges, and its copies before
  every other copy, on every relay. During a claim wave, new badges would otherwise take each
  relay's room and leave a revoked lawyer showing as active for hours.
- **A badge** goes to the first relay with room (snort while it has room, then the next).
  The badge is `delivered` as soon as that relay accepts it. Every other relay gets a copy
  through `account_badge_relay_deliveries`, sent only when that relay has room, so the Host
  panel's relay retry count includes these copies during a wave. At 4 a minute, damus's copies of
  10,000 badges take about 42 hours.
- **Refusals**: `rate-limited` waits 60 s and `banned` waits an hour; neither counts as an
  attempt. A relay that is not connected or times out also waits 60 s, but that does count. Any other refusal counts toward "partial", as before.
- **NIP-58**: the definition goes to each relay once per process, and the award goes to the
  first relay only. That makes 2 events on the first relay and 1 on each copy relay, instead of
  3 on every relay.
- **Roster**: sent only to relays it fits and that have room. Above about 5,000 members it fits
  none, and the Host sees "The roster is too large for every relay." A relay skipped for lack of
  room, or that asked us to wait, gets the roster after the next debounce. Splitting the roster into
  several events is the kernel task.
- **No minute ever holds more than a relay's number.** Each relay may send half its number at
  once, between 1 and 3, and the rest of the minute refills only what is left. So damus gets at
  most 5 in any 60 s (3 a minute steady), under noteguard's ~6. A badge reserves room on its
  first relay for its NIP-58 definition and award as well, so they leave together: taken one
  at a time (until 2026-12-10), a badge used the last of a slow relay's room and the definition
  never went. A relay that holds only 2 sends the first lawyer's award at the renewal. While copies wait, the
  outbox checks every 5 s instead of every 30 s. A model of a 200-badge wave (owner page)
  had no refusals.
- Allowances live in memory, one set per backend process, and start empty after a restart.
  Two backend replicas would each pace on their own.
