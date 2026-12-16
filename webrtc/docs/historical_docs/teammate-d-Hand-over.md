> **Historical.** A one-off hand-over snapshot of the `teammate-d-dev` branch, written before it merged; it no longer describes the codebase. For the current architecture see the repo-root `README.md` and the per-feature docs under `webrtc/docs/`.

# teammate-d-Dev Hand-Over

**Scope**: everything on `teammate-d-dev` that isn't on `main` (merge-base `330c29f`).
**Size**: 664 commits, ~125k insertions / 16k deletions across 664 files, ~12 contributors.
This branch absorbed multiple feature branches (`UI/UX-Rework`, `teammate-a-dev`, `teammate-f-dev`,
`ann-dev`, `ralph-dev`, `lawyer-affidavit`, `lawyer-signup`, `paywall-server-dev_orticio`,
`test_runner_main`) via the PR merges visible in `git log --oneline main..teammate-d-dev`.

This document is organized by feature area, not chronologically. Each section lists the
concrete files that changed, what each one does, its key exported functions/components, and
gotchas worth knowing before touching it again. Use
`git log --oneline main..teammate-d-dev -- <path>` to drill into any file's exact commit history.

## Table of contents

0. [Nostr background (cuts across most sections below)](#0-nostr-background)
1. [Persona tab permissions, account badges, Tech-Admin removal, GitHub ticketing](#1-persona-tab-permissions-account-badges-tech-admin-removal-and-github-ticketing)
2. [Unified login, liveness, affidavit screening & signup rework](#2-unified-login-liveness-affidavit-screening--signup-rework)
3. [Calendar / booking subsystem](#3-calendar--booking-subsystem)
4. [MLS/Marmot chat and Blossom encrypted attachments](#4-mlsmarmot-chat-and-blossom-encrypted-attachments)
5. [Video conferencing room, object storage, UI theming](#5-video-conferencing-room-object-storage-ui-theming)
6. [Payments: Lightning, BTCPay, NIP-57 zaps, NWC, pro-bono](#6-payments-lightning-btcpay-nip-57-zaps-nwc-pro-bono)
7. [Cross-cutting things a new dev should do first](#7-cross-cutting-things-a-new-dev-should-do-first)

---

## 0. Nostr background

Login, lawyer profiles, calendar mirroring (§3), and chat (§4) all sit on top of Nostr identity/relays — background reading that applies across those sections rather than to one file:
[`webrtc/docs/nostr/nostr-explainer.md`](../../../webrtc/docs/nostr/nostr-explainer.md) (what Nostr is and why this repo uses it — start here if unfamiliar), [`NOSTR_INTEGRATIONS.md`](../../../webrtc/docs/nostr/NOSTR_INTEGRATIONS.md) (where Nostr touches this codebase), [`nostr-nips-and-kinds.md`](../../../webrtc/docs/nostr/nostr-nips-and-kinds.md) (event-kind registry — check here before reusing or picking a new kind number, given the badge-kind collision history in §1), and [`RELAY-ARCHITECTURE-ANALYSIS.md`](../../../webrtc/docs/nostr/RELAY-ARCHITECTURE-ANALYSIS.md) (relay selection/reliability tradeoffs, relevant to `mlsTransport.ts`'s and `NostrCalendar.tsx`'s relay-ranking logic).

---

## 1. Persona tab permissions, account badges, Tech-Admin removal, and GitHub ticketing

### Tab-permissions authorization (backend)

**`webrtc/src-rust/src/components/structs/tab_permissions.rs`**
Defines the fixed, code-level universe of dashboard tab keys and the hard eligibility ceiling that the runtime `persona_tab_permissions` matrix can only restrict within, never exceed.
- `TAB_LAWYERS` / `TAB_SCHEDULE` / `TAB_ACCOUNTS` / `TAB_LOGS` / `TAB_TAB_PERMISSIONS` / `TAB_BADGE` / `TAB_GITHUB_CONFIG` — the 7 valid tab-key constants (`VALID_TAB_KEYS`). `TAB_CERTIFICATIONS` went with the firm-wide screening queue; indigency screening is lawyer-owned now.
- `VALID_TAB_ROLES: &[&str] = &["super_admin", "paralegal"]`
- `TAB_ELIGIBILITY: &[(&str, &[&str])]` — the ceiling; `accounts`, `tab_permissions`, and `github_config` are super_admin-only (privilege delegation / secret-holding).
- `tab_eligible(tab_key: &str, role: &str) -> bool`
- `TabPermissionRow`, `TabPermissionUpdate`, `UpdateTabPermissionsRequest` — DTOs for GET/PUT.
- **Gotcha**: this file is deliberately excluded from `cargo fmt` so `TAB_ELIGIBILITY` stays one entry per line — a parity test (`webrtc/src/__tests__/hostdashboard/tabEligibility.parity.test.ts`) regexes this block against the frontend's copy in `tabCatalog.tsx`. Also note `TAB_GITHUB_CONFIG` exists here but is **not yet** in `VALID_TAB_KEYS` consumers everywhere (e.g. `db/migrations` never seeded a `github_config` row) — check current DB state before assuming it's wired end-to-end.

**`webrtc/src-rust/src/components/authentication/tab_guard.rs`**
The single authorization decision point for the tab matrix; everything else is a thin shell so inline guards and middleware guards can never disagree.
- `pub fn tab_decision(cache: Option<&TabAccessCache>, role: &str, tab_key: &str) -> bool` — pure, DB-free. Checks the ceiling first, then unconditionally allows `super_admin`, then falls back to the in-memory cache (fails closed if unloaded/missing).
- `pub fn require_tab_access(req: &HttpRequest, tab_key: &'static str) -> Result<Claims, ApiError>` — inline guard, drop-in replacement for old `require_tech_admin`/`require_super_admin_or_paralegal` call sites.
- `require_tab_lawyers` / `require_tab_schedule` — the only two `middleware::from_fn` tab guards, for `/api/host/lawyers` and `/db_api/admin/all_unavailable_slots`. Must be registered **above** `bearer_auth_middleware`. (`require_tab_certifications` and its `/api/host/screenings` route were removed with the firm-wide screening queue.)
- **Invariant**: ceiling check always runs before the matrix — a tampered/stale `enabled = true` row can never grant outside `TAB_ELIGIBILITY`.
- Has a solid `#[cfg(test)]` module proving: ceiling denies regardless of cache state, super_admin allowed even with unloaded cache, client/lawyer denied for every tab.

**`webrtc/src-rust/src/components/api/tab_permissions.rs`**
Handlers backing the matrix.
- `get_tab_permissions` — `GET /api/host/tab_permissions`, full matrix with `eligible` computed server-side (never stored).
- `update_tab_permissions` — `PUT /api/host/tab_permissions`. Validates role/tab_key against the fixed universe, rejects disabling any `super_admin` row, rejects enabling any pair outside the ceiling. Uses `INSERT ... ON CONFLICT DO UPDATE` (fixed from a prior plain `UPDATE` that silently no-op'd for unseeded rows, e.g. `badge` on a DB missing migration 019). Synchronously reloads `TabAccessCache` on the serving process; other processes converge within `TAB_ACCESS_REFRESH_SECS`. Writes an `account_admin.tab_permissions_updated` audit event.
- `get_my_tab_permissions` — `GET /api/tab_permissions/me`, bearer-authed any role; non-matrix roles (`client`, `lawyer`) get `{tab_keys: []}`; `super_admin` short-circuits to the full eligible set rather than querying the DB.

**`webrtc/src-rust/src/components/api/audit_logs.rs`**
`GET /api/audit_logs` — paginated/filterable read path, gated by `require_tab_access(&req, TAB_LOGS)` (not a hardcoded role check). `limit` clamps to `[1, 200]` (default 50), `offset` clamps to `>= 0`.

### Tab-permissions authorization (frontend)

**`webrtc/src/components/States/TabPermissionStates.tsx`**
Zustand store (`useTabPermissionState`), the single source of truth shared by `SuperAdminMain` (sidebar/pane gating) and `TabGuard` (non-shell route gating).
- `load(opts?: {force?: boolean})` — single-flight (module-scope `inflight` promise) so both consumers mounting simultaneously fire one GET, not two. Filters server-returned `tab_keys` through the frontend's own `TAB_ELIGIBILITY` copy as a client-side belt-and-suspenders.
- `invalidate()` / `reset()` — subscribed to `useTokenState` changes: an `authContext` change invalidates (refetch on next mount); `accessToken` going to `null` resets to empty.
- **Gotcha**: deliberately does NOT get imported by `AuthStates.tsx` — this avoids pulling in `apiClient.ts` → `config/api.ts` (which uses `import.meta.env`) into every Jest test file via the always-imported `setupTests.ts`.

**`webrtc/src/components/States/TabPermissionTypes.tsx`**
`TabPermissionStatus = "idle" | "loading" | "ready" | "error"` and the `TabPermissionState` shape. The 4-value enum is deliberate — collapsing "still loading"/"fetch failed"/"zero grants" into one bare `string[] | null` is exactly the bug that once made a denied tab look like a forced logout.

**`webrtc/src/components/Routes/TabGuard.tsx`**
Gates non-shell routes (`/host/lawyers/:npub`, `/superadmin/screenings/:id`) using the same matrix that drives the dashboard shell. Renders an in-place "Tab not available" panel rather than redirecting to login — deliberately separate from `ProtectedRoute` (auth failure vs. authorization denial are different failure modes with different remedies). Must be nested **inside** `ProtectedRoute`, never outside, so it never mounts/fetches before a valid bearer token exists.

**`webrtc/src/components/SuperAdmin/TabPermissions/TabPermissionsEditor.tsx`**
Host-only matrix editor.
- `CONFIGURABLE_ROLES = ["paralegal"]` — `super_admin` renders as a fixed "Always" label, not a checkbox column (it's eligible for everything and disabling is server-rejected).
- Ineligible cells render a disabled, locked checkbox with a tooltip explaining it's fixed in code.
- On save, only submits the toggleable (tab × paralegal) cells, then calls `reloadTabPermissions({force: true})` so the caller's own sidebar updates immediately too.

### Account badges (backend)

**`webrtc/src-rust/src/components/services/badge_issuance.rs`**
Role-agnostic issuance, generalizing an original lawyer-only helper.
- `pub const VALID_BADGE_TYPES: &[&str] = &["lawyer", "paralegal", "super_admin"]` (closed set mirroring the DB CHECK; `end_user` badges were removed 2026-07-24).
- `attempt_account_badge_if_absent(pool, npub, badge_type)` — lazy issuance only if no active badge exists yet; safe on a hot path like login (does not revoke+reissue every call).
- `attempt_account_badge(pool, npub, badge_type)` — generate/re-issue. Best-effort and non-fatal: all errors logged and swallowed, never propagated. Resolves display name from affidavit submission (lawyer) → `admin_persona_profiles` (paralegal) → falls back to npub.
- `revoke_and_reissue(...)` — private, transactional: revokes the current active row (`revoked_at = NOW()`) then inserts a fresh one with `badge_version` incremented, so history is retained while a partial unique index (`uq_account_badges_active`) guarantees only one live badge per npub.
- Writes a `badge.issued`/`badge.reissued` audit event (ids/role/version only, never the image body).

**`webrtc/src-rust/src/components/services/badge_generator.rs`**
`generate_badge_image(full_name, npub, issued_at, badge_type) -> Vec<u8>` — renders an 800×500 JPEG (85% quality) using bundled Liberation Sans fonts. `label_and_accent(badge_type)` maps badge type to header text + accent color (`lawyer`→gold "VERIFIED LAWYER", `paralegal`→steel, `super_admin`→amber; unknown types fall back gracefully rather than panicking). Has unit tests asserting a valid JPEG SOI marker for all three types.

**`webrtc/src-rust/src/components/services/nostr_badge.rs`**
Publishes the **Nostr** badge layer — lawyers only, never other roles.
- `publish_lawyer_badge(pool, lawyer_npub)` / `revoke_lawyer_badge(pool, lawyer_npub)` (the latter `#[allow(dead_code)]`, not yet wired to any caller — no revocation entrypoint exists yet, but the addressable-event design already supports it).
- `BADGE_KIND: u16 = 30777` — **not** the original 10777; this is a documented, deliberate fix (2026-07-27). 10000-19999 is plain-replaceable (one event per pubkey+kind — a second lawyer approval would have evicted the first's badge); 30000-39999 is parameterized-replaceable keyed on `(pubkey, kind, d)`, so each `["d", <lawyer hex>]` gets its own slot.
- Signed with `HOST_OPERATOR_NSEC` (Host-authored attestation, not the maintainer `AUTODRAFTER_SECRET`), published to `HOST_BADGE_RELAYS` (comma-separated). Both env vars missing/unset → best-effort skip, logged as a warning, never fails the caller.
- Writes the resulting Nostr event id back onto the active `account_badges` row (`nostr_event_id`).
- **Gotcha**: relay URL must exactly match the frontend's reading relay list (documented repo-wide caveat) or the badge won't be visible after refresh.

**`webrtc/src-rust/src/components/api/badge.rs`**
- `get_account_badge` — `GET /api/account/badge`, self-scoped strictly to `claims.sub`, no IDOR surface since there's no npub parameter. Returns 404 (not an error) when no active badge exists yet.
- `get_lawyer_badge` — `GET /api/lawyers/badge`, thin alias kept for the shipped lawyer UI during the `account_badges` transition, gated by `require_approved_lawyer_role`.

### Account badges (frontend)

**`webrtc/src/components/Badge/badgeCopy.ts`**
- `BADGE_LABELS: Record<string,string>` — `lawyer`/`paralegal`/`super_admin` only (no `end_user` entry, deliberately).
- `pendingBadgeMessage()` — role-aware copy for the 404/"pending" state: tells a lawyer to wait for approval, but tells staff roles to contact an administrator (staff badges are issued automatically, so a missing one means issuance failed silently, not "still waiting").

**`webrtc/src/components/Badge/AccountBadgePage.tsx`** and **`webrtc/src/components/ProfileSettings/components/ProfileBadge.tsx`**
Two near-duplicate presentations (full page vs. embedded profile panel) of the same `GET /api/account/badge` fetch/render/download-to-device flow. Both explicitly treat HTTP 404 as an expected "pending" state (never alerted as an error), and both use `document.createElement("a")` + programmatic `.click()` to trigger a save of the base64 `data:image/jpeg` badge image to the user's device.

### GitHub issue outbox / ticketing

**`webrtc/src-rust/src/components/structs/support_ticket.rs`**
- `VALID_SEVERITIES` (Debian reportbug-style: critical/grave/serious/normal/minor/wishlist), `URGENT_SEVERITIES`, `VALID_TARGET_REPOS = ["maintainer", "host"]`.
- `guess_target_repo(title, body) -> &'static str` — pure keyword-based routing default: `SECURITY_KEYWORDS` win over `OPERATIONAL_KEYWORDS`; default is `"maintainer"`. Only supplies the *default* — an explicit client choice always wins.
- `LogCaptureMode` enum (`LatestError` / `Last20`), `ClientLogEntry` (fully untrusted browser-side log line), `CreateTicketRequest` / `TicketItem` DTOs — `reporter_role` and `is_urgent` are never client-supplied.

**`webrtc/src-rust/src/components/api/support_tickets.rs`**
`create_ticket` — `POST /api/tickets`, any authenticated role, deliberately **not** tab-matrix-gated (client/lawyer aren't in that matrix). Validates severity, screenshot (base64 data URL, ≤3MB), log_text (≤10,000 bytes), diagnostic_context (≤16KB JSONB), target_repo. Sanitizes client-sent logs (≤20 entries, ≤32KB, per-entry char-boundary-safe truncation at 1,000 chars). Returns immediately after INSERT (`github_delivery_status = 'pending'`) — never blocks on GitHub.

**`webrtc/src-rust/src/components/services/github_issue.rs`**
Pure request-building/API-call module; the outbox worker owns polling/retry/writeback.
- `github_config_from_env()` — reads `HOST_GITHUB_TOKEN`/`HOST_GITHUB_REPO_URL`, falls back to deprecated `MAINTAINER_GITHUB_TOKEN` with a warning. Returns `None` (self-disable signal) if unconfigured.
- `github_config_from_row(repo_url, token)` — same validation for the dashboard-configured Host repo.
- `parse_repo_slug(raw)` — accepts bare `owner/repo`, full URL, trailing slash, `.git` suffix; rejects extra path segments.
- `build_issue_body(ctx)` — assembles the issue body under a hard `ISSUE_BODY_BUDGET = 60_000` chars, with per-section budgets and graceful "omitted" notes. `fenced_block` picks a fence longer than the longest embedded backtick run (prevents markdown-injection breakout) and strips control characters.
- `include_logs_enabled()` — reads `ESCALATION_INCLUDE_LOGS` (default true) as a kill switch.
- `labels_for(severity, reporter_role, has_server_logs, target_repo)` — pure, unit-tested.
- `create_issue(cfg, ctx)` — classifies GitHub error responses: 401/403/404/422 → `IssueError::Permanent` (never retried), everything else → `IssueError::Retryable`.

**`webrtc/src-rust/src/components/services/github_issue_outbox.rs`**
Background worker, superseding the old `ticket_sla_worker`.
- `start_github_issue_outbox_worker(pool, host_cache)` — spawns `worker_loop`. Reads `GITHUB_OUTBOX_POLL_MS` / `GITHUB_OUTBOX_BATCH` / `GITHUB_OUTBOX_MAX_ATTEMPTS` env overrides. **Does not fully self-disable** even with no maintainer env config — it still needs to run for `host`-targeted tickets; each row resolves its own config at delivery time.
- `reset_stranded_in_flight` — on startup, resets any row stuck at `github_delivery_status = 'in_flight'` back to `'pending'`.
- `sweep` — claims up to `batch` due rows via `UPDATE ... FOR UPDATE SKIP LOCKED` (safe across multiple backend replicas), sets `in_flight`, increments `github_delivery_attempts`.
- `deliver_one` — resolves config by `target_repo`. If unconfigured, reverts to `'pending'` **without** touching attempts/backoff. On success, `mark_delivered`; on failure, `mark_abandoned` if permanent or exhausted, else `mark_failed` with `backoff_secs(attempts)`.
- `backoff_secs` — exponential, base `2^attempts`, capped at `MAX_BACKOFF_SECS = 3600`, with up to 20% jitter.
- Writes `ticket.github_issue_created` / `ticket.github_delivery_abandoned` audit events.

### Tech-Admin-role removal (issue #272 / AD-100)

**`webrtc/src-rust/src/components/api/account_admin.rs`**
Roster/deactivate/reactivate/hard-delete for the only remaining invite-created persona, Paralegal.
- `list_accounts` — `GET /api/host/accounts`, joins `admin_persona_profiles` via `LEFT JOIN LATERAL`.
- `deactivate_account_admin` / `reactivate_account_admin` / `delete_account_admin` — guarded by `resolve_removal_target` → `account_lifecycle::check_removal_guards` (blocks self-removal). Mounted under the same `require_super_admin_role` scope as invites.

**`webrtc/src-rust/src/components/services/account_lifecycle.rs`**
- `check_removal_guards(target_user_id, actor_user_id)` — blocks removing your own account.
- `ensure_account_active(pool, user_id)` — called at login/refresh; rejects deactivated/deleted accounts. An already-issued access token still survives until its 5-minute TTL after deactivation.
- `deactivate_account` — reversible; transactionally sets `deactivated_at` and deletes the stored refresh token.
- `reactivate_account` — clears `deactivated_at`; user must log in again.
- `hard_delete_account` — refuses (`ApiError::account_has_history`, 409 `ACCOUNT_HAS_HISTORY`) if the account appears in `HISTORY_PROBES`. `audit_logs` is **deliberately excluded** from the probe list (its FK is `SET NULL` but `actor_npub`/`actor_role` are denormalized, so the record stays attributable even after deletion).
- **Notable test**: `history_probes_matches_migration_set_null_fks` reads [`022_account_deletion_integrity.sql`](../../../db/migrations/archive/022_account_deletion_integrity.sql) at test time and asserts `HISTORY_PROBES` plus `DELIBERATE_EXCLUSIONS` exactly equals every `SET NULL` FK in that migration.

**[`db/migrations/archive/045_remove_tech_admin_role.sql`](../../../db/migrations/archive/045_remove_tech_admin_role.sql)**
The single largest structural migration for this branch. Sections: (A) converts `tech_admin` users to `paralegal`, drops `is_tech_admin`/`is_head_tech_admin`; (B/C/D/F) rewrite `tech_admin` → `paralegal` in `user_invites`, `admin_persona_profiles`, `account_badges` (revokes relabelled badges for reissue), `support_tickets`; (E) deletes `persona_tab_permissions` rows for `tech_admin` and the removed tab keys (`tickets`, `techadmin_calendar`); (G) adds the GitHub outbox columns; (H) backfills `github_issue_url`/`'delivered'` from `escalation_reference_url`, marks other pre-existing tickets `'skipped'`, drops the ticket-board lifecycle columns; (I) drops `ticket_escalation_history` and `tech_admin_submissions` tables.
- **Gotcha (documented in the file's header)**: deliberately **not** wrapped in one transaction — CI replays it on top of a `dump.sql` that already reflects its end state, so section H's backfill legitimately hits an already-dropped column on that replay; one `BEGIN/COMMIT` was verified to roll back section A's column drop too.

### Audit logging

**`webrtc/src-rust/src/components/services/audit_log.rs`**
`log_event(pool, params: LogEventParams)` — the sole write path, always fire-and-forget: swallows its own DB errors, so a broken audit write can never fail the caller's real request. **Redaction is by convention only** — never put nsec/JWTs/refresh tokens/invite tokens/document bodies into `details`.

**Gotcha carried over from [CLAUDE.md](../../../CLAUDE.md) and confirmed in code**: `category` is a free-text `&str` in Rust but a DB `CHECK` constraint in Postgres — a category missing from the CHECK silently drops the event (already happened once with `badge`, fixed by a later migration). Any new category needs both a migration and the [`webrtc/db/dump.sql`](../../../webrtc/db/dump.sql) mirror.

### Migrations (this section's set, in order)

- **[`013_persona_tab_permissions.sql`](../../../db/migrations/archive/013_persona_tab_permissions.sql)** — creates the matrix, seeds `super_admin`/`tech_admin`/`paralegal` × the original 8 tab keys. UI-visibility only at this point.
- **[`018_account_badges.sql`](../../../db/migrations/archive/018_account_badges.sql)** — creates `account_badges`, FK to `users(npub)` `ON DELETE CASCADE`, partial unique index for one active badge per npub, one-time copy from legacy `lawyer_badges`.
- **[`021_tab_permissions_authoritative.sql`](../../../db/migrations/archive/021_tab_permissions_authoritative.sql)** — promotes the matrix to a real authorization source: force-closes every pair outside the ceiling, force-opens every `super_admin` row, adds the anti-lockout CHECK.
- **[`045_remove_tech_admin_role.sql`](../../../db/migrations/archive/045_remove_tech_admin_role.sql)** — see above.
- **[`047_ticket_target_repo.sql`](../../../db/migrations/archive/047_ticket_target_repo.sql)** — adds `support_tickets.target_repo`, creates `host_github_config` (encrypted `api_token_enc`), seeds its singleton row.
- **[`050_ticket_attached_logs.sql`](../../../db/migrations/archive/050_ticket_attached_logs.sql)** — adds `support_tickets.attached_logs JSONB` with a structural CHECK, keeps the older `log_text` column for legacy tickets.

All migrations here must be mirrored verbatim into [`webrtc/db/dump.sql`](../../../webrtc/db/dump.sql) — CI only loads `dump.sql`.

Background reading: [`webrtc/docs/badges/lawyer-badge-architecture.md`](../../../webrtc/docs/badges/lawyer-badge-architecture.md), [`webrtc/docs/Change-Code-docs.md`](../../../webrtc/docs/Change-Code-docs.md).

---

## 2. Unified login, liveness, affidavit screening & signup rework

### Unified login & auth shell

**[`webrtc/src/components/Auth/UnifiedLogin.tsx`](../../../webrtc/src/components/Auth/UnifiedLogin.tsx)**
The one login page for every role (client, lawyer, paralegal, super_admin), replacing five separate per-role login pages. Posts an nsec- or NIP-07-signed challenge to `POST /api/login/verify_unified`.
- `UnifiedLogin()` — the component. `runLogin(makeSigner)` is the single funnel both the nsec form and the "Use a Nostr browser extension" button call through.
- On `USER_NOT_FOUND` it shows an inline "Create an account" button that stashes the just-tried signer into `usePendingKeyState` so `/signup` registers *that* key instead of minting a new one.
- Staff roles with `pending_approval`/non-`ok` status render an in-page terminal panel; lawyers instead navigate to `/profile`.

**[`webrtc/src/components/Auth/loginPolicy.ts`](../../../webrtc/src/components/Auth/loginPolicy.ts)**
Pure table defining per-role post-login behavior, replacing five copies of an `if (status === ...)` ladder.
- `UnifiedLoginResponse` — `{ status, role, message, npub, token, approval_status, rejection_feedback }`.
- `ROLE_HOME: Record<LoginRole,string>` — `super_admin`/`paralegal` → `/host`, `lawyer` → `/admin/dashboard`, `client` → `/home`.
- `sanitizeRedirect(raw)` — only same-origin relative paths pass; rejects `//evil.com` and `/\evil.com` (open-redirect guards).
- `LOGIN_POLICIES` — per-role `resolve()`. Lawyer's `pending_approval`/`rejected` navigate to `/profile` (renders `AffidavitStatus` for resubmission), not a dead-end panel.

**[`webrtc/src/components/Auth/applyLoginSideEffects.ts`](../../../webrtc/src/components/Auth/applyLoginSideEffects.ts)**
`applyLoginSideEffects(resp, signer): LoginRole` — the single place a successful login writes state (access token, npub, auth context, namespaced accountInfo, affidavit npub seed for lawyers). Also invalidates the cached tab-permission matrix for `super_admin`/`paralegal`.

**[`webrtc/src/components/Auth/AuthPageShell.tsx`](../../../webrtc/src/components/Auth/AuthPageShell.tsx)**
Shared header + warm-gradient/decorative-hairline body + centered card wrapper used by every unauthenticated auth screen. `GOLD` is hardcoded rather than read via `useTheme()` since auth pages always render under the root light theme and several auth tests render this shell bare.

**[`webrtc/src/components/Auth/AcceptInvitePage.tsx`](../../../webrtc/src/components/Auth/AcceptInvitePage.tsx)**
Public `/accept-invite?token=...` page for paralegal invite redemption. Generates a Nostr keypair client-side, calls `POST /api/invites/redeem`, writes token/npub/nsec into both the token store and namespaced localStorage.

**[`webrtc/src/components/Utils/nostrLogin.ts`](../../../webrtc/src/components/Utils/nostrLogin.ts)**
The single decode → derive → sign → POST implementation for Nostr challenge-response login, replacing eight copy-pasted versions that had quietly diverged.
- `LOGIN_EVENT_KIND = 42069` — now a single module constant.
- `signerFromNsec(nsec): LoginSigner` / `signerFromExtension(): Promise<LoginSigner>`.
- `performNostrLogin<T>({signer, endpoint, http?})` — fetches challenge, signs, POSTs `{npub, signature, event}` with `withCredentials: true`.
- Gotcha: `LoginSigner.sign()` returns the event that was *actually* signed — callers must post that returned event, not their original unsigned copy.

**[`webrtc/src/components/Utils/silentReauth.ts`](../../../webrtc/src/components/Utils/silentReauth.ts)**
Background re-authentication for Host personas (`super_admin`, `paralegal`) using localStorage nsec, since these roles can't use cookie-based `/api/login/refresh`.
- `silentLogin(role: SilentRole)` — guarded per-role via `inProgress: Set<SilentRole>` against React StrictMode's double-invoke.
- Gotcha: deliberately uses the **legacy per-role** endpoints, not `/verify_unified` — a background refresh must never silently change the session's resolved role.

**[`webrtc/src/components/Client/Auth/CGenerateKey.tsx`](../../../webrtc/src/components/Client/Auth/CGenerateKey.tsx)** / **[`CSignup.tsx`](../../../webrtc/src/components/Client/Auth/CSignup.tsx)**
Client signup wizard. Both honor `usePendingKeyState`. `CSignup.tsx`'s role chooser is now the universal signup entry point mirroring `UnifiedLogin`'s unification.

### Signup flow rework (lawyer side)

**[`webrtc/src/components/Admin/Auth/signup/signup.tsx`](../../../webrtc/src/components/Admin/Auth/signup/signup.tsx)**
Now a thin wrapper: `Signup = () => <AccountCreation />`. The wizard was reduced to a single self-contained screen; affidavit/ID/face-verification steps are deferred to the lawyer's post-login profile.

**[`webrtc/src/components/Admin/Auth/signup/accountCreation.tsx`](../../../webrtc/src/components/Admin/Auth/signup/accountCreation.tsx)**
The entire lawyer signup flow now: intro → details → key generation/display. Gotcha: the verified-lawyer Nostr badge (old kind 10777) is **not** published here anymore — badge issuance moved server-side into `approve_lawyer()`.

**[`webrtc/src/components/Admin/Auth/signup/idVerification.tsx`](../../../webrtc/src/components/Admin/Auth/signup/idVerification.tsx)**
Establishes the face-match reference photo: IBP QR-code scan (Philippines-only) or direct ID-card upload. `verified_registry_url` is written only on real IBP success.

**[`webrtc/src/components/Admin/Auth/signup/QrCameraCapture.tsx`](../../../webrtc/src/components/Admin/Auth/signup/QrCameraCapture.tsx)**
Hand-rolled `getUserMedia` component (not `react-camera-pro`) because it needs a programmatic success/failure signal to decide whether to fall back to file-upload.

**[`webrtc/src/components/Admin/Auth/signup/affidavitGeneration.tsx`](../../../webrtc/src/components/Admin/Auth/signup/affidavitGeneration.tsx)**
Generates the affidavit PDF client-side (or accepts an already-notarized scan), then runs the liveness challenge. Key sequencing point: **the submission row is NOT created here** — only the liveness photo is cached and persisted via `POST /api/signup`.

**[`webrtc/src/components/Admin/Auth/signup/faceVerification.tsx`](../../../webrtc/src/components/Admin/Auth/signup/faceVerification.tsx)**
Compares the liveness photo against the reference photo. `submitAffidavit(distance)` is the actual `createAffidavitSubmission` call — the **first point anything is persisted**. Gotcha (behavior change): a failed face match writes **no row at all** and consumes no resubmission attempt — previously the submission was created earlier, so failed liveness attempts alone could burn all `MAX_AFFIDAVIT_ATTEMPTS`.

**[`webrtc/src/components/Admin/Auth/signup/affidavitScreening.tsx`](../../../webrtc/src/components/Admin/Auth/signup/affidavitScreening.tsx)**
Polls `GET /affidavit_screening/submissions/{id}` every 3s; renders the 9-field compliance checklist. On `affidavit_compliant`, extracts a headshot from the ID card client-side via face-api.js.

**[`webrtc/src/components/ProfileSettings/components/AffidavitStatus.tsx`](../../../webrtc/src/components/ProfileSettings/components/AffidavitStatus.tsx)**
The lawyer's persistent "Verification" tab — reuses the signup wizard's steps, driven by `useAffidavitState().flow` (Zustand, not local state, so switching dashboard tabs doesn't strand a lawyer mid-wizard). `MAX_AFFIDAVIT_ATTEMPTS = 3` duplicated here for messaging only (server is authoritative).

### Colour-flash liveness check

**[`webrtc/src/components/Utils/livenessChallenge.ts`](../../../webrtc/src/components/Utils/livenessChallenge.ts)**
`useLivenessChallenge()` — orchestrates model loading, three randomly-chosen gesture challenges, then a two-part anti-spoof capture pipeline:
1. **Descriptor continuity** — a face descriptor captured once when gestures finish is compared against one captured right before the photo (`DESCRIPTOR_CONTINUITY_THRESHOLD = 0.5`).
2. **Colour-flash reflectance check** — a randomized full-screen flash sequence while sampling the face region's reflected colour.
- Up to `MAX_CONSECUTIVE_FAILURES = 2` retries re-run only the flash/capture step. Gotcha: the baseline descriptor is captured **exactly once** and reused across retries — recapturing it would let an attacker who swapped in a photo before the first failure make that photo the new "ground truth."

**[`webrtc/src/components/Utils/livenessFlash.ts`](../../../webrtc/src/components/Utils/livenessFlash.ts)**
Pure scoring/sequence-generation module.
- `generateFlashSequence()` — shuffles `FLASH_COLORS`, bookends every colour with an "off" step, randomizes durations.
- `sampleFaceRegion(video, box, canvas, color)` / `scoreFlashResponse(steps, samples)` — compares each channel's **share** of total light against the nearest "off" baseline; `MIN_SHARE_DELTA = 0.006`, `PASS_FRACTION = 0.75`.
- Gotcha explicitly called out: do not add `exposureMode`/`whiteBalanceMode: "manual"` constraints — can make webcams use an extreme value and the setting persists for the session.

**[`webrtc/src/components/Utils/LivenessFlashOverlay.tsx`](../../../webrtc/src/components/Utils/LivenessFlashOverlay.tsx)**
`LivenessFlashOverlay({flashColor})` — full-viewport overlay (`zIndex: 9999`) with a `sweepDown` clip-path animation. Deliberately covers the camera preview too, since the camera senses real room light. Respects `prefers-reduced-motion`.

**[`webrtc/src/components/Utils/LivenessUtils.ts`](../../../webrtc/src/components/Utils/LivenessUtils.ts)**
Landmark-geometry helpers (`isLookingLeft/Right/Up`, `isEyebrowsRaised`, `isSmiling`, `getEAR`) and `captureFaceDescriptor(video)` (tiny-net, distinct from `FaceMatch.ts`'s full-precision identity-matching nets).

### Affidavit screening (backend)

**[`webrtc/src-rust/src/components/structs/affidavit.rs`](../../../webrtc/src-rust/src/components/structs/affidavit.rs)**
`CreateAffidavitSubmissionRequest` now carries `verified_registry_url`/`selfie_key`/`face_match_distance` (migration 042), reflecting the frontend's create-after-face-verification flow.

**[`webrtc/src-rust/src/components/api/affidavit_screening.rs`](../../../webrtc/src-rust/src/components/api/affidavit_screening.rs)**
- `MAX_AFFIDAVIT_ATTEMPTS: i64 = 3`. `ADVISORY_LOCK_CLASS_AFFIDAVIT_CAP: i32 = 4_100` — this module's namespace in the shared, database-wide advisory-lock key space.
- `create_affidavit_submission` — auth optional for unlinked (anonymous) signups. **Linked path** runs in a transaction: acquires the advisory lock, counts attempts (rejecting at the cap with `ApiError::ConflictWithCode(_, "RESUBMIT_LIMIT_REACHED")`), requeues a `rejected` lawyer back to `pending`, and inserts — atomically. **Unlinked path** has no cap and no transaction — flagged `TODO(security)` for a per-IP rate limit, deliberately unsolved in the handler.
- `get_affidavit_submission` — linked submissions require the owner's bearer token; unlinked return only reduced `AffidavitStatusView`.
- `update_selfie_key` (`PATCH .../selfie`) — for unlinked submissions, writable only within `SELFIE_WINDOW_MINUTES = 15`, last-write-wins (deliberately, to avoid letting an attacker brick an in-flight signup by guessing a sequential id first).

**[`webrtc/src-rust/src/components/services/affidavit_inference.rs`](../../../webrtc/src-rust/src/components/services/affidavit_inference.rs)**
- `ComplianceFields` — 9 booleans with `all_passed()`/`score()`.
- `run_affidavit_screening<C: InferenceClient>(...)` — fetches the image, runs embossed-seal detection (non-fatal), calls `client.classify_affidavit_bytes`. Classifies the 9 boolean fields directly rather than free-text OCR extraction — the small quantized model emits EOS immediately on large text-extraction asks.
- `extract_compliance_fields` — defense-in-depth guards forcing **all 9 fields false** on template markers or incompleteness language, regardless of what the model claims.
- Derives `affidavit_compliant` / `affidavit_unreadable` / `affidavit_non_compliant` — `unreadable` specifically distinguishes image-quality failure from genuine non-compliance.

**[`webrtc/src-rust/src/components/services/affidavit_processor.rs`](../../../webrtc/src-rust/src/components/services/affidavit_processor.rs)**
- `reconcile_stuck_affidavit_submissions` — on boot, resets `running` rows back to `queued`, bounded by `MAX_REQUEUE_ATTEMPTS` (default 3) after which marked `failed`.
- `dequeue_and_process` — `FOR UPDATE SKIP LOCKED`, concurrency default 1.
- `process_one` — pre-populates `compliance_fields` with all-null at `running` time (frontend renders amber spinners per null field); `mark_failed` resets it to `NULL`.

**[`db/migrations/archive/042_affidavit_verification_signals.sql`](../../../db/migrations/archive/042_affidavit_verification_signals.sql)**
Idempotent `ADD COLUMN IF NOT EXISTS` for `face_match_distance` and `verified_registry_url`. Must also be mirrored in [`webrtc/db/dump.sql`](../../../webrtc/db/dump.sql).

Background reading: [`webrtc/docs/auth/unified-login.md`](../../../webrtc/docs/auth/unified-login.md), [`webrtc/docs/screening/affidavit_of_lawyer_flow.md`](../screening/affidavit_of_lawyer_flow.md), [`AFFIDAVIT_OF_LAWYER_SCREENING.md`](AFFIDAVIT_OF_LAWYER_SCREENING.md).

---

## 3. Calendar / booking subsystem

A reusable component ([`webrtc/src/components/Calendar/`](../../../webrtc/src/components/Calendar/), built on `@event-calendar/core` — note the naming: [`webrtc/docs/calendar/calendar-fullcalendar-refactor-plan.md`](../../../webrtc/docs/calendar/calendar-fullcalendar-refactor-plan.md) planned around FullCalendar v6, but the shipped code uses `@event-calendar/core` instead; treat that doc as historical "why," not "what") used by three role-specific surfaces, plus a new task-assignment feature.

### Reusable Calendar component

**[`webrtc/src/components/Calendar/AppCalendar.tsx`](../../../webrtc/src/components/Calendar/AppCalendar.tsx)**
Thin, role-agnostic wrapper. Default export `AppCalendar`; named export `DOT_COLOR`.
- `AppCalendarProps`: `mode: "book"|"manage"|"view"`, `events`, `holidays?`, `resources?`, `slotDuration` (default `"00:30:00"`), `onSelectSlot`, `onEventClick`, `onEventDrop`, `onEventResize`, `onVisibleRangeChange`, `getDayAvailability`.
- **Mount-once pattern**: the instance is created in a mount-only `useEffect`; later prop changes go through `calendar.setOption(...)` or a `callbacksRef`. Gotcha: `resources`/`events` are seeded twice (construction + a `setOption` effect) because the mount effect's async IIFE yields a tick, letting `setOption` effects race ahead of `calendarRef.current` being assigned.
- **`editable`/`eventStartEditable`/`eventDurationEditable` must move together** — the library defaults the latter two to `true` independent of `editable`, which previously made every event draggable in read-only mode.
- `escapeHtml()` closes a stored-XSS sink on user-entered titles interpolated into the library's raw-HTML content callbacks.
- Availability dots are rendered via `dayCellContent` HTML plus CSS custom properties set from `theme.palette` outside the mount-once effect, so a theme toggle repaints via CSS without rebuilding the calendar.

**[`webrtc/src/components/Calendar/EventDetailModal.tsx`](../../../webrtc/src/components/Calendar/EventDetailModal.tsx)**
Shared, role-agnostic detail view opened on event click. Props include `start`/`end: Date` (**must be real UTC Dates** — run through `toRealUtcDate()` first) and `extra?: React.ReactNode` (e.g. `TaskStatusControl`).

**[`webrtc/src/components/Calendar/calendarTypes.ts`](../../../webrtc/src/components/Calendar/calendarTypes.ts)**
Library-agnostic event/callback contract — so a future library swap only touches `AppCalendar.tsx`.

**[`webrtc/src/components/Calendar/holidays.ts`](../../../webrtc/src/components/Calendar/holidays.ts)**
`fetchHolidays(year, countryCode)` — hits Nager.Date, caches in `localStorage` (past-year holidays never change), falls back to any cached copy on failure. `holidaysToBackgroundEvents(holidays)` — gotcha: the mapped `end` is the *following* day (all-day spans are end-exclusive).

**[`webrtc/src/components/Calendar/timezone.ts`](../../../webrtc/src/components/Calendar/timezone.ts)**
**Key gotcha, load-bearing across the whole subsystem**: `toRealUtcDate(fakeLocalDate)` — `@event-calendar/core` returns "fake-local" Dates where local field values equal the intended UTC times; calling `getUTC*`/`toISOString()` directly re-applies the real browser offset and silently corrupts the time. Every consumer of a calendar-library callback Date must run it through this first.

**[`webrtc/src/components/Calendar/types.ts`](../../../webrtc/src/components/Calendar/types.ts)**
`unavailableSlotToEvent()`/`calendarEventToEvent()` map DTOs to `AppCalendarEvent`. Label precedence is `title → reason → type-default` — `title` only exists on rows created after migration 025.

**[`webrtc/src/components/Calendar/useHolidays.ts`](../../../webrtc/src/components/Calendar/useHolidays.ts)**
`useHolidays(countryCode)` — fetches the current year on mount, accumulates more years via `onVisibleRangeChange`, tracks fetched years in a `Set` ref.

### Admin/Host dashboard scheduling

**[`webrtc/src/components/Admin/Calendar/AdminCalendar.tsx`](../../../webrtc/src/components/Admin/Calendar/AdminCalendar.tsx)**
The `schedule` tab's top-level component, shared by Super Admin (Host) and Paralegal.
- `OwnCalendarPane` — personal events plus status-only updates for assigned tasks; this is the entire Paralegal view and the Host's "My Calendar" segment.
- `ParalegalsResourceView` (Host only) — resource-timeline of every paralegal, assign tasks via `TaskAssignModal`. Fetches roster and events **independently** (not `Promise.all`) so a schema-drift failure in one doesn't blank the other.
- `LawyersResourceView` (Host only) — byte-for-byte the old `LawyerScheduleOverview`, read-only.
- `HostCalendarView` — segmented control (`mine`/`paralegals`/`lawyers`) wrapping the three panes.

**[`webrtc/src/components/Admin/Calendar/BookingRequests.tsx`](../../../webrtc/src/components/Admin/Calendar/BookingRequests.tsx)** / **[`BookingDetailPage.tsx`](../../../webrtc/src/components/Admin/Calendar/BookingDetailPage.tsx)** / **[`BookingActionButtons.tsx`](../../../webrtc/src/components/Admin/Calendar/BookingActionButtons.tsx)** / **[`BookingRequestsPage.tsx`](../../../webrtc/src/components/Admin/Calendar/BookingRequestsPage.tsx)**
Lawyer-facing booking confirmation flow. `BookingRequests` polls `GET /db_api/lawyer_bookings` every 30s. Payment-proof screenshots are pulled into a `blob:` URL via `resolveDocumentUrl()` rather than navigated to directly, so a credential-bearing URL never touches browser history or a new tab.

**[`webrtc/src/components/Admin/Calendar/LawyerCalendar.tsx`](../../../webrtc/src/components/Admin/Calendar/LawyerCalendar.tsx)**
The lawyer's own admin-side calendar (distinct from the Host/Paralegal `AdminCalendar.tsx`). Merges API-sourced slots with Nostr-mirrored events, renders via purpose-built `LawyerMonthGrid`.
- **npub-cookie fix (already applied)**: npub is derived from `getNamespacedAccountInfo('lawyer').pubkey` (localStorage), not a cookie — see [`webrtc/docs/calendar/lawyer-calendar-npub-cookie-fix.md`](../../../webrtc/docs/calendar/lawyer-calendar-npub-cookie-fix.md) for why the old `waitForCookie('npub')` silently broke the whole calendar load.
- **Auto-publish reconciliation**: any `booked` slot not yet in a `localStorage` published-ids set fires `publishCalendarEvent()` (anonymized "Busy" Nostr mirror) fire-and-forget.
- `isEditableEvent(event)` — only API-sourced, `unavailable`-status rows are editable/draggable, never a client booking or Nostr mirror.
- All date math uses explicit `setUTCHours`/`Date.UTC(...)` — UTC end-to-end.

**[`webrtc/src/components/Admin/Calendar/LawyerMonthGrid.tsx`](../../../webrtc/src/components/Admin/Calendar/LawyerMonthGrid.tsx)**
Purpose-built (not an `AppCalendar` reskin): variable row count, unclamped navigation, native HTML5 drag-and-drop reschedule, 3-tone legend. Also exports `LawyerDayDetailRail` (capped `maxHeight: 360` scroll, deliberately not `position: sticky`).

**[`webrtc/src/components/Admin/Calendar/NostrCalendar.tsx`](../../../webrtc/src/components/Admin/Calendar/NostrCalendar.tsx)**
`fetchNostrCalendarEvents(config)` — queries NIP-52 kinds `31922`/`31923`. `publishCalendarEvent(slot, opts?)` — publishes an **anonymized** "Busy" block only (excludes client identity/reason, to avoid exposing the attorney-client relationship on public relays). `d` tag is `autodrafter-slot-${slot.id}` (replaceable). Never throws; degrades to a `showAlert` warning.

**[`webrtc/src/components/Admin/Calendar/TaskAssignModal.tsx`](../../../webrtc/src/components/Admin/Calendar/TaskAssignModal.tsx)** / **[`TaskStatusControl.tsx`](../../../webrtc/src/components/Admin/Calendar/TaskStatusControl.tsx)**
Host's task-assignment form and the assignee's status-update control (rendered in `EventDetailModal`'s `extra` slot).

**[`webrtc/src/components/Admin/Calendar/adminCalendarApi.ts`](../../../webrtc/src/components/Admin/Calendar/adminCalendarApi.ts)**
`fetchAdminCalendarEvents(scope)`, `createOwnEvent`, `assignTask`, `updateAdminCalendarEvent`, `deleteAdminCalendarEvent`, `updateTaskStatus`.

**[`webrtc/src/components/Admin/Calendar/dateTimeLocal.ts`](../../../webrtc/src/components/Admin/Calendar/dateTimeLocal.ts)**
`toDateTimeLocalValue`/`fromDateTimeLocalValue` — read/write UTC getters directly, no timezone conversion, matching `AppCalendar`'s `timeZone: "UTC"`.

**[`webrtc/src/components/Admin/Calendar/lawyerResources.ts`](../../../webrtc/src/components/Admin/Calendar/lawyerResources.ts)** / **[`paralegalResources.ts`](../../../webrtc/src/components/Admin/Calendar/paralegalResources.ts)**
`fetchLawyerResources()` / `fetchParalegalResources()` → `{id, title}[]`, title as a truncated npub.

### Client-side booking calendar

**[`webrtc/src/components/Client/BookingPage.tsx`](../../../webrtc/src/components/Client/BookingPage.tsx)**
Route `/book/:lawyerId`. Reuses `MiniCalendar` + `bookingAvailability.ts` for scheduling, then hands off entirely to `PaymentModal`. **Never calls `add_booked_slot` itself** — that's a record step with no server-side payment verification. Also carries a pre-booking chat drawer that upserts the `conversations` row so the pair shows up in the lawyer's sidebar before any slot is picked.

**[`webrtc/src/components/Client/Calendar/MiniCalendar.tsx`](../../../webrtc/src/components/Client/Calendar/MiniCalendar.tsx)**
Purpose-built for the client flow: clamped `MAX_MONTHS_AHEAD = 3`, fixed always-42-cell/6-row grid, filled-circle "today."

**[`webrtc/src/components/Client/Calendar/bookingAvailability.ts`](../../../webrtc/src/components/Client/Calendar/bookingAvailability.ts)**
Shared availability-math module. `generateDayTimeSlots(date)` — 6 **hardcoded** daily slots (8–9, 9:30–10:30, 11–12, 12:30–1:30, 2–3, 3:30–4:30), not backend-configurable. `getAvailabilityIndicator` — red if 0 available, yellow if ≤2, else green.

**[`webrtc/src/components/Client/Calendar/calendar.tsx`](../../../webrtc/src/components/Client/Calendar/calendar.tsx)**
The original, older client booking page (~1800 lines) — still coexists with `BookingPage.tsx`. Contains `settleQuietly()`, which resolves an in-flight payment when the user returns to the page without an interactive resume path.

**[`webrtc/src/components/Client/Calendar/notifyLawyer.ts`](../../../webrtc/src/components/Client/Calendar/notifyLawyer.ts)**
`notifyLawyer(lawyerNpub, body)` — under the Nostr transport, signs and publishes directly (client already holds nsec right after payment); **returns `false`** for a NIP-07 extension signer, since NIP-17 sends aren't supported for that signer type.

### Backend guard & migrations

**[`webrtc/src-rust/src/components/authentication/calendar_task_guard.rs`](../../../webrtc/src-rust/src/components/authentication/calendar_task_guard.rs)**
Plain **inline function guards** (not middleware) for row-level task ownership — `require_tab_schedule` only answers "can this role touch the schedule tab," not row ownership.
- `validate_assignee_is_paralegal(pool, assignee_user_id)` — confirms an active, approved paralegal.
- `authorize_calendar_event_edit(pool, claims, event_id)` — enforces: a paralegal may edit/delete only their own non-task rows; a Host may edit/delete only tasks *they* created. Every other combination is denied. Both "not yours" and "doesn't exist" collapse to `NotFound`, matching `update_unavailable_slot`'s pattern.
- Full unit-test module covering all six authorization branches via a pure `is_authorized()` helper.

**[`db/migrations/archive/008_calendar_events.sql`](../../../db/migrations/archive/008_calendar_events.sql)**
Creates `calendar_events`. **Destructive**: migrates rows from `lawyer_time_slots` (unavailable/cancelled) into the new table inside a transaction, then deletes them from the source.

**[`db/migrations/archive/048_calendar_events_task_assignment.sql`](../../../db/migrations/archive/048_calendar_events_task_assignment.sql)**
Adds `assignee_user_id`, `created_by_user_id` (backfilled `= owner_user_id`), `task_status`. `owner_user_id` keeps meaning "whose calendar this appears on"; `created_by_user_id` is what `calendar_task_guard.rs` reads for edit-rights.

**[`db/migrations/archive/049_calendar_events_task_status_check.sql`](../../../db/migrations/archive/049_calendar_events_task_status_check.sql)**
Widens `event_type` to add `'task'`; adds the state-machine invariant CHECK: a `task` row must have both `task_status` and `assignee_user_id` set; a non-task row must have neither.

Background reading: [`webrtc/docs/calendar/calendar-fullcalendar-refactor-plan.md`](../../../webrtc/docs/calendar/calendar-fullcalendar-refactor-plan.md), [`webrtc/docs/calendar/lawyer-calendar-npub-cookie-fix.md`](../../../webrtc/docs/calendar/lawyer-calendar-npub-cookie-fix.md), [`webrtc/docs/calendar/lawyer-schedule-tab-cleanup.md`](../../../webrtc/docs/calendar/lawyer-schedule-tab-cleanup.md), [`webrtc/docs/issue-drafts/calendar-fullcalendar-refactor.md`](../../../webrtc/docs/issue-drafts/calendar-fullcalendar-refactor.md), [`webrtc/docs/issue-drafts/client-booking-calendar-minicalendar.md`](../../../webrtc/docs/issue-drafts/client-booking-calendar-minicalendar.md).

---

## 4. MLS/Marmot chat and Blossom encrypted attachments

Two new, tightly-coupled subsystems: **MLS/Marmot end-to-end encrypted chat** (AD-65) and **Blossom-based encrypted chat attachments** built on top of it (AD-101). Architecture background: [`webrtc/docs/chat/mls-chat-architecture.md`](../../../webrtc/docs/chat/mls-chat-architecture.md) and [`webrtc/docs/chat-attachments/chat-attachments-epic.md`](../../../webrtc/docs/chat-attachments/chat-attachments-epic.md) — the epic doc records deliberate spec deviations and open design questions; read it before "fixing" anything that looks off. The pivot history that led here is recorded in [`webrtc/docs/chat/chat-architecture-decision.md`](../../../webrtc/docs/chat/chat-architecture-decision.md) → [`chat-marmot-decision.md`](../../../webrtc/docs/chat/chat-marmot-decision.md) → [`chat-marmot-feasibility-plan.md`](../../../webrtc/docs/chat/chat-marmot-feasibility-plan.md) → [`chat-marmot-poc-findings.md`](../../../webrtc/docs/chat/chat-marmot-poc-findings.md) → [`chat-marmot-research.md`](../../../webrtc/docs/chat/chat-marmot-research.md), superseding the NIP-04/NIP-17 approach in [`chat-nostr-epic.md`](../../../webrtc/docs/chat/chat-nostr-epic.md). The attachment security review is [`webrtc/docs/chat-attachments/ad-101-security-review.md`](../../../webrtc/docs/chat-attachments/ad-101-security-review.md), and the Blossom-vs-alternatives tradeoff is [`chat-attachments-blossom-server-choice.md`](../../../webrtc/docs/chat-attachments/chat-attachments-blossom-server-choice.md). The original attachments implementation plan lives at `webrtc/docs/plan-docs/ad-101-attachments-plan.md` — note `plan-docs/` is gitignored/confidential (per CLAUDE.md), so it's present on disk but not in git history; don't move it out of that folder.

**High-level shape**: two people each run a per-user MLS engine (Rust→WASM) holding every conversation's crypto state in memory, snapshotted to IndexedDB. Messages travel as encrypted Nostr events over public relays; the backend never sees message plaintext or ciphertext, only that a conversation exists. Attachments are encrypted client-side with the MLS group's own key material (mdk-core's MIP-04 spec), uploaded as opaque ciphertext to Blossom-protocol endpoints the Actix backend itself implements. A lifecycle sweeper withdraws unaccessed attachments after 7 days, erases after 6 months.

### MLS WASM crate ([`webrtc/mls-wasm`](../../../webrtc/mls-wasm))

Standalone crate (not in the `src-rust` workspace), built with `wasm-pack` into `webrtc/src/mls-wasm-pkg`. Built on `mdk-core` (MIT) + OpenMLS, avoiding AGPL `whitenoise-rs`.

**[`src/lib.rs`](../../../webrtc/mls-wasm/src/lib.rs)** — the wasm-bindgen surface, one `MlsEngine` per logged-in user.
- `create(secret_key)` / `create_with_snapshot(secret_key, snapshot_hex)`, `export_snapshot()`.
- `create_key_package(relays)` — signs a kind-30443 key-package event.
- `create_group(peer_key_package_event_json, relays)` — 1:1 group, both parties admins. Returns `{mlsGroupId, welcomeRumors}`.
- `join_group(welcome_rumor_json, wrapper_event_id_hex)` — **Load-bearing gotcha**: `wrapper_event_id_hex` is mdk-core's de-dup key. Passing the same id twice (or always `""`) makes every later call silently return the *first* welcome's stored result — a real bug class now that engines persist across reloads. Must be the real kind-1059 gift-wrap event id.
- `create_message(mls_group_id, text, tags_json)`, `process_message`, `get_messages` — `tags` included specifically so `imeta` attachment tags survive history replay.
- `encrypt_attachment(...)` (AD-101 M1) — derives the file key from the group's **current-epoch** exporter secret; blurhash forced `false` (leaks plaintext appearance).
- `decrypt_attachment(mls_group_id, imeta_tag_json, ciphertext)` — resolves the historical epoch via the stored message's `x` field hint.
- Unit tests cover: full round trip, welcome re-delivery idempotency, message-history id stability, shared engine joining two peers, attachment round trip across an epoch advance.

**[`src/storage/mod.rs`](../../../webrtc/mls-wasm/src/storage/mod.rs)** — `MdkMemoryStorage`, vendored from `mdk-memory-storage` 0.8.0 with one change: `Arc`-wrapped fields so a second handle can exist for snapshot export.
- Three fields are deliberately plain `HashMap`s, never LRU: `processed_welcomes_cache`, `processed_messages_cache`, `group_exporter_secrets_cache` — LRU eviction here would enable a replay attack or permanently destroy access to historical messages (regression tests reference `marmot-security#12`).
- `ValidationLimits` caps relays/messages/admins/name lengths — memory-exhaustion hardening.

**[`src/storage/mls_storage/mod.rs`](../../../webrtc/mls-wasm/src/storage/mls_storage/mod.rs)** — pure OpenMLS `StorageProvider<1>` primitives, macro-heavy, boring plumbing unless adding a new MLS storage field.

**[`src/storage/groups.rs`](../../../webrtc/mls-wasm/src/storage/groups.rs)** / **[`messages.rs`](../../../webrtc/mls-wasm/src/storage/messages.rs)** / **[`welcomes.rs`](../../../webrtc/mls-wasm/src/storage/welcomes.rs)** — group CRUD/exporter-secrets; message size caps (1 MiB content, 100 KiB tags, 100 KiB event) with per-group eviction at 10,000 messages; welcome pending/processed tracking with the same anti-eviction regression test.

**[`src/storage/persist.rs`](../../../webrtc/mls-wasm/src/storage/persist.rs)** — serde glue turning `MemoryStorageSnapshot` into JSON bytes. `SerializableGroupDataType` mirrors an external non-serde enum with an **exhaustive match** — if upstream adds a variant, this fails to compile rather than silently dropping data. Has an integration test simulating full reload: export Alice's storage, rebuild a fresh `MDK` from only the bytes, confirm it can decrypt a *new* message from Bob (never reloaded).

**[`src/storage/snapshot.rs`](../../../webrtc/mls-wasm/src/storage/snapshot.rs)** — `MemoryStorageSnapshot` (whole-storage) and `GroupScopedSnapshot` (MIP-03 rollback) data structs.

### MLS frontend engine, transport, and sockets ([`webrtc/src/components/Utils/`](../../../webrtc/src/components/Utils/))

**[`mlsEngine.ts`](../../../webrtc/src/components/Utils/mlsEngine.ts)** — async facade over the wasm module. `createEngine(secretKey, snapshotHex?)` lazily instantiates once; a failed init isn't cached, so retry works.

**[`mlsEngineShared.ts`](../../../webrtc/src/components/Utils/mlsEngineShared.ts)** — one shared `MlsSession` per logged-in user, module-level singleton.
- `getSharedMlsSession(nsec)` — restores from cached IndexedDB snapshot if present.
- `withPersistence()` re-exports+caches the snapshot after every mutating call.
- `ensureOwnKeyPackagePublished(nsec, relays)` — publishes at most once per engine lifetime, force-refreshed every `KEY_PACKAGE_REFRESH_MS` (90s) — must stay under `mlsChatSocket.ts`'s 180s peer-side staleness rejection, or an idle tab's key package goes stale and every handshake against it deadlocks.
- `resetSharedMlsEngine()` — logout hook.

**[`mlsTransport.ts`](../../../webrtc/src/components/Utils/mlsTransport.ts)** — all Nostr relay I/O for MLS. Kind map: key package=30443, welcome=444 (gift-wrapped as 1059), group message=445.
- `resolveMlsRelays(pubkeyHexes)` — unions discovered DM relays with `DEFAULT_RELAYS`, ranks by latency, caps at 4.
- `STALE_WELCOME_MAX_AGE_S = 24h` — checked on the **unwrapped rumor's** `created_at` (never the gift-wrap's, which NIP-59 randomizes up to ~2 days), since mdk-core caches a failed join permanently.
- `openInbox()` — subscribes to `#p:[own]` gift-wraps and each known group's `#h:[groupId]` feed.

**[`mlsChatSocket.ts`](../../../webrtc/src/components/Utils/mlsChatSocket.ts)** (`MlsChatSocket`) — implements the same handler contract as `ChatSocket`/`NostrDmSocket`. Runs a group handshake before `onOpen`: deterministic initiator (lexicographically smaller pubkey) creates+welcomes; the other side self-promotes after `SELF_PROMOTION_DELAY_MS` (9s) if no welcome arrives. No permanent give-up on any phase; `HANDSHAKE_TIMEOUT_MS` (60s) only soft-errors.
- `resumeExisting` (default `true`) — `false` for room-chat lines (`roomMlsManager.ts`), so every join starts fresh.
- `STALE_KEY_PACKAGE_MAX_AGE_S = 180`.
- `loadHistory()` replays `getMessages(groupId)` on every `markReady` — fixes the "history disappears on reload" bug ([`persistence-explained.txt`](../../../webrtc/docs/chat/persistence-explained.txt)).

**[`mlsInboxShared.ts`](../../../webrtc/src/components/Utils/mlsInboxShared.ts)** — one real relay inbox per logged-in user, shared across every open conversation/room-line, ref-counted teardown.

**[`mlsStateCache.ts`](../../../webrtc/src/components/Utils/mlsStateCache.ts)** — IndexedDB persistence, one DB per npub, single overwritten row. Every op feature-detects `indexedDB` and swallows errors — failure degrades to "engine starts empty," never a broken chat.

**[`nostrDmSocket.ts`](../../../webrtc/src/components/Utils/nostrDmSocket.ts)** (`NostrDmSocket`) — the **older/legacy** NIP-17 DM transport, kept as a compatibility option (`CHAT_TRANSPORT` config), not removed.

**[`roomMlsManager.ts`](../../../webrtc/src/components/Utils/roomMlsManager.ts)** (`RoomMlsManager`) — pairwise MLS fan-out for the in-room video-call chat sidebar, reusing `MlsChatSocket` with `resumeExisting: false` per peer. `archivedMessages` preserves a departed peer's messages locally when their line closes (only helps whoever's device kept running — typically the host).

**[`chatSocket.ts`](../../../webrtc/src/components/Utils/chatSocket.ts)** — shared `ChatMessage`/`ChatAttachment`/`ChatSocketHandlers` types across all three transports. `parseImetaTag(tag)` returns `null` (not throwing) on a malformed tag. Also contains the original WebSocket `ChatSocket` class — the **separate, backend-persisted, AES-256-GCM-at-rest** in-room session chat, not the MLS chat.

### Blossom attachment backend ([`webrtc/src-rust`](../../../webrtc/src-rust))

**[`webrtc/src-rust/src/components/api/blossom.rs`](../../../webrtc/src-rust/src/components/api/blossom.rs)** — the Actix backend *is* the Blossom server (deliberate). Implements BUD-01/02/06 + a BUD-04 pull-mirror; explicitly not BUD-05/09/12.
- `preflight_upload` (`HEAD /media/upload`) — BUD-06, rejects by `X-Content-Length`.
- `upload_blob` (`PUT /media/upload`) — streams+hashes without full buffering; caps at `MAX_UPLOAD_BYTES` (50MB + 4KB AEAD margin).
- `get_blob` (`GET`/`HEAD /media/{sha256_ext}`) — **authenticated and conversation-scoped**, a deliberate BUD-01 deviation (spec mandates open reads) — documented as intentional, not to be "fixed" back. Refuses withdrawn blobs.
- `restore_blob` (`POST /media/{sha256}/restore`) — self-service, idempotent, uses a dedicated `t=restore` auth verb so a `GET` token can't be replayed here.
- `mirror_blob` (`PUT /media/mirror`, AD-101 M8) — pull-only; SSRF-guarded against loopback/private/link-local/multicast (checked against the resolved IP, not hostname).
- Emits both `{error, code}` JSON and an `X-Reason` header on every error.

**[`webrtc/src-rust/src/components/authentication/blossom_auth.rs`](../../../webrtc/src-rust/src/components/authentication/blossom_auth.rs)** — a **separate scheme from JWT**: each request carries a signed kind-24242 Nostr event. `validate_blossom_token` checks kind/clock-skew/expiration/`t`-verb match/`x`-hash match/`server` tag — deliberately **per-blob only**, not BUD-11's server-wide grant.

**[`webrtc/src-rust/src/components/services/attachment_lifecycle.rs`](../../../webrtc/src-rust/src/components/services/attachment_lifecycle.rs)** — background sweeper: withdrawal (7 days unaccessed → `withdrawn_at` set) then erasure (182 days withdrawn → storage object + row deleted). All durations env-tunable specifically for fast local testing — **never lower in deployed config**. `erase_withdrawn` deletes the storage object before the DB row, so a partial failure leaves the row for retry rather than leaking an untracked object.

**[`webrtc/src-rust/src/components/services/blossom_store.rs`](../../../webrtc/src-rust/src/components/services/blossom_store.rs)** — thin blob read/write/delete wrapper over `services::storage`, scoped to `messaging_bucket()`. Has a local-filesystem fallback for CI/dev with no S3 credentials.

### Blossom attachment frontend ([`webrtc/src/components/Utils/`](../../../webrtc/src/components/Utils/) and [`Chat/`](../../../webrtc/src/components/Chat/))

**[`blossomAuth.ts`](../../../webrtc/src/components/Utils/blossomAuth.ts)** — `buildBlossomAuth(verb, shaHex, serverUrl, pubkey, signFn, extraTags?)` builds/signs the kind-24242 auth event, scoped by `.host` (not `.hostname` — a non-default dev port matters).

**[`blossomBlob.ts`](../../../webrtc/src/components/Utils/blossomBlob.ts)** — `uploadAttachmentBlob(...)`: if no nominated server, uploads straight to `CHAT_BLOSSOM_URL`; if one is configured, uploads there first (falling back to our own server on failure), then kicks off a **backgrounded, retried mirror** (`mirrorWithRetry`, `MIRROR_MAX_ATTEMPTS=4`, session-lifetime only) into our own storage, returning our own predicted URL immediately. `fetchEncryptedBlob` verifies sha256 against the expected hash before returning.

**[`attachmentPolicy.ts`](../../../webrtc/src/components/Utils/attachmentPolicy.ts)** — client-side type/size policy before encryption/upload. `resolveAttachmentType` validates Office container magic bytes since mdk performs no validation on its escape-hatch path.

**[`attachmentArchive.ts`](../../../webrtc/src/components/Utils/attachmentArchive.ts)** — `buildArchiveRows(...)` joins the server's lifecycle status map with the client's own decrypted message history, keyed on **ciphertext** sha256 — careful not to confuse a "missing status row" with "erased" (could also mean the M8 mirror hasn't landed yet).

**[`attachmentSaveLog.ts`](../../../webrtc/src/components/Utils/attachmentSaveLog.ts)** — per-account, per-device `localStorage` record of downloaded attachment hashes so the "Not saved" nudge doesn't nag forever.

**[`Chat/AttachmentArchivePanel.tsx`](../../../webrtc/src/components/Chat/AttachmentArchivePanel.tsx)** — per-conversation "Files" drawer, `RESTORE_ALL_CONCURRENCY = 3`. Mounts a real `AttachmentBubble` only for the expanded row (load-bearing `Collapse unmountOnExit` — avoids re-decrypting every image on open).

**[`Chat/AttachmentBubble.tsx`](../../../webrtc/src/components/Chat/AttachmentBubble.tsx)** — hardened against passive URL leakage: images decrypt eagerly to `<canvas>`, **never** `<img src>` (a copied `blob:` URL from `<img>` was confirmed exploitable). Retries fetch up to 3 times (absorbing the M8 mirror window), stops immediately on `ATTACHMENT_WITHDRAWN`.

**[`Chat/AttachmentPicker.tsx`](../../../webrtc/src/components/Chat/AttachmentPicker.tsx)** — reusable file-attach control, per-file pipeline queued→encrypting→uploading→done/failed with retry.

**[`Chat/Chat.tsx`](../../../webrtc/src/components/Chat/Chat.tsx)** (`ChatSidebar`) — the **in-room video-call session chat**, distinct from the async MLS chat. Transport via `ROOM_CHAT_TRANSPORT`: `"yjs"` (default, no real E2E) or `"mls"` (genuinely E2E via `RoomMlsManager`). Only shows the "Encrypted" pill on the MLS transport.

**[`Chat/MlsPresence.tsx`](../../../webrtc/src/components/Chat/MlsPresence.tsx)** — mounted once at app root, keeps a logged-in user's key package fresh and inbox subscribed for the **entire session**, not just while Messages is open. Retries indefinitely on setup failure, tearing down partial state first.

**[`webrtc/src/components/Admin/Messages/LawyerMessages.tsx`](../../../webrtc/src/components/Admin/Messages/LawyerMessages.tsx)** — the lawyer conversation list + thread UI wiring everything above together. Merges the server's `last_message_at` with a locally-cached MLS timestamp, since under MLS no message ever reaches the backend. **Known open gap** (per project memory): conversation-list preview/ordering/unread cannot fully derive from `chat_messages` for MLS chats, since MLS bypasses that table entirely.

### Database migrations

**[`db/migrations/archive/050_blossom_attachments.sql`](../../../db/migrations/archive/050_blossom_attachments.sql)** — creates `blobs` (`sha256` UNIQUE, `uploader_user_id` FK CASCADE, `conversation_id` FK SET NULL, `withdrawn_at` nullable).

**[`db/migrations/archive/061_audit_log_attachment_category.sql`](../../../db/migrations/archive/061_audit_log_attachment_category.sql)** — widens `audit_logs.category` CHECK to add `'attachment'` — necessary because `log_event()` is fire-and-forget and a missing category silently drops the event (this exact thing happened to `attachment.withdrawn`/`erased`/`restored` before this migration). Must be mirrored in [`webrtc/db/dump.sql`](../../../webrtc/db/dump.sql).

### Key gotchas to carry forward

1. `joinGroup`'s wrapper-event-id parameter is a de-dup key, not decoration.
2. Never confuse ciphertext sha (Blossom URL/content-address) with plaintext sha (save-log dedup).
3. The conversation-scoped, authenticated `GET /media/{sha256}` is an intentional BUD-01 deviation.
4. Never route encrypted blobs through the presign/transcode path in `api/aws.rs` — it rewrites bytes and destroys the AEAD.
5. Lifecycle env vars are tunable for local testing only — never lower them in a deployed environment.
6. A new `audit_logs` category requires updating the CHECK in both the migration and `dump.sql`.
7. MLS chat has no multi-device support — a known, documented gap.
8. MLS-transport conversations bypass `chat_messages` entirely — anything reading that table for previews/ordering/unread needs a parallel client-side-cache path.

---

## 5. Video conferencing room, object storage, UI theming

### Video conferencing room

**[`webrtc/src/components/SessionPage.tsx`](../../../webrtc/src/components/SessionPage.tsx)** — top-level session route. Owns join/leave lifecycle, pre-join dialogs, the 3-band fixed shell, wires `VideoConference`, `RoomPanel`, `SessionDocuments`, `ChatSidebar`, `QuillEditor`.
- `joinSessionOnce(roomId)`, `leaveRoomOnce(roomId, onSuccess)`, `EnterSession()`.
- `clientLobbyState: "joining"|"waiting"|"admitted"|"denied"|"full"|"unreachable"` drives a full-screen overlay.
- Gotcha: `sessionRetryKey` is used as a `key={}` on `<VideoConference>` so the "unreachable" Retry button forces a full remount rather than trying to resume half-dead internal state. The `GET /api/verify_bearer` call on mount is the *only* thing that exercises the access token for a client — skipping it leaves `npub` permanently null after a hard reload.

**[`webrtc/src/components/Video/DeviceSettingsDialog.tsx`](../../../webrtc/src/components/Video/DeviceSettingsDialog.tsx)** — camera/mic/speaker test dialog. On open, checks whether a live conference stream already exists and skips a second `getUserMedia()` call if so — two concurrent calls previously conflicted with the session's AudioContext nodes on Chrome. Waits ~300ms after stopping an old stream before reacquiring, to outlast Chrome's exclusive device lock.

**[`webrtc/src/components/Video/JoinSessionPreview.tsx`](../../../webrtc/src/components/Video/JoinSessionPreview.tsx)** — pre-join preview dialog opened in place (e.g. from a Dashboard "Join now" button). Exports `readAlwaysShowPreference()`. Releases its own preview stream whenever `DeviceSettingsDialog` opens on top of it (same `getUserMedia` conflict).

**[`webrtc/src/components/Video/ParticipantRoster.tsx`](../../../webrtc/src/components/Video/ParticipantRoster.tsx)** — pure list renderer for the "People" tab, extracted from `VideoConference`'s previously-inline roster. "Speaking" is derived purely from live audio analysis, so a muted participant never shows as speaking.

**[`webrtc/src/components/Video/RecoveryFallback.tsx`](../../../webrtc/src/components/Video/RecoveryFallback.tsx)** — terminal-failure UI once all five media-acquisition tiers (`MediaRecovery`) are exhausted; Retry / audio-only / no-media escape hatches.

**[`webrtc/src/components/Video/RoomPanel.tsx`](../../../webrtc/src/components/Video/RoomPanel.tsx)** — unified Chat/People/Docs side panel replacing the old chat-only sidebar. Chat content stays mounted (`display: none` toggle, not unmount) across tab switches to preserve its Yjs subscription and unread bookkeeping. Gotcha: real drag-to-dismiss for the mobile bottom sheet isn't actually wired despite the constant existing for it.

**[`webrtc/src/components/Video/SessionDocuments.tsx`](../../../webrtc/src/components/Video/SessionDocuments.tsx)** — session-scoped document authoring/presenting for the Docs tab, backed by a Yjs array. Gotcha: `canAuthor` is **UI-level only** — no server-side authorization exists on the Yjs array; a modified client could still write documents (flagged as future work).

**[`webrtc/src/components/Video/participantVisuals.ts`](../../../webrtc/src/components/Video/participantVisuals.ts)** — `getInitials(name)`, `tintFor(seed)` (deterministically hashes a peer id into one of 5 theme color tokens). Split out specifically to not break `VideoConference.tsx`'s Vite fast-refresh boundary.

**[`webrtc/src/components/Video/VideoConference.tsx`](../../../webrtc/src/components/Video/VideoConference.tsx)** (2586 lines, default export `VideoChat`) — core in-room media: local device acquisition, PeerJS mesh, presence WebSocket protocol, lobby/knock-admit flow, screen share, active-speaker detection, gallery/speaker layout, controls bar.
- `ControlsHost({container, children})` — portals children into `controlsContainer` (SessionPage's Band 3) when present.
- **Peer connection lifecycle** (one mount effect, keyed on `[room, acquireNonce, audioOnlyMode, noMediaMode]`): `createPeer()` mints a fresh `uuidv4()` id every time; `rebuildPeer(reason)` destroys/recreates with exponential backoff capped at `MAX_PEER_REBUILDS = 3`. `peer.on("error")`: only `"network"` type is self-recovering; others trigger rebuild.
- **Presence protocol**: exponential-backoff reconnect capped at `MAX_PRESENCE_RECONNECT_ATTEMPTS = 5`, then flips lobby state to `"unreachable"`. Large switch over message types (`knock`, `admitted`, `denied`, `room-full`, `screen-share-start/stop`, `raise-hand`, `present-doc`, `host-left`, `session-ended`, etc.).
- Gotchas: `role === "admin"` is **never** turned away on `"room-full"`. Unmount teardown must set `teardownRef.current = true` **before** `peer.destroy()`, since `destroy()` itself emits `"disconnected"` and would otherwise trigger a reconnect on a leaving component. `remotePeerIds`/`peers` live in a Zustand store, so they survive `SessionPage`'s remount unless explicitly cleared, or stale ids render as ghost duplicate tiles.
- `VideoConference2.tsx` was **deleted** on this branch (duplicate/legacy component retired) — do not look for it.

Background reading: [`webrtc/docs/video/CAMERA_MIC_CLEANUP.md`](../../../webrtc/docs/video/CAMERA_MIC_CLEANUP.md), [`webrtc/docs/video/MOBILE_CAMERA_FIX.md`](../../../webrtc/docs/video/MOBILE_CAMERA_FIX.md), [`webrtc/docs/networking/LAN_TESTING_VIDEO_CONFERENCE.md`](../../../webrtc/docs/networking/LAN_TESTING_VIDEO_CONFERENCE.md).

### Object storage (S3 → GCS-interop generalization)

**[`webrtc/src-rust/src/components/services/storage.rs`](../../../webrtc/src-rust/src/components/services/storage.rs)** — central client/bucket-name resolver, generalized to target real AWS S3, GCS's S3-interop XML API, or DO Spaces via env vars only.
- `build_client()` — region precedence: `STORAGE_REGION` → SDK default chain → literal `"ap-southeast-1"`. Credentials: explicit `STORAGE_ACCESS_KEY_ID`/`STORAGE_SECRET_ACCESS_KEY` if both set, else the SDK default chain. Endpoint: `STORAGE_ENDPOINT_URL` if set → `force_path_style(true)` (required by DO Spaces/GCS interop).
- `media_bucket()`/`document_bucket()`/`messaging_bucket()`/`identity_bucket()` — each resolved from its own env var with a hardcoded default, via a `OnceLock<StorageBuckets>`.
- `public_url(bucket, key)` — virtual-hosted style by default, path-style when `STORAGE_ENDPOINT_URL` is set.
- `use_local_fs_store()` — true only when none of the storage/AWS env vars are set; `local_fs_store_root()` (default `./data/blob-store`).
- **Key gotcha** (documented at length, AD-101 M5): a private `non_empty_env(key)` wraps every env read, because `docker-compose.yaml` passes `STORAGE_*` vars as `${VAR:-}`, which sets an **empty string**, not unset — a bare `unwrap_or_else`/`if let Ok` would treat that as "configured" and silently break `media_bucket()`/`public_url()` in CI. This already happened once; the fix is why every accessor routes through `non_empty_env`.

**[`db/migrations/archive/052_blob_last_accessed.sql`](../../../db/migrations/archive/052_blob_last_accessed.sql)** — adds `blobs.last_accessed_at`, the signal the lifecycle sweeper withdraws on. Deliberately separate from `uploaded_at` — "unaccessed" means unaccessed, not un-downloaded-once.

**[`db/migrations/archive/060_blob_lifecycle_indexes.sql`](../../../db/migrations/archive/060_blob_lifecycle_indexes.sql)** — two partial indexes (`blobs_live_last_accessed_idx`, `blobs_withdrawn_at_idx`) for the sweeper's two query predicates — motivated by `withdraw_stale`'s `UPDATE ... RETURNING` having no `LIMIT`, so it scales with total blob count on every hourly sweep.

Background reading: [`webrtc/docs/storage/mil-online-storage-architecture.md`](../../../webrtc/docs/storage/mil-online-storage-architecture.md).

### UI theming

**[`webrtc/src/theme.ts`](../../../webrtc/src/theme.ts)** (347 lines) — single source of MUI theme tokens.
- `buildTheme(mode: 'light'|'dark'): Theme` — extends `Palette` with `palette.practiceAreas` (7 fixed colors, same in both modes) and `palette.brand` (mode-varied: `desk`, `band`, `card`, `gold`/`goldBright`, `surface2`/`surfaceRaise`, `sage`).
- Builds a 25-entry `Shadows` array from 4 named levels — near-flat shadow scale, shadows reserved for floating layers.
- `typography` — base `"Libre Franklin"`, headings `"Cormorant Garamond"` serif, `overline` `"DM Mono"`.
- `MuiAlert.standard` override recomputes colors from `.main`/`.dark` rather than MUI's default darken/lighten of `.light`, since the app's `.light` tokens are low-alpha rgba strings meant for borders elsewhere — using them directly made every Alert nearly invisible.
- `lightTheme`/`darkTheme` exports, plus `roomTheme` (always-dark, used only inside `SessionPage` via a nested `ThemeProvider`, independent of the app-wide toggle).

**[`webrtc/src/components/ProfileSettings/components/Servers.tsx`](../../../webrtc/src/components/ProfileSettings/components/Servers.tsx)** (`ServerSettings`) — storage-provider settings: Blossom vs. legacy S3 for profile pic/banner and chat attachments, plus a personal Blossom server list.
- `verifyNominatedServer(server)` — rejects non-HTTPS client-side, then verifies server-side via `POST /api/blossom/verify_server` (matters because the network path that counts is the backend's later `mirror_blob` pull, which may differ from what the adding browser can reach).
- Scope note baked into the UI: this toggle only affects profile pic/banner and chat attachments — never certificates, affidavits, or payment proof, which always go through `storage.rs` regardless.

**[`webrtc/src/index.css`](../../../webrtc/src/index.css)** — now minimal; most theming moved into `theme.ts`/MUI `sx` props. `Chat.css` remains separately load-bearing for `.session-shell`/`.chat-sidebar` layout classes.

---

## 6. Payments: Lightning, BTCPay, NIP-57 zaps, NWC, pro-bono

[`webrtc/src-rust/paywall`](../../../webrtc/src-rust/paywall) is a **separate Rust crate/microservice** (own `Cargo.toml`, `main.rs`, connection pool) from the main `src-rust` backend — runs standalone on **port 8084**, reached from the frontend only via `paywallFetch()`. Shares the main Postgres database but owns its own tables (`invoices`, `pro_bono_codes`, `pro_bono_monthly_usage`, `btcpay_onchain_payments`), created/migrated itself at startup — separate from and not synchronized with `db/migrations/`.

This subsystem shifted from **custodial** (platform mints its own invoice, takes a cut, forwards to the lawyer via LDK) to **non-custodial, lawyer-owned settlement** wherever possible, with the old custodial paths kept only as legacy/fallback machinery for old rows.

### Paywall-server core

**[`src/main.rs`](../../../webrtc/src-rust/paywall/src/main.rs)** — boots `Config`/`Database`, spawns three always-restarting background loops (invoice cleanup, on-chain forwarder, Lightning forwarder), serves HTTPS on `0.0.0.0:8084`. Gotcha: TLS cert paths are hardcoded relative paths (`"localhost+2-key.pem"`), unlike the main backend's env-override search — must be run from a directory containing those files.

**[`src/auth.rs`](../../../webrtc/src-rust/paywall/src/auth.rs)** — mirrors the main backend's JWT contract against the shared `JWT_SECRET`. `check_auth_bearer(req)` is called manually at the top of every handler — no middleware chain, no `require_*_role` guards; ownership checks are ad hoc per handler. Gotcha: if `JWT_SECRET` is unset, silently falls back to the literal `"secret"` (logged as `warn!`, not a hard failure) — unlike the main backend's fail-loud posture.

**[`src/config.rs`](../../../webrtc/src-rust/paywall/src/config.rs)** — `Config::from_env()`. `platform_fee_percentage` is env-configurable but **hardcoded to 0 everywhere it's used** (documented in-progress removal). `nostr_zapper_keys: Keys` — an ephemeral identity **regenerated on every process boot**, used to sign NIP-57 zap requests; safe because verification checks the zap *receipt's* signer (the wallet's own key), not this one.

**[`src/database.rs`](../../../webrtc/src-rust/paywall/src/database.rs)** — 5-connection pool, idempotent `CREATE TABLE IF NOT EXISTS`/`DO $$ ... $$` blocks. Its own schema bootstrap, separate from `db/migrations/`.

**[`src/encrypt.rs`](../../../webrtc/src-rust/paywall/src/encrypt.rs)** — decrypt-only AES-256-GCM helper for reading a lawyer's BTCPay API key (encrypted by the *main* backend into `users.btcpay_api_key_enc`, same scheme as `message_crypto.rs`). Also reused by `services/nwc.rs` for `nwc_connection_enc`.

**[`src/errors.rs`](../../../webrtc/src-rust/paywall/src/errors.rs)** — `AppError` — thinner than the main backend's `ApiError` contract (no `ConflictWithCode`, no `details`); most handlers build ad hoc `json!` responses directly instead.

**[`src/utils.rs`](../../../webrtc/src-rust/paywall/src/utils.rs)** — `generate_pro_bono_code()` (32 random bytes hex), `is_code_valid_for_current_period`, `validate_hex_string`.

### Lightning/BTCPay services

**[`src/services/btcpay.rs`](../../../webrtc/src-rust/paywall/src/services/btcpay.rs)** (largest file) —
- `validate_public_http_url` / `is_disallowed_ip` — SSRF guard called before every outbound request built from caller-supplied input.
- `BtcPayClient` — Greenfield API wrapper. Every handler needing a lawyer's *own* store builds a fresh client via `lawyer_btcpay_client()`, distinct from `Config::btcpay_client()` (reserved for the legacy platform-custodial path).
- `resolve_lnurl_endpoint(wallet)` — normalizes lud16/bech32-lnurl/raw URL. `lnurl_request_invoice(...)` — the workhorse: fetches metadata, validates amount, optionally attaches a signed NIP-57 zap request (only if the wallet's advertised `nostrPubkey` matches the lawyer's own npub, to avoid breaking the callback for wallets that reject a mismatched attachment).
- `check_lnurl_verify` — polls a LUD-21 verify URL.
- `forward_onchain_to_lawyer`/`forward_lightning_to_lawyer`/`claim_lightning_forward` — **legacy custodial forwarding**, still exercised only for old rows. `claim_lightning_forward` atomically increments attempts in one `UPDATE ... RETURNING` — the idempotency guard against double-pay. `MAX_FORWARD_ATTEMPTS = 5`.
- `update_btcpay_onchain_received` uses `paid = (paid OR $5)` — a one-way ratchet so a transient "not settled" read can never un-pay a settled row.

**[`src/services/forwarder.rs`](../../../webrtc/src-rust/paywall/src/services/forwarder.rs)** — two infinite 60s-poll loops draining only legacy/pre-migration platform-custodied rows; new payments settle directly on the lawyer's own wallet/store, so these loops find nothing for new traffic.

**[`src/services/invoice.rs`](../../../webrtc/src-rust/paywall/src/services/invoice.rs)** — `cleanup_expired_invoices` (30s tick, deletes unpaid Lightning invoices >30min old, unpaid on-chain-fallback rows >24h old). `increment_and_check_drop` — deletes an invoice outright after 3 failed verification attempts.

**[`src/handlers/invoice.rs`](../../../webrtc/src-rust/paywall/src/handlers/invoice.rs)** (~1770 lines) — `generate_invoice` implements a **cascading tier fallback**, persisted via a `payment_tier` discriminator, tried in order:
1. `lud21_direct` — LNURL-minted BOLT11 with a LUD-21 verify URL (fully non-custodial).
2. `nwc_verify` — no LUD-21 verify, but lawyer has NWC configured → confirm via `lookup_invoice`.
3. `nip57_zap_verify` — wallet advertises NIP-57 → confirm via a relay-published zap receipt.
4. `lawyer_btcpay_lightning_fallback` — mint on the lawyer's own BTCPay store.
5. `lawyer_onchain_fallback` — on-chain invoice on that same store.
6. `lud16_manual_confirm` — client must self-report via preimage or screenshot; booking lands `attorney_confirmed = false` pending review.
7. `external_zap_only` — nothing worked; falls back to the wallet provider's own pay page, proof-upload only.
`check_payment` mirrors this tier structure for polling. `confirm_manual_payment` validates a client-submitted preimage against the stored payment hash via SHA-256 — a **trust-based claim**, not independent proof of receipt. **Every ownership check is manual and inline** — `check_payment` previously had *no* auth at all (a guessable-`invoice_id` state-mutation/disclosure oracle), now fixed.

**[`src/handlers/btcpay_onchain.rs`](../../../webrtc/src-rust/paywall/src/handlers/btcpay_onchain.rs)** — `lawyer_btcpay_client(db, lawyer_id)` loads/decrypts a lawyer's own BTCPay credentials. `probe-btcpay` always returns 200 with `{reachable, reason}` so a probe failure never blocks saving.

**[`src/services/nip57.rs`](../../../webrtc/src-rust/paywall/src/services/nip57.rs)** — `build_zap_request(...)` builds a **private** zap request (not public), deliberately so the platform's zaps under the stable `nostr_zapper_keys` aren't linkable to each other. `verify_zap_receipt` checks the receipt signer matches the wallet's own advertised `nostrPubkey` (not the lawyer's), signature validity, and payment-hash match.

**[`src/services/nwc.rs`](../../../webrtc/src-rust/paywall/src/services/nwc.rs)** — read-only (never custodial). `nwc_lookup_invoice` — exact-hash tier. `nwc_find_offer_payment` — heuristic BOLT12-offer amount+time-window match, explicitly weaker than the exact-hash lookup.

**[`src/services/zap_providers.rs`](../../../webrtc/src-rust/paywall/src/services/zap_providers.rs)** — small curated allowlist (getalby.com, strike.me) mapping a lud16 address to its provider's public pay page, the last-resort fallback tier.

### Pro-bono handling

**[`src/services/probono.rs`](../../../webrtc/src-rust/paywall/src/services/probono.rs)** / **[`src/handlers/probono.rs`](../../../webrtc/src-rust/paywall/src/handlers/probono.rs)** — gates one free consultation per client per calendar month, platform-wide. `generate_monthly_probono_code` (lawyer-only, ownership-checked — previously trusted an unauthenticated `lawyer_id`). `use_monthly_probono_code` derives `user_id` from JWT; if `booking_id` is supplied, verifies it belongs to the caller and lawyer first. Redemption is transactional (`UPDATE ... WHERE is_used=FALSE RETURNING id` then INSERT), with a `unique_user_month` constraint as the real race-safety backstop.

### Frontend payment UI

**[`webrtc/src/components/Utils/paywallClient.ts`](../../../webrtc/src/components/Utils/paywallClient.ts)** — `paywallFetch(path, init)`: prefixes `PAYWALL_SERVER_URL`, attaches the same bearer token `apiClient.ts` uses.

**[`webrtc/src/components/Client/Calendar/PaymentModal.tsx`](../../../webrtc/src/components/Client/Calendar/PaymentModal.tsx)** — top-level booking payment state machine. Reserves the calendar slot before any payment UI shows, releases it on explicit cancel but **never** once payment has started or confirmed. `onLightningOfferPaid` overrides `paymentTier` to `"nwc_offer_match"` before persisting, so the weaker heuristic match is never misreported as a stronger tier.

**[`webrtc/src/components/Client/Calendar/LightningPaymentModal.tsx`](../../../webrtc/src/components/Client/Calendar/LightningPaymentModal.tsx)** — renders whichever tier `generate-invoice` returned, including a preimage+screenshot fallback for manual-confirm tiers and a dedicated BOLT12 offer view. Caches the in-flight `generate-invoice` request in a ref to dedupe React StrictMode's double-invoked effect (a duplicate call would trip the paywall's per-wallet 30s cooldown).

**[`webrtc/src/components/Client/Calendar/OnchainPaymentModal.tsx`](../../../webrtc/src/components/Client/Calendar/OnchainPaymentModal.tsx)** — an older, more self-contained on-chain modal still referencing `platform_fee_percentage` and testnet links, built for the **legacy custodial** forwarding model. Worth confirming with the team whether this is still reachable or dead code from the pre-BTCPay-per-lawyer redesign.

**[`webrtc/src/components/Client/Calendar/PaymentReturn.tsx`](../../../webrtc/src/components/Client/Calendar/PaymentReturn.tsx)** / **[`PaymentReturnView.tsx`](../../../webrtc/src/components/Client/Calendar/PaymentReturnView.tsx)** — landing point after a BTCPay hosted-checkout redirect (full page navigation, hence `pendingPayment.ts`'s localStorage persistence). Distinguishes `isProofReview` (settled somewhere `check-payment` can't see) from normal polling, waiting for **several consecutive** misses before treating it as declined.

**[`webrtc/src/components/Client/Calendar/pendingPayment.ts`](../../../webrtc/src/components/Client/Calendar/pendingPayment.ts)** — localStorage persistence for resuming across the redirect round-trip, including the full cached invoice payload (no idempotent lookup-by-id exists, so a reload without this would mint an unrelated second invoice). `isPendingPaymentStale()` enforces TTLs (Lightning 10min, on-chain 24h).

**[`webrtc/src/components/ProfileSettings/components/Wallet.tsx`](../../../webrtc/src/components/ProfileSettings/components/Wallet.tsx)** — payment-settings form. Save is a blocking DB write followed by **non-blocking** probes that only ever warn via toast, never block/roll back the save.

### Migrations

- **[`017_lawyer_btcpay_store.sql`](../../../db/migrations/archive/017_lawyer_btcpay_store.sql)** — adds `users.btcpay_url`/`btcpay_store_id`/`btcpay_api_key_enc` — underpins the entire lawyer-owned-store redesign.
- **[`026_manual_confirm_payment_tier.sql`](../../../db/migrations/archive/026_manual_confirm_payment_tier.sql)** — adds `payment_tier`/`lightning_payment_hash` to `lawyer_time_slots`.
- **[`033_invoice_nip57_zap.sql`](../../../db/migrations/archive/033_invoice_nip57_zap.sql)** — adds `invoices.nip57_zapper_pubkey`.
- **[`041_invoice_client_binding.sql`](../../../db/migrations/archive/041_invoice_client_binding.sql)** — adds `invoices.client_id`/`payment_tier`, `lawyer_time_slots.invoice_id` — the fix that let `check_payment` enforce invoice ownership (previously an enumeration oracle).
- **[`046_btcpay_onchain_client_binding.sql`](../../../db/migrations/archive/046_btcpay_onchain_client_binding.sql)** — adds `btcpay_onchain_payments.client_id` — closes a cross-client leak where `GET /user-onchain-payments` returned any client's recent payments for a lawyer.
- **[`webrtc/db/migrations/003_split_payment_atomicity.sql`](../../../webrtc/db/migrations/003_split_payment_atomicity.sql)** — references a `split_payment_sessions` table that does not appear anywhere in the current `paywall` crate or in `db/migrations/`. Looks like it belongs to an older/parallel design predating the BTCPay-centric rewrite; per [CLAUDE.md](../../../CLAUDE.md), `webrtc/db/` is a stale snapshot separate from canonical `db/migrations/` — treat as likely superseded/orphaned and confirm with the team before assuming `split_payment_sessions` exists in any real database.

Background reading: [`webrtc/docs/payments/PAYMENT-SYSTEM.md`](../../../webrtc/docs/payments/PAYMENT-SYSTEM.md), [`PAYMENT_FUND_FLOW.md`](../../../webrtc/docs/historical_docs/PAYMENT_FUND_FLOW.md), [`WALLET_PAYMENT_SETUP.md`](../../../webrtc/docs/payments/WALLET_PAYMENT_SETUP.md), [`LIGHTNING_PAYMENT_METHODS_COMPARISON.md`](../../../webrtc/docs/payments/LIGHTNING_PAYMENT_METHODS_COMPARISON.md), [`ONCHAIN_PAYMENT_METHODS_COMPARISON.md`](../../../webrtc/docs/payments/ONCHAIN_PAYMENT_METHODS_COMPARISON.md), [`BTC_WALLETS_OVERVIEW.md`](../../../webrtc/docs/payments/BTC_WALLETS_OVERVIEW.md), [`PAYWALL_CONTEXT.md`](../../../webrtc/docs/payments/PAYWALL_CONTEXT.md) (mirrors [`webrtc/src-rust/paywall/PAYWALL_CONTEXT.md`](../../../webrtc/src-rust/paywall/PAYWALL_CONTEXT.md)), [`PAYWALL_SETUP.md`](../../../webrtc/docs/payments/PAYWALL_SETUP.md), [`PAYMENT_TESTING_PROGRESSIVE.md`](../../../webrtc/docs/payments/PAYMENT_TESTING_PROGRESSIVE.md). Note [`webrtc/docs/historical_docs/SPLIT_PAYMENT_FLOW.md`](../../../webrtc/docs/historical_docs/SPLIT_PAYMENT_FLOW.md) and [`SPLIT_PAYMENT_IMPLEMENTATION.md`](../../../webrtc/docs/historical_docs/SPLIT_PAYMENT_IMPLEMENTATION.md) already live under `historical_docs/` — they describe the older split-payment design referenced by the orphaned `003_split_payment_atomicity.sql` migration above, not the current BTCPay-tier flow.

---

## 7. Cross-cutting things a new dev should do first

1. **Rebuild the MLS WASM crate** (`npm run build:mls`) before touching anything chat-related — Jest mocks the glue, so a stale build won't fail tests but will fail real usage.
2. **Run `cargo sqlx prepare`** after pulling — this branch added many migrations; `.sqlx/` is almost certainly out of sync with a fresh checkout's expectations otherwise.
3. **Check [`db/migrations/`](../../../db/migrations/) numbering** against [`webrtc/docs/Change-Code-docs.md`](../../../webrtc/docs/Change-Code-docs.md) before adding a new migration — this branch alone merged migration work from 5+ concurrent branches into one sequence.
4. **Don't resurrect Tech Admin code** — several early commits in this branch's own history implement a role that was later fully removed (§1). `git log` will surface them as plausible-looking feat commits; they are not current behavior.
5. **MLS chat sidebar previews are a known-broken area** (§4) — if asked to fix unread counts/ordering for `LawyerMessages.tsx`, this is why they're currently wrong.
6. **Attachment-lifecycle timing envs (§4) and the `TAB_GITHUB_CONFIG` tab key (§1) are dev-only/partial** — never carry a shortened lifecycle value into a deployed config, and confirm `github_config`'s DB wiring before assuming it's live.
7. **[`webrtc/db/`](../../../webrtc/db/) is a stale snapshot, not canonical** — [`db/migrations/`](../../../db/migrations/) (root level) is the source of truth; a schema change must be written twice (migration + [`webrtc/db/dump.sql`](../../../webrtc/db/dump.sql) mirror) since CI only loads `dump.sql`.
8. **`OnchainPaymentModal.tsx` and [`webrtc/db/migrations/003_split_payment_atomicity.sql`](../../../webrtc/db/migrations/003_split_payment_atomicity.sql) (§6) look like dead/superseded code** — confirm with the team before building on them.
