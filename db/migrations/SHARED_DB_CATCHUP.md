# Shared DB catch-up (local → shared LAN DB)

**Goal:** bring the shared team dev DB (`auto_admin@192.168.1.90:5432/auto_db`) up to the schema
that development has been running against locally, so every dev on `./scripts/switch-env.sh lan`
gets a working schema.

**Nothing new is added to the schema here.** The changes are already committed as migration files
(`db/migrations/008`–`014` + `webrtc/db/006_attorney_confirmed.sql`); they were simply never applied
to the shared DB. This doc is the runbook to apply that existing, idempotent set to shared.

## How the delta was determined

A live schema diff (`migra`) of local vs shared, cross-checked by probing the shared catalog
directly. Shared sits at ~migration 007 and was confirmed **missing**:

| Missing on shared | Provided by |
|---|---|
| `calendar_events` table (+ `event_type`) | `008_calendar_events.sql`, `009_calendar_event_type.sql` |
| `user_invites`, `admin_persona_profiles`, `users.is_paralegal` | `010_user_invites_and_paralegal.sql` |
| `support_tickets.due_date` | `011_ticket_due_date.sql` |
| `audit_logs` table | `012_audit_logs.sql` |
| `persona_tab_permissions` table **+ seed matrix** | `013_persona_tab_permissions.sql` |
| `support_tickets.severity`, `.diagnostic_context`, widened `reporter_role` check | `014_universal_escalation.sql` |
| `lawyer_time_slots.attorney_confirmed` | `webrtc/db/006_attorney_confirmed.sql` |

After applying this set to a throwaway clone of shared's schema, a re-diff against local showed
**no remaining real differences** — only the deliberate exclusions below (plus cosmetic
drop/re-add churn of two already-identical CHECK constraints, which is a no-op).

## Deliberately NOT applied (and why)

The schema diff also suggested three destructive/regressive changes that we intentionally **skip** —
do **not** run these against shared:

1. **`DROP TABLE split_payment_sessions`** (and its pkey/sequence) — dead table from the pre-dynamic
   -Lightning flow. It no longer exists locally, but on shared it still holds **19 real rows**.
   Leaving it is harmless (no current code path touches it); dropping it would destroy history.
2. **`ALTER TABLE lawyer_time_slots DROP COLUMN payment_session_id`** (+ its unique index) — same
   era; **8 non-null values** on shared. Unused by current code, left in place.
