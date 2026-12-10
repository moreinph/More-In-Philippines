# Nostr NIPs & Event Kinds — Registry by Feature

**Last updated:** 2026-09-17
**Scope:** every Nostr NIP and event kind actually referenced in code (`webrtc/src/**`,
`webrtc/src-rust/**`, `webrtc/mls-wasm/**`, `webrtc/src-rust/paywall/**`). Documentation-only
mentions are called out separately so they aren't mistaken for implemented behaviour.

This registry organizes the inventory by **feature area** rather than by NIP-then-kind, so a
reader working on (say) the badge system or the chat system can find everything relevant in one
place. For the original file-by-file audit this replaced, see
[`historical_docs/nostr-nips-and-kinds-2026-07-28-audit.md`](../historical_docs/nostr-nips-and-kinds-2026-07-28-audit.md).

Two vocabularies are in play and are easy to confuse:

- **NIP** — "Nostr Implementation Possibility", a numbered *spec* (NIP-07 = browser signer API,
  NIP-59 = gift wrap, …). A NIP describes a mechanism.
- **Kind** — the integer in an event's `kind` field, which decides *what the event is* and how
  relays store it. Kind ranges have storage semantics defined by NIP-01:

  | Range | Class | Relay storage rule |
  |---|---|---|
  | `0`, `3`, `10000–19999` | Replaceable | keeps only the newest event per `(pubkey, kind)` |
  | `1000–9999` (and misc. low kinds) | Regular | keeps every event |
  | `20000–29999` | Ephemeral | not stored, forwarded to live subscribers only |
  | `30000–39999` | Addressable (parameterized-replaceable) | keeps newest per `(pubkey, kind, d-tag)` |

  This table is why the badge kind moved from `10777` to `30777` — see
  [Account Badges](#4-account-badges) — and why the host-group roster in
  [Lists/Sets](#8-lists--sets-nip-51) uses the addressable range too.

---

## 1. Identity & Auth

| NIP / Kind | Role | Location |
|---|---|---|
| **NIP-01** | Base protocol: event structure, ids, Schnorr signatures. Server-side signature verification is a hand-rolled NIP-01 implementation, which is what makes passwordless login possible | [global_auth.rs:223-260](../../src-rust/src/components/authentication/global_auth.rs#L223-L260) (`verify_signature`) |
| **NIP-07** | `window.nostr` browser-extension signer API. Offered as the preferred path on the single unified login screen; manual-`nsec` is the fallback | [nostrLogin.ts](../../src/components/Utils/nostrLogin.ts), [UnifiedLogin.tsx](../../src/components/Auth/UnifiedLogin.tsx) |
| **kind 42069** | Login challenge signature — one constant, one kind, for every role (client, lawyer, Super Admin, Paralegal) | `LOGIN_EVENT_KIND` [nostrLogin.ts:29](../../src/components/Utils/nostrLogin.ts#L29), signed and posted by [UnifiedLogin.tsx](../../src/components/Auth/UnifiedLogin.tsx) |

> **Finding F1 — resolved.** The original audit found kind 22242 (client) and kind 42069
> (staff) both hitting the same `POST /api/login/verify` with no in-code justification for
> either number. Login has since been consolidated onto a single `UnifiedLogin.tsx` page backed
> by `nostrLogin.ts`'s shared `performNostrLogin` helper, which signs **one** constant kind
> (42069) for every role — see that file's own module doc for the incident this fixed (the
> client path's extension signer used to post the *unsigned* event while sending the signature
> of the signed one). Kind 22242 no longer appears anywhere in this codebase. The per-role
> login pages the original audit cited (`CLogin.tsx`, `SuperAdminLogin.tsx`,
> `ParalegalLogin.tsx`, their silent-reauth counterparts) are gone; `Admin/Auth/login.tsx`
> still exists on disk but is unrouted dead code, superseded by `UnifiedLogin.tsx`.
>
> **Finding F2 — still open.** `verify_signature` includes `event.kind` in the hash it checks
> but never asserts what the kind actually is — any validly-signed event whose `content` equals
> the issued challenge still authenticates, regardless of kind. Low practical impact (the
> challenge is server-issued, single-use, random), but pinning the kind remains free
> defense-in-depth. See the
> [historical audit](../historical_docs/nostr-nips-and-kinds-2026-07-28-audit.md#f2-the-backend-never-checks-kind)
> for the full writeup.

## 2. Profile & Relay Discovery

| Kind | Spec | Purpose | Location |
|---|---|---|---|
| **0** | NIP-01 (replaceable) | Lawyer profile metadata — the central architectural bet: profiles live on Nostr, not Postgres | [NostrUtilsExt.ts:75](../../src/components/Utils/NostrUtilsExt.ts#L75), [NostrUtilsMan.ts:82](../../src/components/Utils/NostrUtilsMan.ts#L82), read at [NostrUtilsGlobal.ts:100](../../src/components/Utils/NostrUtilsGlobal.ts#L100) (`fetchMetadata`) |
| **10002** | NIP-65 | Relay list ("outbox model") | [NostrUtilsExt.ts:109](../../src/components/Utils/NostrUtilsExt.ts#L109), [NostrUtilsMan.ts:117](../../src/components/Utils/NostrUtilsMan.ts#L117) |
| **10050** | NIP-17 | DM-specific relay list, falls back to 10002 if absent | [NostrUtilsExt.ts:155](../../src/components/Utils/NostrUtilsExt.ts#L155), [NostrUtilsMan.ts:148](../../src/components/Utils/NostrUtilsMan.ts#L148) |
| **10063** | Blossom BUD-03 | Preferred media/blob servers | [NostrUtilsExt.ts:180](../../src/components/Utils/NostrUtilsExt.ts#L180), [NostrUtilsMan.ts:173](../../src/components/Utils/NostrUtilsMan.ts#L173) |

> **Caveat (recurring bug source):** a published kind-0 update is only visible if the publishing
> relay set overlaps the reading relay set — trailing-slash mismatches are enough to make
> "profile saved but didn't persist."

## 3. MLS/Marmot Chat

The end-to-end-encrypted 1:1 client↔lawyer chat. [mls-wasm](../../mls-wasm/) (Rust→WASM, built on
`mdk-core` + OpenMLS) does all crypto and emits signed events; [mlsTransport.ts](../../src/components/Utils/mlsTransport.ts)
only moves them over relays and does the gift-wrapping. **The backend sees neither plaintext
nor ciphertext.**

| Kind | Role | Location |
|---|---|---|
| **30443** | MLS key package (addressable) | `KIND_KEY_PACKAGE_ADDRESSABLE` [lib.rs:29](../../mls-wasm/src/lib.rs#L29) |
| **444** | MLS welcome rumor — never published bare, only inside a gift wrap | `KIND_WELCOME` [mlsTransport.ts:23](../../src/components/Utils/mlsTransport.ts#L23) |
| **1059** | NIP-59 gift wrap — envelope carrying the welcome, signed by an ephemeral key with randomized `created_at` | `KIND_GIFT_WRAP` [mlsTransport.ts:25](../../src/components/Utils/mlsTransport.ts#L25) |
| **445** | MLS group message — encrypted chat traffic, tagged `["h", <nostr group id>]` | `KIND_GROUP_MESSAGE` [mlsTransport.ts:24](../../src/components/Utils/mlsTransport.ts#L24) |
| **9** | Inner chat message rumor — never touches a relay in the clear | `KIND_CHAT_MESSAGE` [lib.rs:30,217](../../mls-wasm/src/lib.rs#L30) |

NIP-EE (the draft MLS-over-Nostr spec), NIP-59 (gift wrap), and NIP-44 (payload encryption)
are the governing specs. **NIP-17** (kinds 1059/14) and **NIP-04** are earlier, superseded chat
transports, still selectable via `VITE_CHAT_TRANSPORT` but not the intended design — see the
[historical audit's F6](../historical_docs/nostr-nips-and-kinds-2026-07-28-audit.md#f6-three-chat-transports-coexist)
for the full transport comparison table.

> Every N-person-group extension (e.g. a future host-group chat, see
> [Lists/Sets](#8-lists--sets-nip-51) below) is explicitly **not built yet** — the current MLS
> stack (Rust `create_group`, the WASM bindings, and `MlsChatSocket`) is hardcoded for exactly
> two parties at every layer.

## 4. Account Badges

| Kind | Spec | Role | Location |
|---|---|---|---|
| **30777** | Proprietary (addressable) | Host-signed verified-lawyer badge. `d` = lawyer hex, `p` = lawyer, `["status","active"\|"revoked"]`, `["x", <reviewed hash>]` for lawyers verified through an encrypted submission | `BADGE_KIND` [nostr_badge.rs:107](../../src-rust/src/components/services/nostr_badge.rs#L107), published from [nostr_badge.rs:182](../../src-rust/src/components/services/nostr_badge.rs#L182), fired from `approve_lawyer()` |
| **30778** | Proprietary (addressable) | **Maintainer-signed** org/Host directory entry — completes the two-tier signing model. `d` = the organization's slug, `p` = Host operator pubkey, `name`/`url`/`api` tags (`api` = where clients reach its API), optional `g` (geohash), `["v","1"]`, and `["status","suspended"\|"removed"]` once withdrawn. JSON content mirrors `name`/`url` for older readers. Published only for an approved row of `host_organizations`, only by the maintainer instance | `ORG_DIRECTORY_KIND` [nostr_org_directory.rs](../../src-rust/src/components/services/nostr_org_directory.rs), published from approve / suspend / remove in [host_registry.rs](../../src-rust/src/components/services/host_registry.rs) |
| **30779** | Proprietary (addressable) | **Host-signed** registration: an organization's application to be listed. `d` = slug, `name`, `url` (origin), optional `api` and `g`, one `relay` tag per relay, `["v","1"]`. A claim only: the maintainer instance proves the address and a Super Admin approves before a 30778 is published | `REGISTRATION_KIND` [host_registration.rs](../../src-rust/src/components/services/host_registration.rs), published by `POST /api/host/organization/directory/republish`, read by [host_registry.rs](../../src-rust/src/components/services/host_registry.rs) |
| **30009** | NIP-58 (Badge Definition, additive) | One per Host, describes the badge type so third-party clients (Damus, Amethyst) can render it | [nostr_badge.rs](../../src-rust/src/components/services/nostr_badge.rs) `build_badge_definition` |
| **8** | NIP-58 (Badge Award, additive) | One per lawyer, not addressable — sent once, ever | [nostr_badge.rs](../../src-rust/src/components/services/nostr_badge.rs) `build_badge_award` |
| **30008** | NIP-58 (Profile Badges) | The lawyer's own acceptance, client-signed | [NostrUtilsMan.ts:136-170](../../src/components/Utils/NostrUtilsMan.ts#L136-L170) `publishProfileBadges` |

`30777` uses the addressable range specifically so revocation has real teeth (re-publish to the
same `(pubkey, kind, d)` supersedes the prior event) — see why it moved off `10777` in the
[historical audit](../historical_docs/nostr-nips-and-kinds-2026-07-28-audit.md#kind-30777--moreinlaw---online-verified-lawyer-badge-proprietary).
Signing/key logic (`HOST_OPERATOR_NSEC`) is now shared with the roster feature below via
`services::nostr_keys::host_operator_keys()`.

**NIP-58 is deliberately not the primary badge mechanism** — the proprietary kind stays
authoritative; NIP-58 is an additive visibility layer only, with an accepted revocation gap (a
kind-8 award can't be un-awarded). See `docs/badges/nip58-migration-feasibility.md`.

**30778 completes the two-tier signing decision** in
[lawyer-badge-architecture.md](../badges/lawyer-badge-architecture.md#nostr-badge-layer):
per-lawyer badges (30777) are Host-signed; this directory entry is signed by the maintainer key
(`AUTODRAFTER_SECRET`) instead, so a verifier can chain "maintainer vouches for this Host
pubkey" → "this Host vouches for this lawyer." Only the maintainer instance holds that key: a Host
applies with a kind-30779 registration it signs itself, and the maintainer signs the 30778 after
approving it. Registrations are read from, and entries published to, the shared default
relays plus `REGISTRY_RELAYS` (or `HOST_BADGE_RELAYS` when that is unset). See [host-setup.md](../badges/host-setup.md) for the env vars a new Host sets
to apply.

The public `/organizations` page reads kind-30778 events from those same relays, authored by the
maintainer pubkey (`GET /api/org_directory` returns `maintainer_pubkey`, `relays`, `entry_kind`;
the pubkey comes from `MAINTAINER_NPUB`, else the key of `AUTODRAFTER_SECRET`). It keeps the newest
entry per `d` slug and skips any carrying a `status` tag (suspended/removed). Kinds 30778 and 30779
are also used by unrelated Nostr apps on public relays, so readers must always filter by author.

Withdrawing an organization publishes a NIP-09 deletion of its entry **and** a status-tagged entry
stamped one second later (a deletion covers events up to its own time, so the same second would
delete the tombstone too). Not every relay honours deletion, but every relay replaces an
addressable event with a newer one, so the status-tagged entry is what reliably hides it.

### Lawyer-verification manifest (kind 4777)

| Kind | Spec | Role | Location |
|---|---|---|---|
| **4777** | Proprietary (regular) | Manifest a lawyer signs when applying for verification through the VD app: identity fields, per-file hashes, and a commitment (`wrapped_file_key_sha256`) to the NIP-44-wrapped file key. Signed by the lawyer's own key | `api/lawyer_verification.rs` (AD side) |

The event goes to AD over HTTPS only (`POST /api/lawyer_verification/submissions`); it is never
published to a relay. AD checks the signature, that the kind is 4777, that the signer is the
logged-in lawyer, and that `created_at` is fresh. Unlike the login kind (finding F2), the kind
is pinned. AD keeps the whole signed event as proof of what was submitted. The content may
carry an optional `client_screening` (`label` from a fixed list, optional `confidence` 0 to 1):
the phone's own screening of the affidavit. AD checks only its shape, refuses a bad one as
`bad_content`, and shows it in the Host lawyer list. Contract:
`docs/plan-docs/vd-lawyer-verification-ad-plan.md` (local, gitignored).

## 5. Calendar

| Kind | Spec | Purpose | Location |
|---|---|---|---|
| **31922** | NIP-52 (date-based, addressable) | Read only | [Client/Calendar/NostrCalendar.tsx:47](../../src/components/Client/Calendar/NostrCalendar.tsx#L47) |
| **31923** | NIP-52 (time-based, addressable) | Anonymized busy blocks; publish + read | [Admin/Calendar/NostrCalendar.tsx:189](../../src/components/Admin/Calendar/NostrCalendar.tsx#L189) |

`d` tag is `autodrafter-slot-<db row id>`, so re-publication on cancellation replaces rather than
duplicates. Only the time range and a generic title are published — no client identity or case
text — so the attorney-client relationship isn't leaked to public relays.

## 6. Payments

The Lightning `paywall` workspace member (`webrtc/src-rust/paywall/`, not a separate top-level
directory — CLAUDE.md's "Additional Services" note describes it as running on its own port).

| Kind | Spec | Purpose | Location |
|---|---|---|---|
| **9734** | NIP-57 (Zap Request) | Signed zap request accepted on the invoice callback | [nip57.rs:138](../../src-rust/paywall/src/services/nip57.rs#L138) |
| **9735** | NIP-57 (Zap Receipt) | Published on settlement; also fetched to confirm payment | [nip57.rs:173,202](../../src-rust/paywall/src/services/nip57.rs#L202) |
| **10002** | NIP-65 (Relay List) | Resolves a lawyer's relays before sending the zap receipt | [nip57.rs:30-53](../../src-rust/paywall/src/services/nip57.rs#L53) |
| n/a | NIP-47 (Nostr Wallet Connect) | Wallet balance/invoice lookups, via the `nwc` crate rather than raw kind numbers in this codebase | [nwc.rs](../../src-rust/paywall/src/services/nwc.rs) |

This is independent of the main backend's BTCPay on-chain flow (`btcpay_onchain_payments`,
`invoices` tables), which has no Nostr involvement.

## 7. Uploads

| Kind | Spec | Purpose | Location |
|---|---|---|---|
| **24242** | Blossom BUD-01 | Short-lived (1h) blob-upload authorization, bound to one exact blob's sha256 | [NostrUtilsExt.ts:249](../../src/components/Utils/NostrUtilsExt.ts#L249), [NostrUtilsMan.ts:221](../../src/components/Utils/NostrUtilsMan.ts#L221) |
| **10063** | Blossom BUD-03 | Preferred server list (also listed under [Profile & Relay Discovery](#2-profile--relay-discovery)) | see above |

## 8. Lists / Sets (NIP-51)

| Kind | Spec | Purpose | Location |
|---|---|---|---|
| **30000** | NIP-51 (Follow Set, addressable) | Host-signed "host-group roster" — this Host's non-deactivated staff and lawyers (`is_lawyer`/`is_paralegal`/`is_super_admin`; clients excluded), as discovery/membership metadata for a future MLS-based host-group chat feature (not built yet — this is roster-only) | `ROSTER_KIND` [nostr_roster.rs](../../src-rust/src/components/services/nostr_roster.rs), admin UI [HostGroupRosterPanel.tsx](../../src/components/SuperAdmin/Accounts/HostGroupRosterPanel.tsx) |

This is the **first legitimate use of NIP-51 in this codebase**. `d = "host-group"` — a fixed
identifier, since the Host operator's own pubkey (the signer) already scopes the roster to "this
instance"; no separate instance-id concept was introduced. Content is public (plain `p` tags per
member) — no NIP-04-encrypted private-members section for v1. Signed with the same
`HOST_OPERATOR_NSEC` / `HOST_BADGE_RELAYS` as the kind-30777 badge (see
[Account Badges](#4-account-badges)), via the shared `services::nostr_keys::host_operator_keys()`
helper.

**Membership was narrowed to staff/lawyers-only 2026-09-25** (originally every non-deactivated
account, any role) — a future host-group chat was never meant to include clients, and including
them churned the roster on every client signup for no benefit. Republishing is now **also**
automatic, triggered from the same account-lifecycle chokepoints that already issue badges
(lawyer approval and claim, paralegal invite redemption) plus deactivation/reactivation — the
only places staff/lawyer membership actually changes. Since migration 143 those chokepoints only
call `nostr_roster::mark_roster_dirty()` (sets `host_group_roster_state.dirty_since`); a worker
publishes at most once every `ROSTER_DEBOUNCE_SECS` (default 60) while the roster is dirty, so a
bulk claim wave costs one publish a minute instead of one full roster per lawyer. The
admin-triggered `POST /host/organization/roster/republish` endpoint still publishes immediately,
as a manual backfill/force-refresh.

**Size cap.** `moreinlaw-kernel` 0.5.1 `build_roster` keeps only the first `MAX_ROSTER_MEMBERS`
(10,000) members, silently. The Host panel shows "The roster lists 10,000 of N members." when
the count is over it (`listed_member_count` in `GET /api/host/organization/roster`). A full
roster is about 700 KB, over snort.social's 512 KB NIP-11 limit; splitting the roster changes a
protocol shared with other readers and is a separate kernel task.

> **Collision noted in the original audit — now moot.** The 2026-07-28 audit flagged an
> experimental `VideoConference2.tsx` WebRTC-signaling path that also (mis)used kind 30000,
> colliding with NIP-51's real meaning — see
> [F3 in the historical audit](../historical_docs/nostr-nips-and-kinds-2026-07-28-audit.md#f3-kind-30000-collides-with-nip-51-and-is-the-wrong-range-for-signaling).
> That experimental path (and `VideoConference2.tsx` itself) no longer exists in this codebase
> — the shipped video component (`Video/VideoConference.tsx`) has no Nostr involvement at all,
> signaling goes through PeerJS. The host-group roster above is this codebase's sole current
> user of kind 30000.

Other NIP-51 kinds (follow sets' relatives — kind 30003 bookmark sets, kind 10000 mute list,
etc.) are not used anywhere in this codebase.

---

## NIPs referenced but *not* implemented

| NIP | Status |
|---|---|
| **NIP-04** | **Removed.** Legacy encrypted DMs. Every remaining mention is a tombstone comment marking what replaced it. |
| **NIP-09** | **Not implemented.** Deletion requests (kind 5) are documented as background/rationale for why badge revocation uses addressable supersession instead; nothing publishes a kind-5 event. |
| **NIP-58** | Additive only for lawyer badges (see [Account Badges](#4-account-badges)) — a full migration away from proprietary kind 30777 was evaluated and explicitly rejected. |
| **NIP-42** | **Not implemented.** No relay `AUTH` message, no `relay`/`challenge` tags — login uses its own app-specific challenge-in-`content` scheme instead (see [Identity & Auth](#1-identity--auth)). |

---

## Quick reference

| Kind | Class | Name | Direction | Spec |
|---|---|---|---|---|
| 0 | Replaceable | Profile metadata | publish + read | NIP-01 |
| 1 | Regular | Text note (feed) | read only | NIP-01 |
| 8 | Regular | NIP-58 badge award (additive) | publish (server only) | NIP-58 |
| 9 | Regular | MLS inner chat message | never on relay | NIP-EE |
| 444 | Regular | MLS welcome rumor | never bare (wrapped) | NIP-EE |
| 445 | Regular | MLS group message | publish + read | NIP-EE |
| 1059 | Regular | Gift wrap | publish + read | NIP-59 |
| 4777 | Regular | Lawyer-verification manifest | sign → backend (HTTPS, never a relay) | proprietary |
| 9734 | Regular | Zap request | publish (paywall) | NIP-57 |
| 9735 | Regular | Zap receipt | publish + read (paywall) | NIP-57 |
| 10002 | Replaceable | Relay list | publish + read | NIP-65 |
| 10050 | Replaceable | DM relay list | publish + read | NIP-17 |
| 10063 | Replaceable | Blossom server list | publish + read | BUD-03 |
| 24242 | Ephemeral | Blossom upload auth | sign → HTTP header | BUD-01 |
| 30000 | Addressable | Host-group roster | publish (server) + read | NIP-51 |
| 30008 | Addressable | NIP-58 profile badges (additive) | publish + read (client-signed) | NIP-58 |
| 30009 | Addressable | NIP-58 badge definition (additive) | publish (server only) | NIP-58 |
| 30443 | Addressable | MLS key package | publish + read | NIP-EE |
| 30777 | Addressable | Verified-lawyer badge | publish (server only) | proprietary |
| 30778 | Addressable | Org/Host directory entry (maintainer-signed) | publish (maintainer instance only) | proprietary |
| 30779 | Addressable | Organization registration (Host-signed application) | publish (every Host) + read (maintainer instance) | proprietary |
| 31922 | Addressable | Calendar event, date-based | read only | NIP-52 |
| 31923 | Addressable | Calendar event, time-based | publish + read | NIP-52 |
| 42069 | Regular | Login challenge (every role) | sign → backend | app-specific |

### Related documents

- [nostr-explainer.md](nostr-explainer.md) — plain-language intro
- [lawyer-badge-architecture.md](../badges/lawyer-badge-architecture.md) — full badge spec incl. privacy assessment
- [nip58-migration-feasibility.md](../badges/nip58-migration-feasibility.md) — why NIP-58 stays additive, not primary
- [mls-chat-architecture.md](../chat/mls-chat-architecture.md) — MLS design and known gaps
- [chat-architecture-decision.md](../chat/chat-architecture-decision.md) → [chat-marmot-decision.md](../chat/chat-marmot-decision.md) — NIP-04 → NIP-17 → MLS pivot history
- [NOSTR_INTEGRATIONS.md](NOSTR_INTEGRATIONS.md) — integration notes
- [historical_docs/nostr-nips-and-kinds-2026-07-28-audit.md](../historical_docs/nostr-nips-and-kinds-2026-07-28-audit.md) — the original file-by-file audit this registry replaced, including the full F1–F6 findings
