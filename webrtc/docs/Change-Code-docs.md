# Change notes: account deletion integrity, account lifecycle, migration renumbering

Developer-facing notes for a cluster of changes: migration `022_account_deletion_integrity.sql`,
the `services::account_lifecycle` module and `api::account_admin`, the migration renumber that
went with it, and the still-open "Super Admin vs Host" naming split. Written so a future reader
doesn't have to reconstruct the reasoning from commit history.

## Why account deletion used to fail

`DELETE /api/techadmin/pending/{npub}/delete` (and the lawyer equivalent) always returned a
generic `500 Internal server error` for real accounts. Postgres foreign keys default to
`NO ACTION`, and eleven FKs referencing `public.users` were added across migrations 007–013
without an explicit `ON DELETE` clause. Two of them —
`tech_admin_submissions.tech_admin_id` (legacy self-registered accounts) and
`admin_persona_profiles.user_id` (invite-created accounts) — cover *every* tech admin, so the
delete endpoint could never actually succeed; it just hit an FK violation that the generic
`ApiError::Db` handler renders as an opaque 500.

Migration `022_account_deletion_integrity.sql` gives every one of those FKs an explicit action:

- **`CASCADE`** for data owned by the user (their submission, persona profile, calendar
  events, room, refresh token) — meaningless without them, so it goes away with them.
- **`SET NULL`** for actor references (tickets, invites, escalation history, audit logs,
  tab-permission edits) — records of something the user *did*, which should outlive the actor.
  Three of these columns were `NOT NULL` and had to be relaxed to nullable first.

It also adds the FK that `refresh_tokens.user_id` never had at all — before this, a deleted
account's orphaned `refresh_tokens` row kept minting fresh access tokens for the remainder of the
30-day refresh window, since `refresh_token()` never re-read `users`.

## The two-tier model: deactivate vs. hard delete

Repairing the FKs means a bare `DELETE FROM users` now *succeeds* in cases where it used to
fail — but nothing at the database level stops it from silently erasing the actor behind an
audit-log entry or a support ticket. `services::account_lifecycle::hard_delete_account`
re-imposes that limit in code:

- **`deactivate_account` / `reactivate_account`** — the default, reversible action. Sets/clears
  `users.deactivated_at` + `deactivated_by_user_id`, revokes the stored refresh token (capping
  residual access to the ~5-minute access-token TTL), and releases any of the account's `ongoing`
  support tickets back to `free` so claimed work doesn't stall behind someone who can no longer
  act on it. Idempotent — a double-click is a no-op, not an error.
- **`hard_delete_account`** — permanent, and refused (409 `ACCOUNT_HAS_HISTORY`) for any account
  that appears in `HISTORY_PROBES` (see below). Reserved for accounts that never acted: a
  mistyped invite, a seat that was never logged into.

Enforcement of deactivation happens at the two DB-touching auth boundaries — login (all five
role-specific login handlers) and `refresh_token` — via
`account_lifecycle::ensure_account_active`. `bearer_auth_middleware` deliberately stays a pure
JWT check with no DB round-trip, so an access token issued before deactivation survives until it
expires.

**Fixed as part of the unified-login work (see `webrtc/docs/auth/unified-login.md`):**
`refresh_token`'s `X-Auth-Context` header match used to only recognize `lawyer` and `client`
(`global_auth.rs`, in the `match auth_context.as_deref()` block); every other value fell through
to a 401 "Missing auth context", so tech admin, paralegal, and Host sessions could never refresh
and `ensure_account_active`'s refresh-path check was unreachable for those three roles. The match
now accepts all five roles via `refresh_cookie_name_for_role`, each reading its own
`refresh_token_<role>` cookie. Landed together with a related fix: the rotation path used to call
`create_jwt` unconditionally (always `is_head: false`), which would have silently demoted a Head
Tech Admin on every refresh the moment staff could actually reach this path — it now re-reads
`is_head_tech_admin` from the DB and uses `create_jwt_with_head`, same as login.

### Why `HISTORY_PROBES` excludes `audit_logs`

`account_lifecycle::HISTORY_PROBES` lists every `SET NULL`-FK table that would lose its actor if
hard-deleted, *except* `audit_logs`. Two reasons:

1. `audit_logs` denormalises `actor_npub` and `actor_role` as plain columns alongside the FK, so
   nulling `actor_user_id` still leaves a fully attributable record — the security log isn't
   degraded by the delete the way a ticket's `reporter_user_id` would be.
2. Probing it would make hard delete *impossible for every invite-created account, ever* —
   `redeem_invite` writes an `account_admin.invite_redeemed` row attributed to the brand-new
   user the moment their account exists, which is exactly the never-used-seat case hard delete
   exists to handle.