3. **`ALTER COLUMN affidavit_screening_submissions.lawyer_registry_website SET NOT NULL`** — this is
   a **stale-local regression**. The committed source of truth (`webrtc/db/affidavit_screening.sql`,
   commit `00fbaf5`) makes this column **nullable** on purpose ("registry website is now an
   independent profile field, not a required per-submission field"). Shared is already correct
   (nullable); the local DB is behind. Propagating NOT NULL would reintroduce the removed
   requirement — so it is excluded.

(Cleaning up items 1–2 is a separate, out-of-scope decision.)

## Apply procedure (operator, backup-gated)

Run from repo root, against the **shared** DB. `⚠️ 008 is destructive`: it moves
`unavailable`/`cancelled` rows out of `lawyer_time_slots` into `calendar_events` and **deletes** them
from the source (wrapped in a transaction; idempotent via a `NOT EXISTS` guard). The backup in step 1
is mandatory, not optional.

```bash
# Shared connection — take from webrtc/.env's "# LAN" line (never commit the password).
# Example shape (fill in the real password):
SHARED='postgresql://auto_admin:<PW>@192.168.1.90:5432/auto_db'

# 1. BACKUP shared first (schema + data). Keep this file until the team confirms shared is healthy.
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M).dump

# 2. Apply the catch-up set, in order. Each file is idempotent (safe to re-run).
for f in \
  db/migrations/archive/008_calendar_events.sql \
  db/migrations/archive/009_calendar_event_type.sql \
  db/migrations/archive/010_user_invites_and_paralegal.sql \
  db/migrations/archive/011_ticket_due_date.sql \
  db/migrations/archive/012_audit_logs.sql \
  db/migrations/archive/013_persona_tab_permissions.sql \
  db/migrations/archive/014_universal_escalation.sql \
  webrtc/db/006_attorney_confirmed.sql ; do
  echo ">> applying $f"
  psql "$SHARED" -v ON_ERROR_STOP=1 -f "$f" || { echo "FAILED at $f — stop, investigate, restore if needed"; break; }
done
```

Rollback if needed: `pg_restore --clean --if-exists -d "$SHARED" shared_auto_db_backup_*.dump`
(or restore into a fresh DB), since there is nothing to unwind against migration by migration.

The shared DB does contain a `_sqlx_migrations` table, but **do not read it as a record of what
has been applied.** It is a dead vestige of an abandoned `sqlx migrate` workflow: as of
2026-09-14 it stops at version 32, was last written 2026-08-05, and is missing rows even within
that range (18–22, 27, 29, 30) — against 64 migration files on disk up to `066`. It reports
`065` and `066` as unapplied when both are verifiably present. Since nothing maintains it,
renumbering a migration file stays safe file-rename churn. To check whether a migration landed,
query for the object it creates (see [Verification](#verification) below), never this table.

## Verification

```bash
# a. Objects now present on shared
psql "$SHARED" -c "select to_regclass('public.calendar_events'), to_regclass('public.user_invites'),
  to_regclass('public.audit_logs'), to_regclass('public.persona_tab_permissions');"
# b. 013 seed populated (expect 24 rows: 3 roles × 8 tab_keys)
psql "$SHARED" -c "select count(*) from public.persona_tab_permissions;"
# c. Backend boots clean against shared
./webrtc/scripts/switch-env.sh lan && (cd webrtc/src-rust && cargo run)   # no missing-relation errors at startup
# d. Smoke-test endpoints backed by the new tables (expect 200s, not 500s):
#    GET /api/audit_logs, GET /api/tab_permissions/me, POST /api/tickets
```

## Follow-on set (018–022)

This runbook was written for the 008–014 delta. Migrations **018–022** landed afterwards and are
**not** covered by the loop above; apply them in numeric order once shared is caught up:

```bash
for f in db/migrations/0{18,19,20,21,22}_*.sql ; do
  echo ">> applying $f"
  psql "$SHARED" -v ON_ERROR_STOP=1 -f "$f" || { echo "FAILED at $f — stop, investigate"; break; }
done
```

> **Numbering note:** these were originally cut as 015–019 directly off the 008–014 delta, but
> that range collided with migrations independently in flight on `ann-dev` (015) and `mupada-dev`
> (015, 016). This series was shifted up to 018–022 to clear both — see
> `webrtc/docs/Change-Code-docs.md` for the full branch-by-branch allocation and the still-open
> ann↔mupada collision at 015, which this repo does not resolve.

Two of these need a word of warning:

- **`021_tab_permissions_authoritative.sql`** flips `persona_tab_permissions` from sidebar-visibility
  data into a real authorization source and adds a `CHECK` constraint. It force-closes every pair
  outside the eligibility ceiling — a Host who had manually enabled `accounts` or `tab_permissions`
  for tech_admin/paralegal will see that setting reverted (by design).
- **`022_account_deletion_integrity.sql`** is **structural and partly destructive**. It rewrites
  every FK referencing `public.users` (11 of which previously defaulted to `NO ACTION`), relaxes
  three `NOT NULL` actor columns, and **deletes orphaned `refresh_tokens` rows** — those are
  sessions belonging to accounts that no longer exist, and they must go before the new FK can be
  validated. Anyone holding such a token is logged out. **Take the step-1 backup before running it.**

Verify 022 landed correctly — expect `0`, then `2`:

```bash
psql "$SHARED" -c "select count(*) from pg_constraint
  where contype='f' and confrelid='public.users'::regclass and confdeltype='a';"   -- NO ACTION leftovers
psql "$SHARED" -c "select count(*) from information_schema.columns
  where table_name='users' and column_name like 'deactivated%';"
```

## Follow-on: migration 045 (Tech Admin role removal, issue #272 / AD-100)

**`045_remove_tech_admin_role.sql` is destructive — take a fresh backup before applying it,**
even if step 1's backup from an earlier catch-up run is still around. It drops
`users.is_tech_admin`/`is_head_tech_admin`, the `tech_admin_submissions` and
`ticket_escalation_history` tables outright, and the entire ticket-board lifecycle on
`support_tickets` (`status`, `assignee_tech_admin_id`, `escalated_by_tech_admin_id`,
`escalation_*`, `resolution_notes`, `resolved_at`, `needs_attention`, `due_date`). Every existing
`tech_admin` account, invite, and badge is converted to `paralegal` first — nothing is deleted at
the account level, only the columns/tables the removed role and ticket board owned.

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre045.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/045_remove_tech_admin_role.sql
```

Verify: expect zero rows back from the first query (no `tech_admin` accounts survive
unconverted) and `paralegal` counts to have grown correspondingly.

```bash
psql "$SHARED" -c "select count(*) from information_schema.columns
  where table_name='users' and column_name='is_tech_admin';"   -- expect 0 (column gone)
psql "$SHARED" -c "select count(*) from public.users where is_paralegal;"
```

`cargo sqlx prepare` must be re-run after applying 045 — it drops and adds columns that
`query!`/`query_as!` call sites depend on.

## Follow-on: migrations 048/049 (Admin Calendar task assignment)

`048_calendar_events_task_assignment.sql` / `049_calendar_events_task_status_check.sql` add
`assignee_user_id`, `created_by_user_id` (backfilled `NOT NULL`), and `task_status` to
`calendar_events`, plus the widened `event_type` CHECK (adds `'task'`) and the task-status
CHECKs. **Any backend pointed at a DB missing these columns will 500 on every endpoint that
touches `calendar_events`** — including the pre-existing lawyer calendar endpoints
(`add_unavailable_slot`, `all_unavailable_slots`), not just the new `/db_api/admin/schedule/*`
routes, since `add_unavailable_slot`'s `INSERT` was updated to populate the new `NOT NULL`
`created_by_user_id` column. Non-destructive (additive columns, existing rows backfilled) but
apply both in order, same as any other pair here:

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre048.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/048_calendar_events_task_assignment.sql
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/049_calendar_events_task_status_check.sql
```

`cargo sqlx prepare` must be re-run after applying these against whatever DB `cargo sqlx
prepare` was last run against, if that DB is the one being caught up here — the repo's own
`.sqlx/` cache was already regenerated against a schema that includes 048/049, so this only
matters if you're re-preparing locally, not for shared DB application itself.

Verify:

```bash
psql "$SHARED" -c "select column_name from information_schema.columns
  where table_name='calendar_events' and column_name in
  ('assignee_user_id', 'created_by_user_id', 'task_status');"   -- expect 3 rows
```

## Follow-on: migrations 053/057 (client notifications)

`053_notifications.sql` creates the `notifications` table (backing the client notification bell);
`057_notification_types_drop_check.sql` then drops its `notif_type` CHECK constraint, because the
value set grew to six and every future type would otherwise need its own migration — see 057's
header for why that CHECK was a liability rather than a safety net (an unlisted value rolls back the
approval/booking it was attached to, since `create_notification` is not fire-and-forget).

Both are non-destructive: 053 is a new table, 057 only drops a constraint (a DROP validates
nothing, so it cannot fail on existing rows). Apply in order:

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre053.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/053_notifications.sql
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/057_notification_types_drop_check.sql
```

Note 053's own header says "LOCAL TEST DB ONLY FOR NOW" — that caveat is now lifted, since the
backend/frontend plumbing it was waiting on has shipped.

`cargo sqlx prepare` must be re-run after applying these if this is the DB you prepare against:
`decline_booking` gained a `RETURNING client_id` and `add_booked_slot`'s lawyer probe gained `npub`.

Verify:

```bash
psql "$SHARED" -c "\d public.notifications"   -- expect the table, and NO notif_type CHECK
```

## Follow-on: migrations 068/069 (host group roster + Nostr badge outbox)

`068_host_group_roster_state.sql` creates `public.host_group_roster_state` (a singleton
bookkeeping table, seeded with its one `id = 1` row); `069_account_badges_nostr_outbox.sql` adds
the `account_badges.nostr_delivery_status`/`_attempts`/`_last_attempt_at`/`_next_attempt_at`/
`_last_error` columns backing the new Nostr badge outbox worker
(`services::nostr_badge_outbox`). Both were missing on shared even though shared was otherwise
caught up through 067 (its `nip58_*` columns were already present) — without them, `cargo check`
against shared fails with "relation does not exist" / "column does not exist" errors in
`nostr_roster.rs`, `api/host_group_roster.rs`, `nostr_badge.rs`, and `nostr_badge_outbox.rs`
(cascading into "type annotations needed" on the affected `query_as!` calls). No source-code
change was needed — only the schema catch-up.

Both are **additive and non-destructive** (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT
EXISTS`, a guarded `ADD CONSTRAINT`, and a backfill `UPDATE` that only touches badges that
already had `nostr_event_id` set) — no rows are dropped or altered destructively, unlike
022/045.

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre068.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/068_host_group_roster_state.sql
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/069_account_badges_nostr_outbox.sql
```

`cargo sqlx prepare` must be re-run after applying these — the queries in `nostr_badge.rs` /
`nostr_badge_outbox.rs` / `nostr_roster.rs` / `api/host_group_roster.rs` depend on the new
table/columns.

Verify:

```bash
psql "$SHARED" -c "select to_regclass('public.host_group_roster_state');"
psql "$SHARED" -c "select count(*) from public.host_group_roster_state;"  -- expect 1 (singleton seed row)
psql "$SHARED" -c "select column_name from information_schema.columns
  where table_name='account_badges' and (column_name like 'nostr_delivery%'
  or column_name like 'nostr_%_at' or column_name = 'nostr_last_error') order by column_name;"
  -- expect 5 rows: nostr_delivery_attempts, nostr_delivery_status, nostr_last_attempt_at,
  -- nostr_last_error, nostr_next_attempt_at
```

## Notes

- **`.sqlx/` needs no regeneration** *for the 008–014 set*. The offline cache was built against the
  local DB, which already has this schema, so `SQLX_OFFLINE=true cargo check` continues to pass.
  (No queries changed there.) **022 is different** — it changes column nullability that
  `query_as`/`query!` call sites depend on, so `cargo sqlx prepare` must be re-run after applying it.
- **`webrtc/db/dump.sql` (CI seed) is a separate task.** Per `webrtc/db/INSTRUCTIONS.md`, refresh it by
  re-`pg_dump`-ing shared *after* this catch-up, if/when the CI seed needs to reflect the new tables.
- **`webrtc/db/006_attorney_confirmed.sql`** lives in the secondary `webrtc/db/` set rather than the
  canonical `db/migrations/` series — a pre-existing inconsistency, left as-is per scope. It is still
  the source of truth for `lawyer_time_slots.attorney_confirmed`.

## Follow-on: migrations 059/064/065/066 — APPLIED 2026-09-11

Shared was at ~062 and missing four things, which left three features dead against it:

| Migration | What was broken without it |
|---|---|
| `059_screening_submission_form_data.sql` | `api/screening.rs`'s `SUBMISSION_COLUMNS` selects `s.form_data`, so **every screening endpoint 500'd** — `column s.form_data does not exist`. |
| `064_counsel_referrals.sql` | `/api/referrals` 500'd — `relation "referrals" does not exist`. Invisible in the UI because `useLawyerNotifications` uses `Promise.allSettled`. |
| `065_audit_log_session_and_attachment_categories.sql` | `audit_logs.category` CHECK lacked `attachment`, and `log_event` is fire-and-forget, so every chat-attachment audit event was **silently discarded**. |
| `066_session_documents.sql` | Consultation document upload 500'd on INSERT. |

All four are additive (`ADD COLUMN IF NOT EXISTS` / `CREATE TABLE IF NOT EXISTS`) and safe to
re-run. Applied in `sort -V` order, verified after: the three failing queries above now succeed.

**Before applying 065, check the live data.** It drops and re-adds the CHECK with a full literal
list, so it fails if any stored category falls outside it. At apply time shared held only
`auth` (138), `account_admin` (114), `badge` (7), `session` (5) — all covered. Re-check rather
than assume; this constraint has been broken three times already.

```sql
-- pre-flight
SELECT category, count(*) FROM audit_logs GROUP BY 1 ORDER BY 2 DESC;
-- the constraint as it stood before 065, should it need restoring by hand
CHECK (category IN ('auth','account_admin','ticket','sla','badge','session','other'))
```

**Nothing applies these automatically.** The backend has no `sqlx::migrate!`, CI replays
`db/migrations/` only onto its own throwaway Postgres, and compose mounts `dump.sql` into fresh
containers only. Merging a PR never touches shared — it is manual, every time.

## Follow-on: migrations 070–074 (not verified against shared)

Nothing below has been checked against or applied to shared; confirm what shared has first
(`\dt`, `\d+ users` — never the `_sqlx_migrations` table, see `CLAUDE.md`). Apply in order.

| Migration | What it does | Safe for shared? |
|---|---|---|
| `070_host_org_directory_state.sql` | Creates the singleton `host_org_directory_state` (kind-30778 bookkeeping), seeded with its `id = 1` row. Was missing from this runbook. | Additive. |
| `071_host_branding.sql` | Creates the singleton `host_branding` (white-label name / colours / logo), seeded all-NULL so the app renders as before. | Additive. |
| `072_user_guided_tour.sql` | Adds `users.tours_completed text[]` and **backfills every existing user as having seen every tour**, so only accounts created afterwards get the guided tour. `api/account_tour.rs` reads it through a runtime `sqlx::query_scalar`, so without the column the tour endpoints return a database error (the compiler will not warn you). | Additive column; the backfill rewrites that one column on every `users` row. |
| `073_lawyer_fks_and_badge_backfill.sql` | Copies `lawyer_badges` rows that never reached `account_badges` (three approved lawyers at time of writing), adds `lawyer_id` FKs on `invoices` / `btcpay_onchain_payments` / `tickets` (`NOT VALID` then validated; orphans are reported, never deleted), and indexes the badge outbox poll. | **Yes** — additive. The restored badges have no `nostr_event_id`, so the outbox worker will publish them to relays once the backend runs. |
| `074_drop_legacy_tables.sql` | Drops `lawyer_badges`, `split_payment_sessions` and `lawyer_time_slots.payment_session_id`. | **No — withheld from shared**, same reasoning as "Deliberately NOT applied" above: 19 real rows in `split_payment_sessions`, 8 values in `payment_session_id`. The deploy VM applies it automatically (after a `pg_dump`). Refuses to run if any `lawyer_badges` row lacks an `account_badges` row, so it cannot be applied before 073. |

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre073.dump
for f in db/migrations/0{70,71,72,73}_*.sql ; do psql "$SHARED" -v ON_ERROR_STOP=1 -f "$f"; done
# 074 intentionally not in the loop
```

Verify:

```bash
psql "$SHARED" -c "select to_regclass('public.host_branding'), to_regclass('public.host_org_directory_state');"
psql "$SHARED" -c "select count(*) from lawyer_badges lb where not exists
  (select 1 from account_badges ab where ab.npub = lb.npub);"   -- expect 0 after 073
psql "$SHARED" -c "select conname, convalidated from pg_constraint
  where conname in ('invoices_lawyer_id_fkey','btcpay_onchain_payments_lawyer_id_fkey','tickets_lawyer_id_fkey');"
  -- expect 3 rows; convalidated = f means orphans exist (073 printed a NOTICE naming the table)
```

`cargo sqlx prepare` needs no re-run for 073/074: no `query!` macro touches the changed objects.

## Follow-on: migration 075 (practice_areas + platform_payment_config) — apply BEFORE running new code

`075_practice_areas_and_platform_payment_config.sql` is **additive and safe for shared**, but unlike
most catch-ups the code depends on it hard. Run the new backend or paywall against a shared DB
that does not have it yet and:

- `GET /db_api/lawyers` **500s** (`relation "practice_areas" does not exist`) — that is the client
  home page's lawyer list, plus the lawyer search and the Counsel directory;
- `GET /db_api/user` fails for the same reason, so a lawyer's profile settings page breaks;
- **invoice creation fails** — the paywall no longer writes `invoices.platform_wallet`, which is still
  `NOT NULL` until 075 relaxes it, so every Lightning booking returns "Failed to store invoice".

What it does: creates and seeds `practice_areas` (the original eight areas, plus any legacy value a
lawyer already holds); adds `lawyer_practice_areas.practice_area_id` (backfilled by name, FK
`ON DELETE RESTRICT`, unique per lawyer); creates the `platform_payment_config` singleton, seeded
from the most recent invoice's wallet; and makes `invoices.platform_wallet` and
`lawyer_practice_areas.practice_area` nullable. **Nothing is dropped** — those two old columns stay
until a later contract migration, so an older image rolled back onto this schema still runs.

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre075.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/075_practice_areas_and_platform_payment_config.sql
```

`cargo sqlx prepare` must be re-run afterwards if shared is the DB you prepare against: the
practice-area queries in `database_admin.rs` and `database_query.rs` changed.

Verify:

```bash
psql "$SHARED" -c "select count(*) from practice_areas;"            -- expect 8 (more only if lawyers held other values)
psql "$SHARED" -c "select count(*) from lawyer_practice_areas where practice_area_id is null;"   -- expect 0
psql "$SHARED" -c "select platform_wallet from platform_payment_config;"   -- a row, if any invoice existed; else the paywall writes it on boot
psql "$SHARED" -c "select is_nullable from information_schema.columns
  where table_name='invoices' and column_name='platform_wallet';"    -- expect YES
```

## Follow-on: migration 076 (matters + the case entity) — apply BEFORE running new code

`076_matters_and_case_entity.sql` is **additive and safe for shared** (nothing is dropped or
emptied), but the new backend depends on it hard. Run the new backend against a shared DB that
does not have it yet and:

- **`GET /db_api/lawyer_bookings` 500s** (`column s.matter_id does not exist`) — that is the
  lawyer's Home tab and calendar, not just the Clients tab;
- `GET /api/matters`, every `/api/referrals` route, `GET /db_api/approvals`,
  `POST /db_api/approvals/:id/approve|reject`, `POST /db_api/pro_bono_store` and `GET /db_api/data`
  fail with `relation ... does not exist`, because they now name `matters` / `probono_requests` /
  `case_documents`.

What it does: creates `matters` and backfills **one matter per (lawyer, client) pair that has a
booked slot** (titled `Consultation matter`) — the same set the Clients tab used to derive in the
browser, so the count of matters equals the count of distinct booked pairs; adds
`lawyer_time_slots.matter_id` and a trigger (`trg_booking_attach_matter`) that attaches every slot
that becomes `booked` to the client's open matter with that lawyer, or opens one; **renames**
`approval` → `probono_requests` and `tickets` → `case_documents`, leaving a **view under each old
name** so an older image keeps working; and adds `referrals.matter_id`, backfilled from each
referral's booking.

Renames are the part to be deliberate about on a shared DB: anything **outside this repo** that
queries `approval` or `tickets` directly (a BI tool, a saved query, a cron job) keeps working
through the views for selects, inserts and updates, but the views are dropped by the later
contract migration. The views expose only the old columns.

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre076.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/076_matters_and_case_entity.sql
```

`cargo sqlx prepare` must be re-run afterwards if shared is the DB you prepare against.

Verify:

```bash
psql "$SHARED" -c "select count(*) from matters;"
psql "$SHARED" -c "select count(*) from (select distinct lawyer_id, client_id from lawyer_time_slots
  where status='booked' and client_id is not null) t;"               -- expect the same number as above
psql "$SHARED" -c "select count(*) from lawyer_time_slots where status='booked'
  and client_id is not null and matter_id is null;"                   -- expect 0
psql "$SHARED" -c "select relname, relkind from pg_class where relname in
  ('approval','probono_requests','tickets','case_documents') order by 1;"
  -- expect approval=v, case_documents=r, probono_requests=r, tickets=v
```

### Applied to shared 2026-10-01: 072, 073, 074, 075, 076

070 and 071 were already present. Backed up first (`pg_dump -Fc`, kept outside the repo), then applied
in order with `ON_ERROR_STOP=1`. Results:

- **072**: `users.tours_completed` added, 135 existing users backfilled as having seen every tour.
- **073**: the `lawyer_badges` backfill was a no-op (nothing unmatched any more). All three `lawyer_id`
  foreign keys are validated. Two were first left `NOT VALID` by orphan rows; those 4 test rows
  (2 `btcpay_onchain_payments`, 2 `case_documents`) were deleted and the constraints validated.
- **074**: applied by decision, after archiving. It dropped `lawyer_badges` (14 rows, all already in
  `account_badges`), `split_payment_sessions` (19 rows, 2026-06-30..07-03, retired two-invoice flow) and
  `lawyer_time_slots.payment_session_id` (7 slots 180,181,183-187 pointed at sessions; those 7 bookings
  have no other payment record). Archived as CSV outside the repo, plus the pre-074 full dump.
  **This overrides the earlier "deliberately NOT applied" note for these objects.**
- **075**: 8 `practice_areas` seeded, no lawyer left without a `practice_area_id`.
- **076**: `approval`/`tickets` are now views over `probono_requests`/`case_documents`. 20 matters created.

**The 076 verify query's "expect the same count" does not hold on shared, and that is fine.** It reports
20 matters against 27 booked (lawyer, client) pairs, and 40 booked slots with no `matter_id`. All 40
point at a client id that no longer exists in `users` (`lawyer_time_slots` has no foreign keys), and the
backfill joins `users` on both ids on purpose. Pairs where both users exist: 20 = 20 matters, and 0
slots with both users present lack a matter.

## Follow-on: migration 077 (users.role) — APPLIED 2026-10-01

`077_users_role_column.sql` is the **expand** half of retiring `users.is_lawyer` / `is_paralegal` /
`is_super_admin`. Additive and safe for shared: it adds `users.role` (CHECK `client`/`lawyer`/
`paralegal`/`super_admin`, the current wire vocabulary — `super_admin`, not `host`), backfills it with
`resolve_role`'s precedence (`super_admin > paralegal > lawyer > client`), and installs
`trg_users_sync_role`, a two-way trigger that keeps the booleans and `role` agreeing. Nothing is dropped.

Because of that trigger **an older backend image keeps working against this schema**: writing only the
flags derives `role` from them, and writing `role` derives the flags. The new backend, on the other
hand, selects `role` and fails with `column "role" does not exist` against a DB without 077 — apply it
before running the new code, same as 075/076.

**Applied to shared 2026-10-01** after a `pg_dump -Fc`. Result: 71 client, 58 lawyer, 4 paralegal, 2 super_admin
(= 135 users), 0 rows where a flag disagrees with `role`, trigger enabled, `users_role_check` present.
The compile check and `sqlx prepare --check` both pass against shared afterwards.

Data note, checked on shared 2026-10-01: exactly 3 accounts hold more than one flag, all `test-cleanup-*`
fixtures from May 2026 with no slots, matters, badges or affidavits (ids 456, 458, 462). They collapse
by precedence and the secondary flag is cleared; the migration prints a NOTICE with the count.

Behaviour that changes with the new code (not with the SQL): a paralegal or Host who applies as a lawyer
(`POST /api/signup` with `is_lawyer`, or `POST /api/user_promote`), or who redeems a paralegal invite
from a lawyer account, now gets **409 `ROLE_CONFLICT`** instead of having a second flag ORed on. Only a
client can become a lawyer or paralegal.

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre077.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/077_users_role_column.sql
```

`cargo sqlx prepare` must be re-run afterwards (already done against a scratch DB carrying 077; re-run if
shared is the DB you prepare against).

Verify:

```bash
psql "$SHARED" -c "select role, count(*) from users group by 1 order by 2 desc;"
  -- expect client/lawyer/paralegal/super_admin, summing to the user count
psql "$SHARED" -c "select count(*) from users where
  (role='lawyer')<>is_lawyer or (role='paralegal')<>is_paralegal or (role='super_admin')<>is_super_admin;"  -- expect 0
psql "$SHARED" -c "select tgname, tgenabled from pg_trigger where tgname='trg_users_sync_role';"
```

**Contract migration (078) is deliberately not in `db/migrations/` yet.** It drops the trigger and the
three booleans and rebuilds `uq_users_lawyer_approved` against `role = 'lawyer'`. The deploy VM applies
every file in that folder on merge to `main`, so shipping 078 alongside 077 would drop the columns an
older, rollbackable image still reads. Land it in a later deploy, after the 077 code has been live and
no rollback to a pre-077 image is wanted. Until then the API keeps emitting derived `is_lawyer` /
`is_super_admin` booleans next to `role`.

## Follow-on: migration 078 (lawyer_profiles + lawyer_payment_methods) — APPLIED 2026-10-01

`078_lawyer_profiles_and_payment_methods.sql` is **phase 5a** (expand half). It moves the fee, the pro
bono limit and the six wallet columns off `users` into `lawyer_profiles` / `lawyer_payment_methods`,
re-points nine `lawyer_id` foreign keys at `lawyer_profiles(user_id)`, and updates 076's booking trigger
to check `lawyer_profiles` instead of `users`. The five approval columns are phase 5b (079), not here.
Nothing is dropped.

**Applied to shared 2026-10-01** after a `pg_dump -Fc`. Result: 58 `lawyer_profiles` rows (= 58 lawyers), 4
`lawyer_payment_methods` rows, 0 mismatches between the old `users` columns and the new tables, all nine
foreign keys validated (`matters` RESTRICT, the rest CASCADE), no old `lawyer_id -> users` foreign keys left
on those nine tables, the three sync triggers present. The compile check and `sqlx prepare --check` pass
against shared afterwards.

**Apply BEFORE running the new backend or paywall.** Without it they fail with `relation
"lawyer_profiles" does not exist`: `GET /db_api/user`, `/db_api/users`, `PATCH /db_api/user/payment_settings`,
login (`get_or_create_user`) and every paywall invoice, on-chain and pro bono route. The reverse is safe:
an older image keeps working after 078, because two-way triggers mirror writes between the old `users`
columns and the new tables (guarded with `pg_trigger_depth() = 0`, so they cannot recurse).

Checked on shared 2026-10-01 before writing it: every `lawyer_id` in all nine tables belongs to a
`role = 'lawyer'` account (0 violations), so all nine foreign keys should validate. 58 lawyers get a
profile row; `lawyer_payment_methods` is lazy, so only the lawyers who configured something (3 with a
BTCPay store, 2 on-chain, 1 NWC, 1 bolt12) get one. Clients, paralegals and the Host get no rows —
their meaningless `consultation_fee_sats = 1000` / `probono_annual_limit = 60` stay on `users` until the
contract migration and are no longer read.

Behaviour that changes with the new code: reading the pro bono limit for an id that is not a lawyer used to
return the default 60 and now answers "Lawyer not found"; and `consultation_fee_sats` / `onchain_address`
in `UserInfo` are NULL for non-lawyers (they were 1000 / NULL). Neither is reachable through the UI.

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre078.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/078_lawyer_profiles_and_payment_methods.sql
```

`cargo sqlx prepare` must be re-run afterwards if shared is the DB you prepare against (already done
against a scratch DB carrying 078).

Verify:

```bash
psql "$SHARED" -c "select (select count(*) from lawyer_profiles) profiles, (select count(*) from users where role='lawyer') lawyers;"   -- equal
psql "$SHARED" -c "select count(*) from users u join lawyer_payment_methods p on p.user_id=u.id where
  (u.onchain_address,u.btcpay_url,u.btcpay_store_id,u.btcpay_api_key_enc,u.nwc_connection_enc,u.bolt12_offer)
  is distinct from (p.onchain_address,p.btcpay_url,p.btcpay_store_id,p.btcpay_api_key_enc,p.nwc_connection_enc,p.bolt12_offer);"  -- expect 0
psql "$SHARED" -c "select conrelid::regclass, conname, convalidated from pg_constraint
  where contype='f' and confrelid='public.lawyer_profiles'::regclass and conname like '%lawyer_profile_fkey' order by 1;"
  -- expect 9 rows, all convalidated = t
psql "$SHARED" -c "select tgname from pg_trigger where tgname like 'trg_%sync%' and not tgisinternal order by 1;"  -- 4 rows: these 3 plus 077's trg_users_sync_role
```

**The contract migration is deliberately not in `db/migrations/` yet** (same reasoning as 077): dropping the
old `users` columns would break a rollback to a pre-078 image. It drops the three sync triggers above and the
eight old columns together, and must follow 079's.

## Follow-on: migration 079 (lawyer_approval_requests) — APPLIED 2026-10-01

`079_lawyer_approval_requests.sql` is **phase 5b** (expand half): it moves `approval_status`,
`rejection_feedback`, `reviewed_at` and `live_check_photo` off `users` into `lawyer_approval_requests`
(one row per lawyer, `UNIQUE (user_id)`), and adds the view `account_approval`. **`previously_approved` stays
on `users`** on purpose (the inactive-lawyer cleanup reads it; 66 clients already carry it as true, so a
client promoted to lawyer later stays exempt, exactly as today). Nothing is dropped. **Requires 078** — the
new table's foreign key points at `lawyer_profiles`.

**Applied to shared 2026-10-01** after a `pg_dump -Fc`. Result: 58 `lawyer_approval_requests` rows (= 58 lawyers;
34 approved / 20 pending / 4 rejected), 0 mismatches against the old `users` columns, `account_approval` has 135
rows for 135 users (the 3 fixtures that read `pending` on `users` now read `approved`), both triggers present, 9
selfies carried over. The compile check and `sqlx prepare --check` pass against shared afterwards.

**Apply BEFORE running the new backend.** Without it the new code fails with `relation
"lawyer_approval_requests" does not exist` / `"account_approval"` on every login, token refresh,
`GET /db_api/user`, the Super Admin lawyer queue, approve/reject, the lawyers directory, referrals and the
cleanup worker. The reverse is safe: an older image keeps working, because the sync trigger from 078 is
extended and a second one mirrors the new table back to `users`, both guarded with `pg_trigger_depth() = 0`.

Behaviour that changes with the new code:
- **Paralegals are no longer gated on approval at login.** The old `pending` (200, no token) and `rejected`
  (403) paths could not be reached by any real account — invites create paralegals `approved`, and the only
  writers of `pending` are lawyer-only. On shared, 2 paralegals and 1 Host read `pending` today; all three
  are `test-cleanup-*` fixtures (ids 456, 458, 462) and will simply be able to log in.
- The paralegal roster, calendar-task assignee check and paralegal resource list no longer filter on
  `approval_status`, for the same reason.
- A lawyer can only be created together with their approval request (one transaction). Fail-closed: a lawyer
  whose request row is missing reads `pending`, never `approved`, and is not a candidate for the cleanup
  worker's deletion.

Checked on shared 2026-10-01 before writing it: 58 lawyers, each with a `lawyer_profiles` row (the new table's
foreign key target); 34 approved, 20 pending, 4 rejected.

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre079.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/079_lawyer_approval_requests.sql
```

`cargo sqlx prepare` must be re-run afterwards if shared is the DB you prepare against (already done against a
scratch DB carrying 079).

Verify:

```bash
psql "$SHARED" -c "select (select count(*) from lawyer_approval_requests) requests, (select count(*) from users where role='lawyer') lawyers;"  -- equal
psql "$SHARED" -c "select approval_status, count(*) from lawyer_approval_requests group by 1 order by 1;"   -- 34 approved / 20 pending / 4 rejected
psql "$SHARED" -c "select count(*) from users u join lawyer_approval_requests r on r.user_id=u.id where
  (u.approval_status,u.rejection_feedback,u.reviewed_at,u.live_check_photo)
  is distinct from (r.approval_status,r.rejection_feedback,r.reviewed_at,r.live_check_photo);"   -- expect 0
psql "$SHARED" -c "select (select count(*) from account_approval) view_rows, (select count(*) from users) users;"  -- equal
psql "$SHARED" -c "select tgname from pg_trigger where tgname in ('trg_users_sync_lawyer_tables','trg_lawyer_approval_requests_sync_users') and not tgisinternal;"  -- 2 rows
```

**The contract migration is deliberately not in `db/migrations/` yet** (same reasoning as 077/078). It must
drop, together: the five sync triggers (077's `trg_users_sync_role`; 078's `trg_users_sync_lawyer_tables`
— which 079 extends in place — `trg_lawyer_profiles_sync_users` and `trg_lawyer_payment_methods_sync_users`;
and 079's `trg_lawyer_approval_requests_sync_users`), the eight 078 columns, the four 079 columns, the
three role booleans, `uq_users_lawyer_approved` (redundant: `npub` is already unique) and
`idx_users_lawyer_cleanup_scan_v2` (rebuild the cleanup scan index against `lawyer_approval_requests`). The
new code must not write any of the old columns by then — today it already doesn't.

## Follow-on: migration 080 (slot_payments) — APPLIED 2026-10-01

`080_slot_payments.sql` is **phase 6** (expand half). It moves the five payment-rail columns —
`payment_tier`, `lightning_payment_hash`, `payment_proof_key`, `invoice_id`, `onchain_payment_id` — off
`lawyer_time_slots` into `slot_payments` (PK `slot_id`, `ON DELETE CASCADE`, the two partial unique indexes
moved across, plus an index on `payment_proof_key` for the document-access lookup). Nothing is dropped.
Additive and safe for shared. **Requires nothing from 078/079**; it only touches `lawyer_time_slots`.

**Applied to shared 2026-10-01** after a `pg_dump -Fc`. Result: 26 `slot_payments` rows (= the 26 slots that carried
any payment data), 0 mismatches against the old columns, the five tier counts identical to before (`external_zap_only`
12, `lud21_direct` 5, `lawyer_onchain_fallback` 4, `nip57_zap_verify` 4, `lud16_manual_confirm` 1), both triggers
and all four indexes present, 279 slots (171 booked) unchanged. The compile check and `sqlx prepare --check` pass
against shared afterwards. (The backup step took several minutes that time — `pg_dump` was just slow, with no
lock waits — so give it room rather than re-running the migration.)

**Apply BEFORE running the new backend.** Without it the new code fails with `relation "slot_payments" does not
exist` on every slot listing (`/db_api/lawyer_bookings`, `/my_bookings`, `/get_my_bookings/{id}`,
`/lawyer_unavailable_slots`), on `add_booked_slot`, on cancel/decline (the refund check) and on payment-proof
downloads. The reverse is safe: an older image keeps working, because triggers mirror writes between the old
columns and the new table in both directions (guarded with `pg_trigger_depth() = 0`).

The paywall crate is **not** affected: its `payment_tier` / `invoice_id` belong to the `invoices` table, a
different column with the same name. The plan estimated ~230 references and ~97 in the paywall; the real
footprint is six slot `SELECT`s, the refund check, one lookup and the two statements in `add_booked_slot`, all
compile-checked.

Behaviour that changes with the new code:
- **`GET /db_api/lawyer_unavailable_slots/{lawyer_id}` is unauthenticated and used to return every booked slot's
  `payment_proof_key`, `lightning_payment_hash` and `payment_tier`.** It now returns those three as null (same JSON
  shape). Nothing in the frontend reads them from that endpoint; they remain available to the booking's own
  lawyer and client through the authenticated endpoints.
- A booking's slot write and its payment record are separate statements in one transaction. A reused invoice still
  fails the whole booking with 409 (`ux_slot_payments_invoice_id`).

Checked on shared 2026-10-01 before writing it: 26 of 279 slots carry any payment data (booked 12, cancelled 14);
tiers `external_zap_only` 12, `lud21_direct` 5, `lawyer_onchain_fallback` 4, `nip57_zap_verify` 4,
`lud16_manual_confirm` 1; no foreign keys or CHECKs on the five columns.

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre080.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/080_slot_payments.sql
```

`cargo sqlx prepare` must be re-run afterwards if shared is the DB you prepare against (already done against a
scratch DB carrying 080).

Verify:

```bash
psql "$SHARED" -c "select count(*) from slot_payments;"      -- expect 26
psql "$SHARED" -c "select count(*) from lawyer_time_slots where payment_tier is not null or lightning_payment_hash is not null
  or payment_proof_key is not null or invoice_id is not null or onchain_payment_id is not null;"      -- expect the same number
psql "$SHARED" -c "select count(*) from lawyer_time_slots s join slot_payments p on p.slot_id=s.id where
  (s.payment_tier,s.lightning_payment_hash,s.payment_proof_key,s.invoice_id,s.onchain_payment_id)
  is distinct from (p.payment_tier,p.lightning_payment_hash,p.payment_proof_key,p.invoice_id,p.onchain_payment_id);"  -- expect 0
psql "$SHARED" -c "select tgname from pg_trigger where tgname like '%slot_payments%' and not tgisinternal order by 1;"   -- 2 rows
psql "$SHARED" -c "select indexname from pg_indexes where tablename='slot_payments' order by 1;"   -- pkey + 2 unique + proof_key
```

**The contract migration is deliberately not in `db/migrations/` yet.** It must drop the two triggers above, the
five old columns, and `ux_lawyer_time_slots_invoice_id` / `ux_lawyer_time_slots_onchain_payment_id`; the new code
never writes any of them.

## Follow-on: migration 081 (role vocabulary, STAGE A of 3) — APPLIED 2026-10-01

`081_role_vocabulary_accept_host_and_tech.sql` is **phase 7, stage A**: every role CHECK is widened to accept BOTH
`super_admin` and `host`, plus the inert `tech`, and 077's flag trigger learns that `host` is also a Host. **No stored
row changes**, no token changes, no behaviour changes. Additive, safe for shared, and an older image keeps working
(it only ever writes `super_admin`, which is still accepted).

Seven CHECKs, each rewritten as the full union of what any branch needs: `users_role_check`,
`persona_tab_permissions_role_check` and its anti-lockout `…_super_admin_always_enabled` (now `role NOT IN
('super_admin','host') OR enabled`), `support_tickets_reporter_role_check`, `account_badges_badge_type_check`,
`admin_persona_profiles_role_check` (`paralegal`,`tech`) and `user_invites_invited_role_check` (`paralegal`,`tech`).
`audit_logs.actor_role` has no CHECK.

**Applied to shared 2026-10-01** after a `pg_dump -Fc`. Result: all 7 constraints present, validated, and listing both
`super_admin` and `host` (the staff-profile and invite ones list `paralegal`, `tech`); roles unchanged (client 71, lawyer 58,
paralegal 4, super_admin 2); the `is_*` flags agree with `role` on all 135 users; 077's `users_sync_role()` now recognises
`host`. The compile check and `sqlx prepare --check` pass against shared afterwards.

**Apply BEFORE the new backend ships**, not because the new code needs a column (it does not), but so that the
database already accepts `host` by the time any release starts minting it.

```bash
pg_dump -Fc "$SHARED" > shared_auto_db_backup_$(date +%Y%m%d_%H%M)_pre081.dump
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/migrations/archive/081_role_vocabulary_accept_host_and_tech.sql
```

`cargo sqlx prepare` was re-run (query text changed to `IN ('super_admin','host')`); re-run it if shared is the DB
you prepare against.

Verify:

```bash
psql "$SHARED" -c "select conrelid::regclass, conname, pg_get_constraintdef(oid) from pg_constraint
  where conname in ('users_role_check','persona_tab_permissions_role_check','persona_tab_permissions_super_admin_always_enabled',
  'support_tickets_reporter_role_check','account_badges_badge_type_check','admin_persona_profiles_role_check','user_invites_invited_role_check');"
  -- 7 rows, each listing both super_admin and host (the last two list paralegal, tech)
psql "$SHARED" -c "select role, count(*) from users group by 1 order by 1;"   -- unchanged: nothing was rewritten
```

### The three stages (only A is in `db/migrations/`)

The deploy VM applies **every** file in `db/migrations/` on a merge, so stages B and C are kept OUT of that folder
until their turn — putting them there would collapse three releases back into one.

**What stage A already guarantees (so stage B really is just data plus one constant).** Every site that takes a role
already collapsed to `HOST_ROLE` and used to compare it to a literal `"super_admin"` now compares by canonical form,
so it keeps working when `HOST_ROLE` changes: `tab_eligible` (`same_role` on both sides), the two tab-matrix
validity checks (`is_valid_tab_role`, a predicate, not a list of literals), `is_valid_badge_type`, the login gate's
role-not-held error and staff-badge backfill (`role_not_held_error`, `backfills_staff_badge`), and the refresh
cookie name. `refresh_token` also re-mints the role through `canonical_role` instead of copying the old token's, so a
continuously used Host session upgrades on its next refresh — without that the "30-day window" below would not be
true, because each rotation would carry the old name forward. None of this was visible while the two names
coincided, so stage B still needs a **flip drill** (build with `HOST_ROLE = "host"` against a scratch DB carrying the
rewritten data, then run the unit tests, Newman and Jest) before it touches shared.

**Stage B — flip the stored value (Deploy 2: migration `100_role_vocabulary_flip_to_host.sql` plus `HOST_ROLE = "host"`).**
Own migration plus one code constant:
- `UPDATE users SET role = 'host' WHERE role = 'super_admin'`; the same rename in `persona_tab_permissions.role`
  (all rows — there is no `host` row to collide with), `account_badges.badge_type` and `support_tickets.reporter_role`;
  `audit_logs.actor_role` is history and may be backfilled or left.
- `CREATE OR REPLACE FUNCTION users_sync_role()` with `from_flags` returning `'host'` (the flag -> role direction is
  the ONLY part of that function still hard-coded to the old name).
- Code: `HOST_ROLE` in `structs/roles.rs` -> `"host"`; the literal `'super_admin'` in the SQL of
  `super_admin_bootstrap.rs` (the INSERT / `ON CONFLICT … SET role`); the `INSERT`s that stamp `reporter_role` take it
  from the JWT and need nothing. `Claims.role` minted becomes `host`; tokens issued before the flip still carry
  `super_admin` and keep working through `is_host_role` until their next refresh (which re-mints them as `host`) or
  until they expire, at most 30 days.
- Frontend needs nothing: `normalizeWireRole` already maps `host` onto the frozen `super_admin` context key.
- `users.tours_completed` still holds `'super_admin'` for everyone. `api/account_tour.rs` excludes the Host from
  tours entirely (`TOURED_ROLES`), so it cannot cause a replay, but the design asks for the rewrite
  (`array_replace(tours_completed, 'super_admin', 'host')`), and it is one statement, so do it.
- Postman: `tab_permissions.json` already covers both names; switch the Host fixtures' forged role to `host`.

**Stage C — drop the old name (after stage B plus the 30-day refresh window).** Remove `"super_admin"` from
`is_host_role`, from the seven CHECKs and from `VALID_TAB_ROLES` / `TAB_ELIGIBILITY` (both sides, in lockstep — the
parity test guards it), and delete `normalizeWireRole`'s mapping once no browser can hold an old session.

**Deliberately NOT part of this phase** (decided: value vocabulary only): identifiers, filenames and the 25 "Super
Admin" UI strings (`SuperAdminMain.tsx`, `require_super_admin_role`, …), the `/superadmin/*` and `/api/superadmin/*`
URL prefixes, the `accountInfo.super_admin` localStorage key, and the `refresh_token_super_admin` cookie name. The
repo's own note (`webrtc/docs/Change-Code-docs.md`, "Super Admin vs Host") lists these as wire boundaries; PR #243,
which blocked the mechanical rename, merged 2026-07-30 and no longer does.

## Follow-on: migrations 082 and 100–104 (Deploy 1 amendment and Deploy 2) — LOCAL ONLY, not applied to shared (since applied: see "Verified on shared 2026-10-21" at the end)

Built and verified on a scratch Postgres loaded from `dump.sql`; nothing here has touched the shared dev DB. They ship
as **two separate deploys**, because the VM applies every file in `db/migrations/` on a merge to main and each deploy's
rollback target (the previous image) must still run against the schema the next one leaves behind.

| Deploy | Branch | Migrations | What changes |
|---|---|---|---|
| 1 (amended #332) | `ad107-deploy1` | 073–082 | **082** adds `lawyer_approval_requests.previously_approved` (expand; two-way triggers extended) and resets the stale flag on non-lawyers. Code moves to the new column, reads `case_documents` through `matters`, and stops reading `users.is_lawyer`/`approval_status`/… in `blossom_auth.rs` and `chat_auth.rs` (they arrived from main). |
| 2 | `ad107-deploy2` | 100–104 | **100** stage B (data to `host`; `HOST_ROLE = "host"`). **101** drops `approval`/`tickets` views, `referrals.booking_id`, `lawyer_practice_areas.practice_area`, `invoices.platform_wallet`. **102** NOT NULL on `probono_requests.client_id`, `case_documents.matter_id`, `referrals.matter_id`; drops `case_documents.lawyer_id`. **103** drops the five `users` sync triggers and 16 columns. **104** drops the five payment columns and two triggers from `lawyer_time_slots`. |
| 3 | `ad107-deploy3` | 102 and 105 | **102** (parked out of Deploy 2) makes `probono_requests.client_id`, `case_documents.matter_id` and `referrals.matter_id` NOT NULL and drops `case_documents.lawyer_id`. **105** is stage C: CHECKs narrowed to `host` alone (stragglers an older image wrote are renamed or dropped first), `super_admin` removed from the code. Host sessions still holding the old role are signed out once. |

**Before Deploy 2 reaches the shared DB**, run the legacy-row cleanup, otherwise 102 only applies NOT VALID checks:

```bash
psql "$SHARED" -v ON_ERROR_STOP=1 -f db/one-off/2026-10-02-legacy-rows.sql   # archives to /tmp/legacy_*.csv first
```

It backfills `probono_requests` 4/5 to client 108 and 6 to client 116, deletes 1–3 and the matter-less
`case_documents`. 102 never deletes: on a database with leftover rows it prints a NOTICE and enforces the NOT NULL for
new rows only; once the rows are gone, replaying 102 promotes the stopgap CHECKs to real NOT NULLs.

**Verified:** `dump.sql` mirror == migrated scratch schema (`pg_dump -s` diff empty); `cargo check`/`sqlx prepare
--check`/`cargo test` clean; all 22 Newman collections green on the Deploy 2 schema; the Deploy 1 image run against the
Deploy 2 schema (the rollback drill, `BACKEND_IMAGE=… postman/run-all.sh`).

## Applied to shared 2026-10-09: 082–087, 089–094 (088 still held)

Backup first: `~/db_backups/shared_auto_db_20261009_0952_pre083-093.dump` on the operator's machine
(`pg_dump -Fc`). Applied in version order with `psql -v ON_ERROR_STOP=1 -f`: 083, 084, 085, 086,
087, 089, 090 (`090_vd_report_outbox.sql`), 091, 092, 093, 094 (`094_affidavit_evidence_keys.sql`).
093 first failed on `lawyer_badges` (dropped by 074); that block was removed from 093 and its
dump mirror before the branch merged, and the fixed 093 re-ran cleanly. Verified by checking the
objects each creates (verification columns, `evidence_deletion_queue`, `service_status_samples`,
`support_tickets.vd_delivery_status`). `082_lar_previously_approved.sql` (main's; the shared DB had no record
or column for it) was applied last, after 094; nothing later redefines its two trigger functions,
so the order makes no difference. 088 stays held until no branch reads the AI columns.

## Applied to shared 2026-10-12: 088 (and 095–099 earlier)

`088_drop_ai_screening_columns.sql` was held while other branches still read the AI columns; none
do now. Backup first: `~/db_backups/shared_auto_db_20261012_1633_pre088.dump`. Applied under its
own number (it is merged and frozen, so it is never renumbered); verified by the 13 AI columns
being gone from `affidavit_screening_submissions` and `screening_submissions`.

## Legacy-row cleanup — APPLIED to shared 2026-10-14 (prerequisite for 102)

`db/one-off/2026-10-02-legacy-rows.sql` ran on the shared dev DB after a `pg_dump -Fc` backup: `probono_requests` 4 and 5
backfilled to client 108, 6 to client 116, 1-3 deleted; the 20 matter-less `case_documents` deleted (rows archived to
`/tmp/legacy_*.csv` on the operator's machine first). All three leftover counts read 0. The CI fixture got the same result
as a data-only block at the end of `dump.sql` (PR "give the legacy pro bono requests a client"), placed before the 102
mirror so the fixture loads with a real NOT NULL.

Still to do before 102 reaches a server: run the two checks below on the **test VM and production** databases. If either is
non-zero, 102 does not fail the deploy but applies NOT VALID checks and keeps `case_documents.lawyer_id`, and the real
NOT NULL needs a follow-up migration.

```sql
SELECT count(*) FROM probono_requests WHERE client_id IS NULL;
SELECT count(*) FROM case_documents WHERE matter_id IS NULL;
SELECT count(*) FROM referrals WHERE matter_id IS NULL;
```

## Applied to shared 2026-10-15: 102, 105, 106–108

Backup first: `~/shared-db-backups/auto_db-before-102-108-20261015-1511.dump` (operator's machine). The shared DB
answers at `192.168.1.92` when `salengalaw.local` does not resolve. 100, 101, 103 and 104 were already present.
Verified by what each created: `case_documents.lawyer_id` gone and `probono_requests.client_id` NOT NULL (102, real
NOT NULL since the legacy rows were already cleaned); no `super_admin` left in the `users` CHECKs and no user holding
it (105); `host_branding.banner_headline` (106), `host_org_directory_state.listed_orgs` (107),
`affidavit_screening_submissions.watermark_fetched_at` (108). After 105 a session still carrying `super_admin`
answers 401 at refresh; the Host logs in again once.

Migration 107 was later dropped before merging (the org list was replaced by the maintainer-signed registry, 109). The shared DB keeps its columns on `host_org_directory_state` (`listed_orgs`, `last_list_event_id`, `last_list_published_at`); nothing reads them, they are harmless leftovers and need no action. Never reuse number 107.

## Follow-on: migration 112 (one session per sign-in) — NOT applied to shared

`112_refresh_tokens_per_session.sql` drops `refresh_tokens_unique` and adds `refresh_tokens_token_hash_key` (unique)
and `idx_refresh_tokens_user_id`. It deletes nothing.

**Hold it until every backend that uses the shared DB runs code from the same release.** A backend built before it
still upserts with `ON CONFLICT (user_id)`, which fails without the constraint, so every login and session refresh
through that backend errors once 112 is applied. The reverse is safe: the new backend on a DB without 112 keeps working,
one session per account as before.

```bash
psql "$SHARED" -v ON_ERROR_STOP=1 -1 -f db/migrations/112_refresh_tokens_per_session.sql
psql "$SHARED" -c '\d refresh_tokens'   # no refresh_tokens_unique; both new indexes listed
```

Undoing it (keeps each user's newest session) is in the migration's ROLLBACK comment.

## Verified on shared 2026-10-21: 100–105, 109, 111 already applied; 113 applied

100–105, 109 and 111 were found already on the shared DB, with no dated record of when they ran. Checked by the
objects they create or remove, not by any tracking table:

| Migration | Check on shared |
|---|---|
| 100 | `users` rows with role `host` / `super_admin`: 2 / 0 |
| 101 | the `approval` view is gone |
| 102 | `case_documents.lawyer_id` is gone |
| 103 | `users.is_lawyer` is gone |
| 104 | `lawyer_time_slots.payment_tier` is gone |
| 105 | the `users` role CHECK allows only `client`, `lawyer`, `paralegal`, `tech`, `host` |
| 109 | `host_organizations` exists |
| 111 | `lawyer_approval_requests.revoked_reason` exists |

`113_account_country_probono_without_certificate.sql` was applied on 2026-10-21 with
`psql -v ON_ERROR_STOP=1 --single-transaction -f`, after a `pg_dump -Fc` backup
(`~/db_backups/shared_auto_db_<timestamp>_pre113.dump` on the operator's machine). Verified by `users.country` and
`screening_submissions.client_country`, `.location_check` and `.reason` being present.

Not applied: `114_lawyer_profile_geohash_years.sql` (PR #380 is still open, so its number can change before it
merges) and `112_refresh_tokens_per_session.sql` (on `john-dev`, unmerged).

## Applied to shared 2026-11-19: 110, 125, 127–137 (112 still held)

The shared DB now answers at `192.168.1.90` (it was `192.168.1.74`). Against it, sign-in failed with `42P01`
(`lost_key_reports` missing, 110) and host branding failed with `42703` (`host_branding.logo_kind` missing, 128).
Every migration from 110 to 137 was then checked against shared by the objects it creates or removes:

| Migration | Check on shared | Before |
|---|---|---|
| 110 | `lost_key_reports` exists | missing |
| 111, 113–124, 126 | `lar.revoked_note`, `users.country`, `lawyer_profiles.practicing_since`, `pro_bono_codes.counts_toward_limit`, the 116/117/118 indexes, `app_download_links`, `federation_orgs`, `host_branding.privacy_contact_email`, `lar.previously_approved`, no `unique_user_month`, `rooms.host_last_seen_at`, `room_guest_links` | present |
| 112 | `refresh_tokens_token_hash_key` exists | missing, **held** (see the 112 section above) |
| 125 | `btcpay_onchain_payments.watch_status` | missing |
| 127 | the `watch_status` CHECK allows `cancelled` | missing |
| 128 / 129 / 130 | `host_branding.logo_kind` / `.icon_ink_dark` / `.icon_tile_bg` | missing |
| 131 | `lawyer_approval_requests.rejection_parts` | missing |
| 132 | `chat_gates` exists | missing |
| 133 | function `notify_app_event` exists | missing |
| 134 | `btcpay_onchain_payments.paid_via` | missing |
| 135 | `host_org_directory_state` is gone (the 107/070 leftover above; it held 1 unused row) | missing |
| 136 | `refund_requests.refund_txid` | missing |
| 137 | `screening_submissions.form_downloaded_at` | missing |

Backup first: `~/db_backups/shared_auto_db_20261119_1518_pre110-137.dump` (operator's machine, `pg_dump -Fc`). Then each
missing file, in number order, with
`psql "$SHARED" -v ON_ERROR_STOP=1 --single-transaction -f db/migrations/<file>.sql`. All 13 succeeded, and the checks
above all read present afterwards. 112 was left out on purpose.

## Applied to shared 2026-11-20: 138 (before its PR merged)

Applied ahead of the merge of `pr/dev2-20261120-2` so `npm run dev` against shared can open guest links: without the
table, redeeming a link returned an internal server error (`42P01`, `room_guest_sessions` missing). 138 is additive (a
new table; the old single-guest columns on `room_guest_links` stay), so code on `main` is unaffected.

| Migration | Check on shared | Before |
|---|---|---|
| 138 | `room_guest_sessions` exists, with `room_guest_sessions_link_npub_key` and both indexes | missing |

Backup first: `~/db_backups/shared_auto_db_20261120_1559_pre138.dump` (operator's machine, `pg_dump -Fc`). Then
`psql "$SHARED" -v ON_ERROR_STOP=1 --single-transaction -f db/migrations/138_room_guest_sessions.sql` succeeded; the
backfill copied the one open, used guest link into a session. The file is safe to re-run (`IF NOT EXISTS`,
`ON CONFLICT DO NOTHING`), so if the PR renumbers it before merging, applying the renamed file to shared is harmless.