A Rust test (`account_lifecycle::tests::history_probes_matches_migration_set_null_fks`) reads
migration 022 at test time (not compile time — `include_str!` would pull a path outside `webrtc/`
into the Docker backend build's compile graph) and asserts its `SET NULL` FKs equal
`HISTORY_PROBES` plus that one documented exclusion. If a future migration adds a `SET NULL` FK
without updating `HISTORY_PROBES`, this test fails instead of silently letting
`hard_delete_account` orphan that table's history. It needs no database, so it runs in CI's
`code-quality` job. This same pass also caught and fixed a second, pre-existing gap:
`persona_tab_permissions.updated_by_user_id` was a `SET NULL` FK never listed in
`HISTORY_PROBES` at all — now added.

### Guards shared by every removal path

`account_lifecycle::check_removal_guards(target_user_id, actor_user_id, target_is_head)` is a
pure function (no DB access) used by `api::account_admin` and
`tech_admin_onboarding::delete_tech_admin` alike: no removing your own account, and no removing
the current Head Tech Admin (hand off via `set_head_tech_admin` first — that function goes to
some trouble to guarantee the system is never left with zero Heads, and letting the Head be
deleted directly would walk around it). Extracting it as a plain function made it independently
unit-testable and stopped the checks being copy-pasted inline at each call site.

> **Superseded by [Tech Admin role removal](#tech-admin-role-removal-issue-272--ad-100-migration-045)
> below.** `tech_admin_onboarding.rs` no longer exists, and `check_removal_guards` dropped its
> third parameter — there is no more Head concept to guard against.

## Role-agnostic account administration

`api::account_admin` (mounted at `/api/host/accounts`, Super-Admin-only) generalizes what
used to be tech-admin-only tooling in `tech_admin_onboarding.rs`. Before this, a paralegal could
be invited but never removed or deactivated — no roster, no route, nothing; `is_paralegal`
appeared in the backend only in `redeem_invite`'s `INSERT`. An offboarded paralegal kept
firm-wide access to the lawyer-vetting queue indefinitely, since their login
gate (`ensure_account_active`) had nothing that could ever set `deactivated_at` for them.

`DELETE /api/techadmin/pending/{npub}/delete` still exists separately, tech-admin-only,
Head-or-Super-Admin-guarded — it's the Head's own pending-queue tool for rejecting a bogus
application, distinct from Super-Admin-only account administration.

> **Superseded**: the entire `/api/techadmin` scope, including this endpoint, is gone — see
> [Tech Admin role removal](#tech-admin-role-removal-issue-272--ad-100-migration-045) below.

The roster/deactivate/reactivate/delete controls live in the frontend under
`SuperAdmin/Accounts/` (`AccountRosterPanel.tsx`, rendered alongside `InvitesPanel.tsx` on the
People section of the `accounts` tab, `AccountsPage.tsx`), not in `TechAdminDashboard.tsx` where they briefly lived. That mattered for
two reasons: `TechAdminDashboard.tsx` is a documented throwaway POC, and its old roster fetch hit
a Super-Admin-only endpoint, so a Head Tech Admin — who the backend does authorize for tech-admin
removal — saw no controls despite having permission to use them.

## Migration renumbering (018–022) and the ann/teammate-a collision

This work's migrations were originally cut as `015`–`019` directly off `014_universal_escalation`
on `main`. Three other branches were also cut from the same point:

| Branch | Claims | Notes |
|---|---|---|
| `teammate-f-dev` | — | no migrations, no conflict |
| `ann-dev` (PR #243, open at time of writing) | **015** | `015_lawyer_approved_unique_npub` — a partial unique index |
| `teammate-a-dev` | **015, 016** | `invoices_verify_url`, `lawyer_btcpay_store` — payments work, `ADD COLUMN` only, no new FKs on `users` |
| this work | **015–019** → renumbered to **018–022** | badges, tab-permission authority, account deletion integrity |

Renumbering another branch's files isn't possible without creating a merge conflict for its
author, so only this branch's migrations moved — up to **018–022**, above every number any of
the four branches currently claims. That's collision-free regardless of how `ann-dev` and
`teammate-a-dev` resolve their own overlap at 015 between themselves, which **this repo does not
resolve** — it's flagged in a tracked issue (see the repo's issue tracker for the current
status) rather than fixed here, since editing either of those branches' files directly isn't this
branch's call to make.

Renumbering was pure file/reference churn, not a data migration: every migration here is
idempotent, and per `db/migrations/SHARED_DB_CATCHUP.md` there is no migration-tracking table, so
no database state depends on these filenames.

### Later allocation: `025_calendar_event_title_description.sql`

Issue #253 (opened for the `ann-dev`/`teammate-a-dev` `015` collision above) evolved into the
project's live cross-branch migration-number registry — comments there are the source of truth
for the next free number, not `ls db/migrations/`. As of this write-up its comment thread shows:

> **2026-11-12: issue #253 does not exist on this repo.** It was a GitHub issue from before the
> move to gitworkshop/Nostr; `ngit issue list` here shows five open issues, none a registry.
> Until this is resolved, the next free number is found by scanning every remote branch's
> `db/migrations/` directly (`git fetch --prune`, then `git ls-tree -r --name-only <branch> --
> db/migrations`), and claimed by adding a row below — this table is now the only registry that
> still exists.

| Number | Claimed by | File |
|---|---|---|
| `023` | teammate-a-dev | `023_slot_reservation_holds.sql` |
| `024` | ann-dev | `024_user_activity_timestamps.sql` |
| `025` | teammate-d-dev (calendar audit) | `025_calendar_event_title_description.sql` — adds `title`/`description` to `calendar_events` |
| `048, 049` | teammate-d-dev (admin calendar) | `048_calendar_events_task_assignment.sql`, `049_calendar_events_task_status_check.sql` — assignee/creator columns and task-status CHECKs on `calendar_events`, backing Host-assigned paralegal tasks (047 was the highest claimed number at the time of this allocation) |
| `050` | UI/UX-Rework | `050_ticket_attached_logs.sql`. **Double-claimed** — `teammate-d-dev` holds `050_blossom_attachments.sql` at the same number. Not resolved here; whoever merges second renames. |
| `051` | teammate-a-dev | `051_probono_code_reservation.sql` — reserves a pro-bono code against a screening submission |
| `052` | teammate-d-dev | `052_blob_last_accessed.sql` |
| `053` | teammate-a-dev | `053_notifications.sql` — **claimed on #253 but not yet in any branch's tree**, so `ls db/migrations/` under-reports it |
| `054, 055, 056` | UI/UX-Rework (room security) | `054_room_admissions.sql` (durable admit record so the knock/admit lobby survives socket auth), `055_audit_log_session_category.sql` (widens `audit_logs_category_check` with `session`), `056_room_session_epoch.sql` (`rooms.session_epoch`, so Yjs doc names become `${room}-${epoch}`) |
| `059` | UI/UX-Rework (eligibility integration) | `059_screening_submission_form_data.sql` — adds `form_data jsonb` to `screening_submissions`. The new pro-bono form lands in this table (decided 2026-09-01), which is what keeps it in the AI worker's path and gives it a `client_id`. See below. |

| `057, 058` | merged before #307 | `057_notification_types_drop_check.sql`, `058_probono_annual_limit.sql`. Both on disk now — an earlier revision of this doc said they were "taken on branches not visible from here". |
| `060, 061, 062` | teammate-d-dev / teammate-a-dev | `060_blob_lifecycle_indexes.sql`, `061_audit_log_attachment_category.sql`, `062_notifications_dedupe_unique_index.sql` |
| `064, 065, 066` | UI/UX-Rework | `064_counsel_referrals.sql`, `065_audit_log_session_and_attachment_categories.sql` (restores `session`, which `061` dropped), `066_session_documents.sql` |
| `067, 068, 069, 070` | teammate-a-dev | `067_nip58_badge_award.sql`, `068_host_group_roster_state.sql`, `069_account_badges_nostr_outbox.sql`, `070_host_org_directory_state.sql`. Not on `main` — found by listing `origin/teammate-a-dev`, not from this table, which still advertised `067` as free. |
| `071` | UI/UX-Rework | `071_host_branding.sql` — singleton white-label config (product name, three palette tokens, icon/logo) for the Super Admin branding tab. |
| `089` | main (service status) | `089_service_status.sql` — the public status page. Never registered on #253. |
| `090` | main (VD report outbox) | `090_vd_report_outbox.sql` — MoreInLaw - Offline delivery columns on `support_tickets`. Merged without a row here or on #253, after `lawyer-verification` had registered 090, so that branch's file moved to 094. |
| `091` | lawyer-verification | `091_affidavit_submission_manifest.sql` — the signed VD manifest (minus the wrapped key) and a unique manifest event id against replays. |
| `092` | lawyer-verification | `092_lawyer_verification_renewal.sql` — `verification_status` and `last_renewed_at` on `lawyer_approval_requests`, plus a trigger that restarts the 30-day window on approval. |
| `093` | lawyer-verification | `093_lawyer_roll_number_link.sql` — keyed hash of the IBP roll number on `lawyer_profiles` and submissions, `account_badges.retired_npub`, and `ON UPDATE CASCADE` on the badge `npub` FKs so a confirmed link can move a lawyer to a new key. (The other branch that held 093 moved off it, 2026-10-08.) |
| `094` | lawyer-verification | `094_affidavit_evidence_keys.sql` — wrapped per-submission file key, key version, destroyed-at and reviewed hash on `affidavit_screening_submissions`. Registered as 090; renumbered before merge because main's `090_vd_report_outbox.sql` took 090. No dependency on 091–093. |
| `095` | probono-hash-codes | `095_probono_code_hash.sql` — `pro_bono_codes.code_hash` (unique), `code_kind`, `code_issued_at_unix`, `code_nonce`; `code` nullable; backfills legacy hashes. |
| `096` | lawyer-verification | `096_affidavit_watermark.sql` — watermark hash, wrapped key and object keys of the stamped copy on `affidavit_screening_submissions`, plus the ingest match pointer. |
| `097` | lawyer-verification | `097_lawyer_display_names.sql` — `verified_name` (set at approval), `nostr_display_name` and its timestamp on `lawyer_profiles`; backfills `verified_name` for approved lawyers. |
| `098` | probono-hash-codes (landing follow-up) | `098_host_branding_welcome_line.sql` — adds `host_branding.welcome_line` (≤160 chars), the host-set line under the instance name on the landing page. |
| `099` | lawyer-verification | `099_lawyer_key_compromised.sql` — widens the `verification_status` CHECK on `lawyer_approval_requests` with `compromised`, for a key reported lost. |
| `100` | teammate-e / teammate-a-dev | `100_role_vocabulary_flip_to_host.sql` — role vocabulary stage B: the stored value flips from `super_admin` to `host`; both names stay accepted until stage C. |
| `101` | teammate-e / teammate-a-dev | `101_drop_superseded_structures.sql` — contract part 1 of 4: drops the unread `approval` / `tickets` views, `referrals.booking_id`, `lawyer_practice_areas.practice_area`, `invoices.platform_wallet`, and other superseded structures. |
| `102` | teammate-e / teammate-a-dev | `102_tighten_not_null_and_drop_case_documents_lawyer_id.sql` — deferred out of deploy 2, shipped in deploy 3 (#364): NOT NULL on `probono_requests.client_id`, `case_documents.matter_id`, `referrals.matter_id`; drops `case_documents.lawyer_id`. |
| `103` | teammate-e / teammate-a-dev | `103_drop_users_legacy_columns.sql` — contract part 3 of 4: drops the legacy `users` columns, the role/lawyer sync triggers and their indexes. |
| `104` | teammate-e / teammate-a-dev | `104_drop_slot_payment_columns.sql` — contract part 4 of 4: drops the five payment-rail columns from `lawyer_time_slots` (now only in `slot_payments`). |
| `105` | teammate-e / teammate-a-dev | `105_role_vocabulary_drop_super_admin.sql` — role vocabulary stage C (#364): every role CHECK accepts `host` alone. |
| `106` | landing-orgs | `106_host_branding_banner.sql` — `host_branding.banner_headline` (≤80 chars) and `banner_image_data_url` (png/jpeg/webp data URL) for the landing banner. |
| `107` | landing-orgs | Retired: dropped before merge, never reuse (applied on the shared dev DB). |
| `108` | landing-orgs | `108_watermark_receipt.sql` — `watermark_fetched_at`, `watermark_last_fetched_at`, `watermark_fetch_count` on `affidavit_screening_submissions`: when VD collected the watermarked copy. |
| `109` | host-organizations | `109_host_organizations.sql` — `host_organizations` registry (maintainer instance only): slug, name, origin URL, operator npub, relays, status, address-proof time, last directory entry. Replaces each Host signing its own kind-30778 entry with the maintainer key. `host_org_directory_state` is left in place, no longer written. |
| `110` | lost-key-reports | `110_lost_key_reports.sql` — `lost_key_reports`: a lawyer's lost-key report and its review (reinstate / move / decline). `105`–`109` are not recorded in this table. |
| `111` | henrik-dev (lawyer verification) | `111_lawyer_revocation_reason.sql` — `revoked_reason` / `revoked_note` / `revoked_at` on `lawyer_approval_requests`, backfilled from the `lawyer.verification_revoked` audit events and cleared by 092's trigger on a fresh approval; returned by the lawyer's own `GET /api/lawyer_verification/status` so the phone app can say why. 106 to 110 are taken (`landing-orgs`, `teammate-a-dev`, and `lost-key-reports` for `110_lost_key_reports.sql`, claimed on #253). |
| `112` | teammate-f-dev | `112_refresh_tokens_per_session.sql` — drops `refresh_tokens_unique` (one session per user) and keys sessions by `token_hash`, so a second browser or device no longer signs the first one out. |
| `113` | henrik-dev (Pro Bono outside the Philippines) | `113_account_country_probono_without_certificate.sql` — `users.country` (two-letter, chosen by the user through `GET`/`PUT /api/account/country`); on `screening_submissions`, `certificate_key` becomes nullable with `client_country`, `location_check` (`in_philippines`/`outside_philippines`/`not_checked`, worked out on the device) and `reason`. A CHECK keeps a Philippine request from being stored without a certificate. 112 is taken by `teammate-f-dev` (#376); claimed on #253. |
| `114` | teammate-a-dev-n4 (lawyer cards, #N4) | `114_lawyer_profile_geohash_years.sql` — `lawyer_profiles.geohash` (lowercase geohash characters, 1 to 12) and `lawyer_profiles.practicing_since` (year admitted to the bar, 1900 to 2100), both nullable. Returned by `GET /db_api/lawyers` as `geohash` and `years_of_practice` so the phone can sort "nearest" and show years without reading Nostr relays; saved by the profile page through `PUT /api/profile/practice_details` (a field left out keeps the stored value, `null` clears it). The city name is not stored: it stays in the lawyer's Nostr profile. 112 is taken by `teammate-f-dev` (#376) and 113 by `henrik-dev`. |
| `115` | henrik-dev (Pro Bono outside the Philippines) | `115_probono_code_counts_toward_limit.sql` — `pro_bono_codes.counts_toward_limit` (boolean, default true): a code given to a client outside the Philippines does not count toward the lawyer's yearly Pro Bono limit of 60. Every existing code counts. Additive only. |
| `116` | pagination | `116_audit_logs_category_occurred_index.sql` — index on `audit_logs (category, occurred_at DESC)` for Server Logs filtered by category, newest first; the handler now sends a plain `category = $1` so generic plans can use it. Additive only (the one-column category index becomes redundant, not dropped). |
| `117` | pagination | `117_lawyer_time_slots_client_index.sql` — index on `lawyer_time_slots (client_id, start_time, id)` for a client's own bookings: My Consultations' active list, its paged completed/cancelled history and `/summary`. Additive only. |
| `118` | pagination | `118_audit_logs_badge_request_index.sql` — partial index on `audit_logs ((details ->> 'lawyer_npub'), occurred_at DESC)` for badge-request events: the Host's Lawyer onboarding list looks up each lawyer's latest one to put pending badge requests first, and counts the waiting requests. Additive only. |
| `119` | app download | `119_app_download_links.sql`: table `app_download_links (id, ip_hash, issued_at)` plus an `issued_at` index, one row per signed link to the MoreInLaw Android APK on R2 storage, counted to cap 5 links per visitor and 1,000 per day. Additive only. |
| `120` | landing-orgs (org federation) | `120_org_federation.sql`: tables `federation_orgs` (each known organization's signed kind-30779 registration, address-proof and peer status), `org_verifications` (this Host's private verifications and notes), `peer_verification_lists` (signed lists cached from approved peers) and the `federation_state` singleton. Additive only. |
| `121` | dev2 | `121_host_branding_privacy_contact.sql` — `host_branding.privacy_org_name`, `privacy_org_address`, `privacy_contact_name`, `privacy_contact_email` (≤120/400/120/254 chars): operator details shown on the public Privacy Notice. |
| `122` | prod-repair | `122_lar_previously_approved_repair.sql` — repeats 082's `lawyer_approval_requests.previously_approved` column and latch backfill for a database that never ran 082: production was built from `prod-schema.sql`, which skipped 082, and 082 was archived before production could run it, so every lawyer approval returned 500. Applied by hand on the production VM on 2026-10-30; a no-op wherever the column exists. 082's `users` sync triggers are left out (103 dropped them). Additive only. |
| `123` | dev2 | `123_probono_no_monthly_client_limit.sql` — drops `pro_bono_monthly_usage.unique_user_month`: a client may redeem several pro bono codes in a month; a lawyer is capped at 10 unused codes by the paywall handler instead. 122 is claimed by `prod-repair` on `dev6`. |
| `124` | dev2 | `124_room_host_last_seen.sql` — `rooms.host_last_seen_at` (timestamptz, nullable): the lawyer app's last presence heartbeat; the client Dashboard shows "Join conference" while it is within 150 seconds. Additive only. |
| `125` | (another branch) | Taken, per the owner on 2026-11-05; not yet recorded here by its branch. |
| `126` | dev2 | `126_room_guest_links.sql` — `users_role_check` gains `guest` (full list rewritten); new `room_guest_links` (token hash, room, expiry, bound guest, last-seen ping, closed reason): a lawyer's one-person link into their video room. Additive only. |
| `127` | paywall | `127_onchain_cancelled_status.sql` — `btcpay_onchain_payments.watch_status` gains `cancelled`: a static-address request released before payment frees its amount at once. |
| `128` | dev5 | `128_host_branding_icon.sql` — `host_branding.logo_kind` (`image`/`icon`, NOT NULL, default `image`), `icon_bg_light`, `icon_bg_dark` (palette token or NULL): a Host's recolourable organisation icon and which brand colour it sits on in light and dark mode. Additive only. |
| `129` | dev5 | `129_host_branding_icon_ink.sql` — `host_branding.icon_ink_light`, `icon_ink_dark` (palette token or NULL): the colour a Host's icon is drawn in per theme, beside 128's tile colour. NULL means white or black by contrast. Additive only. |
| `130` | dev5 | `130_host_branding_icon_tile.sql` — `host_branding.icon_tile_bg` (palette token or NULL), `icon_tile_ink` (`light`/`dark` or NULL): the one logo shown outside the app, the icon on a palette tile in the light- or dark-surface icon colour. Replaces 128's `icon_bg_light`/`icon_bg_dark`, which stay unused until a later migration drops them. Additive only. |
| `131` | dev4 | Taken: `131_rejection_parts.sql` exists on `origin/dev4` (seen 2026-11-10); not yet recorded here by its branch. |
| `132` | dev4 | Taken: `132_chat_gates.sql` exists on `origin/dev4` (seen 2026-11-10); not yet recorded here by its branch. |
| `133` | dev6 | `133_live_app_events.sql` — function `notify_app_event` and `AFTER` row triggers on `lawyer_time_slots`, `booking_reschedule_requests`, `refund_requests`, `notifications`, `probono_requests`, `screening_submissions` and `referrals` that `pg_notify('app_events', …)` naming the affected users; the backend forwards them over SSE (`GET /api/events`) so booking screens and bells update live. Additive only. |

| `134` | dev7 | `134_refund_mark_paid.sql` — `btcpay_onchain_payments.paid_via` (`onchain`/`lightning`, backfilled `onchain` for watched rows); `refund_requests.refund_destination` (what the client pasted, unparsed); `rr_status_check` gains `needs_client_destination`, `awaiting_original_confirmation` (full list rewritten). The lawyer pays the refund and says it was sent, which settles it; the app does not verify these refunds. Additive only. |
| `135` | dev3 | `135_drop_host_org_directory_state.sql` — drops `host_org_directory_state` (070), retired by 109: nothing reads or writes it. Its seed row leaves `make-schema.py` and `make-prod-schema.sh`. |
| `136` | dev8 | `136_refund_chain_watch.sql` — `refund_requests` gains `destination_given_at`, `marked_paid_at`, `refund_watch_from_height`, `refund_txid`, `refund_received_sats`, `refund_confirmations`, `refund_confirmations_required`; `rr_status_check` gains `marked_paid`, `confirming` (full list rewritten); partial index `idx_refund_requests_chain_watch`. An on-chain hand-paid refund is followed on the chain by the paywall watcher and settles when it confirms. Additive only. |
| `137` | dev6 | `137_screening_form_downloaded_at.sql` — `screening_submissions.form_downloaded_at` (timestamptz, nullable): when a lawyer first saves an approved pro bono form's files, stamped by `POST /screening/submissions/{id}/downloaded` with `COALESCE(form_downloaded_at, NOW())` so a repeat save never resets it. Backs the attorney portal's top-bar expiry countdown (`ProBonoExpiryChip`), which also reads the real retention window from the new `GET /screening/submissions/retention` and hides entirely when the sweep is disabled. Additive only. |
| `138` | dev2 | `138_room_guest_sessions.sql` — new `room_guest_sessions` (one row per guest per shared link: `link_id`, `guest_user_id`, `guest_npub`, `last_seen_at`, `closed_at`, `closed_reason` `left`/`revoked`/`session_ended`; UNIQUE `(link_id, guest_npub)`), backfilled from open used links. A lawyer's guest link is now one link anyone can open, each guest knocking and admitted; the old single-guest columns on `room_guest_links` stay, unwritten, until a later migration drops them. Additive only. |
| `139` | dev7 | `139_refund_settle_on_mark_paid.sql` — data only: every `refund_requests` row on `marked_paid` or `confirming` becomes `settled` (`settled_at` from `marked_paid_at`). A hand-paid on-chain refund now closes when the lawyer says it was paid, and the paywall's refund watcher is removed. The two statuses and 136's watch columns stay for one deploy, then a later migration drops them. Idempotent. |
| `140` | dev7 | `140_lawyer_xbtpay_accounts.sql` — new `lawyer_xbtpay_accounts` (`lawyer_id` PK → `users`, `email`, `xbtpay_user_id`, `created_at`): one XBTPay login per lawyer, made by the paywall's `POST /xbtpay-account` ("Create my XBTPay account" in the Wallet tab). No password or set-password link is stored. Additive only. |
| `141` | dev5 | `141_host_branding_org_icon.sql` — `host_branding.org_icon_data_url` (text, nullable) and `org_icon_everywhere` (boolean NOT NULL DEFAULT false): a separate organization icon served as uploaded by `GET /host_branding/org_icon`, used in the organization list and, when the flag is on, across the instance. Additive only. |
| `142` | dev6 | `142_room_admissions_session_epoch.sql` — `room_admissions.session_epoch` (integer, nullable): the session an admission was given in. A session's documents, chat, files and video link now open only for the lawyer or someone admitted in the current session, not for a booking whose window is open (audit H-04). NULL rows never match and expire on their TTL. Additive only. |
| `143` | dev2 | `143_lawyer_claim_codes.sql` — new `lawyer_account_batches`, `provisioned_lawyer_accounts` (one row per Host-created lawyer: name, optional group and email, HMAC of a one-time claim code, expiry, `awaiting`/`claimed`/`revoked`, roll-conflict flag, whether the roll number came from the IBP card or was typed, IBP's name when it differs), `retired_lawyer_keys` (npubs replaced by "Change my key"), `account_badge_relay_deliveries` (what each relay answered per badge, retried per relay); `host_group_roster_state.dirty_since` for the roster debounce. Additive only. |
| `144` | dev7 | `144_bolt12_payments.sql` — `btcpay_onchain_payments` gains `bolt12_invoice` (text, nullable), `payment_hash` (text, nullable; 64 lowercase hex CHECK and unique partial index `btcpay_onchain_payments_payment_hash_key` when non-null) and `receipt_preimage` (text, nullable): stores direct BOLT12 Lightning offer invoices and verified payment receipts. Additive only. |
| `145` | dev7 | `145_lawyer_bridge.sql` — new `lawyer_bridge_settings` (`lawyer_id` PK → `lawyer_profiles`, `enabled`, `bridge_code_enc`, `recv_node_url`, `recv_tls_cert_sha256` (required unless the URL is an onion), `recv_invoice_macaroon_enc`, `last_health_check_at`, `updated_at`): a lawyer's own BTC Lightning → XBT Lightning bridge, reached with a quote-only bridge code, plus an invoice-only key for their receiving node. `btcpay_onchain_payments` gains `bridge_hold_invoice`, `bridge_xbt_invoice`, `bridge_incoming_msat`, `bridge_outgoing_msat`, `bridge_spread`, `bridge_cltv_delta`, `bridge_status` (CHECK quoted/funded/paid/expired/refunded/failed), `settled_at`; a bridge row (hold invoice set) must have `watch_status` NULL, a `payment_hash`, a `bridge_status` and `forwarded` TRUE; `paid_via` allows `bridge`; partial index `ix_btcpay_onchain_payments_bridge_open` (quoted + funded rows, the watcher's scan). Additive only. |
| `146` | dev6 | `146_audit_logs_firm_categories.sql`: widens `audit_logs_category_check` to accept firm-local categories matching `^x_[a-z0-9_]+$` alongside our 8 categories (up to the column's `varchar(20)` limit). Any future rewrite must keep the `x_` arm. Additive only. |
| `147` | dev5 | `147_calendar_sources.sql` — new `calendar_sources` (a lawyer's connected calendar link, encrypted, with fetch bookkeeping and the last error code) and `external_blocks` (the busy windows read from it, shown on the lawyer's calendar and refused by the booking pages). Additive only. |
| `148` | dev5 | `148_calendar_source_formats.sql` — `calendar_sources_kind_check` widened from `'ics'` to `'ics','csv','json'`: a connected calendar can be a CSV or JSON link (contract in `docs/calendar/calendar-feed-formats.md`). Additive only. |
| `149` | dev5 | `149_calendar_write_targets.sql` — new `calendar_write_targets` (a lawyer's authorised calendar that MoreInLaw writes its bookings into: encrypted credential, `state` active/paused/removing, `wanted_at`, run bookkeeping) and `calendar_written_events` (booking → event written, no FK on `booking_id`). Additive only. |
| `150` | dev5 | `150_calendar_source_owner.sql` — `calendar_sources.lawyer_id` now references `users(id)` instead of `lawyer_profiles(user_id)` (column name kept): a Host or paralegal can connect a calendar and see it in their Calendar tab. Idempotent, no data change. |
| `151` | dev7 | `151_payment_watcher.sql` — sweep F10 + wording round: `btcpay_onchain_payments.resolution` (text, CHECK booked/stray/dead, the XBTPay watcher's conclusion) with partial index `ix_btcpay_onchain_payments_xbtpay_open`; new `unmatched_payments` (lawyer_id → users, address, txid, vout, amount_sats, height, seen_at; UNIQUE (txid, vout)): static-address payments no request claimed; `refund_requests.rr_cancelled_by_check` also allows `'system'` (a refund for a stray payment); `lawyer_time_slots.lapsed_at` (timestamptz, set by the hold sweeper). Additive only. |

Next free number: **152**.

**Check the branches, not just this line.** The "next free number" above is only as fresh as
the last person to edit it, and `067`–`070` sat unrecorded here while they existed on
`teammate-a-dev`. Before claiming a number:

```bash
git fetch --all
for b in $(git branch -r | grep -v HEAD); do
  git ls-tree -r --name-only "$b" -- db/migrations/ | grep -oE '0[0-9]{2}_'
done | sort -Vu | tail -5
```

**`063` is absent from disk** — 062 jumps to 064. Either claimed on a branch that never merged
or dropped. Ask on #253 before reusing it; a number that reappears later collides silently.

### 059 — the decision behind it

The lawyer reviews pro-bono eligibility through **two** unrelated paths today:

| | `approval` (pro bono) | `screening_submissions` (indigency) |
|---|---|---|
| Requester | **no `client_id` at all** | `client_id` |
| Documents | `document1`, `document2` | `certificate_key` |
| AI | none | label, confidence, `processing_state` |
| Reviewer UI | `/admin/approvals` | `/lawyer/screening` |

**The constraint that decides the schema**: `screening_processor.rs` polls
`screening_submissions WHERE processing_state = 'queued'` and nothing else. Anything the new
form writes into `approval` is therefore never AI-screened, silently — the column simply stays
empty. If the uploaded picture must go through AI, the submission has to land in
`screening_submissions` or the worker must learn a second source.

`approval` also has no `client_id`, so a merged queue cannot show who submitted a pro-bono
request until that is added or the row moves.

**Decided 2026-09-01: the new form writes to `screening_submissions`.** 059 adds `form_data
jsonb` and nothing else — the uploaded file is singular, so `certificate_key` already carries
it, and "has a form" is exactly `form_data IS NOT NULL` rather than a `kind` column that could
disagree with the data. JSONB because the form's fields belong to the submission flow and will
churn while it is built; freezing them into DDL would put every field revision through a
migration and a cross-branch number claim.

**Still open, deliberately not in 059**: what happens to `approval`. Retiring or backfilling it
moves real rows and is its own decision, not a rider on a column addition.

**Related, worth checking before building**: `053_notifications.sql` is claimed by teammate-a-dev
on #253 and is not in any branch tree here. The lawyer notification bell added in `0b01f50`
polls `/db_api/lawyer_bookings` and `/db_api/approvals` directly rather than reading a
notifications table. If 053 lands, that hook should probably read it instead — worth
coordinating rather than discovering the overlap at merge.

Anyone adding a migration should check #253's comments first and post their own claim in the
established format before creating the file.

`053` is the standing proof of why: it is claimed on the issue and absent from every branch's
`db/migrations/`, so a dev who trusts `ls` will take it and collide.

## Super Admin vs Host

The product and UI call this role "Host" (see `CLAUDE.md`'s Host Dashboard section, the
`__tests__/hostdashboard/` test directory, and the shared dashboard shell), but the code
still says `super_admin` almost everywhere. That's not an oversight — it's deliberate for now,
and the rename is planned but deferred.

**Deferred, not abandoned, and why:** PR #243 modifies `superAdminSilentAuth.ts`. A rename would
`git mv` that file to `hostSilentAuth.ts`, which git typically resolves as a modify/delete
conflict — #243's change would be silently dropped rather than merged. #243 also touches
`global_auth.rs`, `super_admin_auth.rs`, `tech_admin_auth.rs`, `paralegal_auth.rs`, and
`user_invites.rs`, all of which this work also touched; those conflicts are ordinary line edits
and merge fine. The rename should land as its own mechanical commit once #243 merges.

> **Merge-conflict watch, updated by the Tech Admin removal work (issue #272 / AD-100):** that
> work **deletes** `tech_admin_auth.rs` outright and edits `global_auth.rs`,
> `super_admin_auth.rs`, `paralegal_auth.rs`, and `user_invites.rs` — the same four files #243
> touches. If #272's branch merges before #243, #243's edits to `tech_admin_auth.rs` become a
> modify/delete conflict (git will ask whether to keep or discard the file — discard it, the
> role is gone) and its edits to the other four files need re-review against the removal, not a
> blind rebase. Coordinate before merging either.

**Status (2026-10-01): the stored VALUE is being renamed in three stages; the identifier rename is still deferred.**
PR #243 merged on 2026-07-30, so it no longer blocks anything, and the plan for the *value* `super_admin` -> `host`
is staged so that nothing is ever stranded: stage A (migration 081 + `structs/roles.rs`) makes every check accept
BOTH names while still storing and minting `super_admin`; stage B flips what is stored and minted; stage C drops the
old name after the 30-day refresh-token window. Stage A is built so that stage B is only data plus one constant: every
comparison that used to be against the literal goes through `structs/roles.rs`, and a refresh re-mints the role instead of
copying it (details in the runbook). The "frozen wire values" list below therefore needs one amendment:
the `"super_admin"` literal in the database and the JWT *is* changing, deliberately, behind a compatibility window.
What stays frozen is the browser-side `AuthContextRole` / `accountInfo.super_admin` key, the `refresh_token_super_admin`
cookie name — the browser maps a received `host` onto its
existing key with `normalizeWireRole`. Runbook: `db/migrations/SHARED_DB_CATCHUP.md` ("migration 081").

**What the eventual rename covers:** ~64 user-visible strings ("Super Admin" → "Host" in page
headings, button labels, error messages) and ~286 identifiers/filenames — `SuperAdminMain.tsx` →
`HostMain.tsx`, the `SuperAdmin/` directory → `Host/`, `require_super_admin_role` →
`require_host_role`, `verify_super_admin_login` → `verify_host_login`, and so on, via `git mv` so
history follows.

**What it deliberately does NOT cover — these are frozen wire values, not naming choices:**

- The `"super_admin"` string literal itself, everywhere it appears in Rust, TypeScript, or SQL.
- `AuthContextRole`'s `super_admin` member and `ACCOUNT_INFO_KEYS.super_admin` in
  `src/components/Utils/AuthContext.ts` — the derived localStorage key `accountInfo.super_admin`
  already exists in every logged-in Host's browser. Renaming either silently orphans that
  session data.
- `users.is_super_admin`, the `role` claim in every issued JWT (`Claims.role`, `create_jwt`), and
  every `role IN ('super_admin', ...)` DB `CHECK` constraint (first introduced in migration
  `013_persona_tab_permissions.sql`).
- (Not frozen any more.) The URL prefixes were renamed to `/api/host/*` and `/host/*` once the role
  value had settled. `/superadmin/*` page URLs redirect to `/host/*` (`Routes/LegacyHostRedirect.tsx`);
  the `/api/superadmin/*` paths were not kept. Sub-paths that repeated "host" were shortened:
  `host_github_config` -> `github_config`, `host_branding` -> `branding`, `host_group` -> `organization`
  (URL only: the `host_group_roster_state` table and the Rust/TS names are unchanged).
- `TAB_ELIGIBILITY` in `structs/tab_permissions.rs` (Rust) and `tabCatalog.tsx` (frontend) — here
  `super_admin` is a *value* matched against DB rows and kept in sync by
  `tabEligibility.parity.test.ts`, not a label.

Changing any of the above would require a data migration (rewriting live rows and every issued
JWT's expected value) and would sign out every currently logged-in user, for no functional gain.
Each of these locations carries an inline comment pointing back to this section.

## Tech Admin role removal (issue #272 / AD-100, migration 045)

Removed the Tech Admin role, its self-registration/invite-onboarding tooling
(`tech_admin_onboarding.rs`, `tech_admin_auth.rs`), and the entire in-platform ticket board
(claim/unclaim/resolve/reassign/escalate/due-date, `TechAdminDashboard.tsx`,
`TicketDeadlineCalendar.tsx`, `ticket_sla_worker`). GitHub is now the only place a filed ticket
gets worked; a new background outbox worker (`services::github_issue_outbox` +
`services::github_issue`, the latter `git mv`'d from `services::escalation_deliverer`) files
every `support_tickets` row as a GitHub issue.

### Migration number: `045`

Claimed in issue #253's cross-branch registry (see the "Later allocation" section above for how
that registry works). At claim time `044` was already taken on another in-flight branch; this
branch's own highest number was `040`. Confirm the next free number there before reusing `045` —
`ls db/migrations/` is not authoritative.

### Account-conversion strategy

Every existing `tech_admin` account, unredeemed invite, and badge is **converted to `paralegal`**,
never deleted or deactivated — they keep a working Host Dashboard login, just without the removed
ticket-board tabs. This was a deliberate choice among three options (deactivate, convert, hard
delete); convert was picked because these are real staff who did nothing wrong — the *role*
became obsolete, not the person. `045_remove_tech_admin_role.sql`, in order: rewrites
`users.is_tech_admin` → `is_paralegal` (excluding `is_super_admin` rows, so the seeded Super
Admin/Head fixture doesn't pick up a spurious paralegal flag), rewrites `user_invites` /
`admin_persona_profiles` / `account_badges` / `support_tickets.reporter_role` the same way, *then*
narrows each CHECK constraint — data conversion always precedes the CHECK it feeds, since a
narrowed CHECK validates every existing row, not just new ones.

### Why `Claims.is_head` was safe to remove outright

Unlike most of this migration's DB-column removals, `Claims.is_head` (the JWT claim, not a DB
column) could be deleted from the struct entirely rather than left as a permanently-`false`
dead field. Two things made that safe to verify quickly: `Claims` derives plain `Deserialize`
with no `deny_unknown_fields`, so a token minted before this change that still carries
`"is_head": true` decodes fine — serde silently ignores the unknown key. And a repo-wide grep
for `.is_head` (not `.is_head_tech_admin`) turned up exactly two readers,
`tech_admin_onboarding::require_head_tech_admin` and `support_tickets::resolve_ticket`'s
Head-override branch — both deleted in this same change. No session breaks and nobody is forced
to log out; the only observable effect is that a legacy Head token stops conferring Head powers,
which is the point. `create_jwt_with_head` was folded back into `create_jwt` for the same reason.

### The `HISTORY_PROBES` knock-on

`account_lifecycle::HISTORY_PROBES` (see the "two-tier model" section above) previously included
`support_tickets.assignee_tech_admin_id`, `support_tickets.escalated_by_tech_admin_id`, and
`ticket_escalation_history.escalated_by_tech_admin_id` — all three dropped by 045 (the last one's
whole table is dropped). Removing them from `HISTORY_PROBES` without touching migration 022
(frozen history) required extending the drift-guard test's own `DELIBERATE_EXCLUSIONS` list
instead — exactly the escape hatch that test's doc comment already prescribes for "this SET NULL
FK is safe to stop probing," now with three real entries and a comment naming 045 as the reason.

### A CI-breaking bug this work found (and fixed) in its own migration

`045`'s reference implementation was first written as a single `BEGIN; … COMMIT;` transaction,
matching migration `022`'s style. Live-testing the full replay CI's `code-quality` job performs
(load `dump.sql`, then replay every `db/migrations/*.sql` on top, solely so `cargo sqlx prepare`
has a live schema) against a real `postgres:16` container surfaced a real bug: because `dump.sql`
already reflects `045`'s end state before the replay even starts, `045`'s own later statements
(a backfill `UPDATE` reading `escalation_reference_url`, already dropped) legitimately hit
`undefined_column` on replay — and because the whole migration was one transaction, that one
failure rolled back everything before it in the same file, including section A's `is_tech_admin`
drop. The replay-scratch schema `cargo sqlx prepare` type-checks against ended up silently still
carrying `users.is_tech_admin`. Fixed by **not** wrapping `045` in one transaction (each
statement commits independently, matching most other migrations' style — `022` is the outlier,
not the norm) and wrapping the one statement that can legitimately hit an already-dropped column
in a `DO $$ … EXCEPTION WHEN undefined_column THEN NULL; END $$;` guard. Re-verified against a
fresh `postgres:16` container after the fix: zero errors from `045`'s own replay, and the final
schema state matches `dump.sql` exactly. `022` itself still errors on replay for an analogous
reason (it references `support_tickets.assignee_tech_admin_id`, gone by the time it replays) —
that failure is harmless there specifically because `dump.sql`'s own mirror of `022` already
established everything the migration-file replay would have re-established, so nothing is
actually lost; it just means `022`'s replay is a confirmed no-op rather than confirmed useless.
