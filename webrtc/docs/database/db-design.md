# Database structure

The PostgreSQL schema as it stands, table by table. Last checked against the database on
2026-12-17, after `db/migrations/151_payment_watcher.sql` (146 checked on 2026-12-10).

The source of truth is `webrtc/db/schema.sql` with every `db/migrations/*.sql` replayed on top, in
the order `webrtc/scripts/deploy-migrate.sh` uses (`sort -V`). To re-check this document after a
migration, load that into a throwaway `postgres:16` and run:

```bash
python3 webrtc/docs/database/check-schema-vs-design.py -h 127.0.0.1 -p <port> -U <user> -d <db>
```

It compares table names, column names and nullability only. Types, defaults, constraints and
indexes have to be checked by hand (`pg_dump --schema-only`). It reads only `## **`table`**`
headings, so every table, including combined ones, keeps that heading format.

`_sqlx_migrations` is deliberately not documented. It is a leftover from an abandoned
`sqlx migrate` workflow and records nothing reliable. `deploy_migrations` exists only on deployed
servers, where `deploy-migrate.sh` creates it.

# Distribution: what this copy leaves out

This repository, More-In-Philippines, is the copy of MoreInLaw that an organization forks to run
its own instance. It is generated from MoreInLaw's own repository, which also runs MoreInLaw's
maintainer instance. Two tables exist only there, with the code that uses them:

| Table | What it is for, on the maintainer instance |
|---|---|
| `host_organizations` | The registry of organizations MoreInLaw vouches for: it reads their kind-30779 applications, proves their addresses and signs their kind-30778 directory entries. |
| `app_download_links` | The per-visitor cap on signed links to the Android APK in MoreInLaw's own storage bucket. |

`host_org_directory_state`, retired by 109, was dropped everywhere by migration 135.

Their migrations, `109_host_organizations.sql` and `119_app_download_links.sql`, are kept here as
empty files, so migration numbers and `deploy_migrations` stay in step with MoreInLaw's. An
organization applies to the directory from the Host Dashboard (kind 30779) and reads it through
`GET /api/org_directory`; it needs neither table for that.

Every other table is per-instance and belongs here, `host_branding` included. A new server starts
from `webrtc/db/prod-schema.sql`, then `deploy-migrate.sh` applies every migration newer than it.

# Profile-related tables

## **`users`** - identity + fields common to every role
| Column | Type | Nullable | Default |
|---|---|---|---|
| id | integer | NOT NULL | |
| npub | text | NOT NULL | |
| lightning_contact | text | | |
| profile_pic_url | text | | |
| created_at | timestamptz | NOT NULL | now() |
| last_login_at | timestamptz | | |
| deactivated_at | timestamptz | | |
| deactivated_by_user_id | integer | | |
| tours_completed | text[] | NOT NULL | '{}' |
| role | character varying(20) | NOT NULL | 'client' |
| country | character varying(2) | | |

- PRIMARY KEY (id); UNIQUE (npub)
- CHECK: role IN ('client','lawyer','paralegal','tech','host','guest')
- CHECK: country ~ '^[A-Z]{2}$'
- FOREIGN KEY (deactivated_by_user_id) → users(id) ON DELETE SET NULL
- INDEX on (id) WHERE deactivated_at IS NULL

> Note: `role` is a varchar with a CHECK, not a Postgres enum. `tech` is inert: it is kept in the
> CHECK but grants nothing. The `super_admin` → `host` rename is complete (migrations 081, 100,
> 105), and no CHECK accepts `super_admin` any more.

> Note: `tours_completed` records which guided tours the account has already seen, so each is
> shown once. It is an array of role names (`'client'`, `'lawyer'`, `'paralegal'`, `'host'`), not a
> boolean, because a client can be promoted to lawyer on the same row and would otherwise never see
> the lawyer tour. It lives on `users` because it applies to every role. Accounts that existed when
> it was introduced were backfilled as having seen every tour, so only accounts created afterwards
> start empty.

> Note: `country` is the account's two-letter country, chosen by the user (helped by the device's
> location, which is never stored). It decides Pro Bono: a Certificate of Indigency is a Philippine
> barangay document, so it is required only when the country is `PH` or unset (see
> `screening_submissions`). The location moved off `users`: a lawyer's geohash now lives on
> `lawyer_profiles`, and nothing stores a client's.

## **`lawyer_payment_methods`** - payment information available for lawyer
| Column | Type | Nullable | Default |
|---|---|---|---|
| user_id | integer | NOT NULL | |
| onchain_address | text | | |
| btcpay_url | text | | |
| btcpay_store_id | text | | |
| btcpay_api_key_enc | bytea | | |
| nwc_connection_enc | bytea | | |
| bolt12_offer | text | | |
| updated_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (user_id);
- FOREIGN KEY (user_id) → lawyer_profiles(user_id) ON DELETE CASCADE

> Note: the row is lazy: it exists only once the lawyer configures something, so readers
> `LEFT JOIN` it.

## **`lawyer_xbtpay_accounts`** - the XBTPay login a lawyer made from the Wallet tab
| Column | Type | Nullable | Default |
|---|---|---|---|
| lawyer_id | integer | NOT NULL | |
| email | text | NOT NULL | |
| xbtpay_user_id | text | NOT NULL | |
| created_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (lawyer_id);
- FOREIGN KEY (lawyer_id) → users(id) ON DELETE CASCADE

> Note: written by the paywall's `POST /xbtpay-account` ("Create my XBTPay account"), one row per
> lawyer, so the button is offered once. XBTPay creates the user without a password; the lawyer
> sets it through XBTPay's invitation link, which is never stored here.

## **`lawyer_bridge_settings`** - a lawyer's own BTC Lightning to XBT Lightning bridge
| Column | Type | Nullable | Default |
|---|---|---|---|
| lawyer_id | integer | NOT NULL | |
| enabled | boolean | NOT NULL | false |
| bridge_code_enc | bytea | NOT NULL | |
| recv_node_url | text | NOT NULL | |
| recv_tls_cert_sha256 | text | | |
| recv_invoice_macaroon_enc | bytea | NOT NULL | |
| last_health_check_at | timestamptz | | |
| updated_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (lawyer_id);
- FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- CHECK `lawyer_bridge_settings_cert_check`: recv_tls_cert_sha256 is a colon-hex SHA-256
  (`^([0-9A-F]{2}:){31}[0-9A-F]{2}$`), or it is NULL and recv_node_url is a v3 `.onion` address

> Note: the lawyer runs the bridge (Lightning Fork bridgerpc, supervised BTC node) and a separate
> receiving node; MoreInLaw holds no money. bridge_code_enc is the lawyer's quote-only bridge code
> (it carries the bridge's REST URL and cert pin) and recv_invoice_macaroon_enc an invoices-only key
> for the receiving node, both encrypted like the other wallet secrets. The paywall makes one XBT
> BOLT11 per booking there and asks the bridge for the client's BTC hold invoice. A receiving node
> reached over clearnet must be pinned by its cert fingerprint; an onion address authenticates
> itself. last_health_check_at is the last bridge price check that answered open; the option is
> greyed out when it is stale.

## **`lawyer_profiles`** - lawyer-specific profile data
| Column | Type | Nullable | Default |
|---|---|---|---|
| user_id | integer | NOT NULL | |
| consultation_fee_sats | integer | | 1000 |
| probono_annual_limit | integer | NOT NULL | 60 |
| created_at | timestamptz | NOT NULL | now() |
| updated_at | timestamptz | NOT NULL | now() |
| roll_number_hmac | text | | |
| verified_name | text | | |
| nostr_display_name | text | | |
| nostr_display_name_updated_at | timestamptz | | |
| geohash | text | | |
| practicing_since | smallint | | |

- PRIMARY KEY (user_id);
- CHECK: probono_annual_limit > 0
- CHECK: nostr_display_name IS NULL OR char_length(nostr_display_name) <= 100
- CHECK: geohash IS NULL OR geohash ~ '^[0-9b-hjkmnp-z]{1,12}$'
- CHECK: practicing_since IS NULL OR practicing_since BETWEEN 1900 AND 2100
- FOREIGN KEY (user_id) → users(id) ON DELETE CASCADE
- UNIQUE INDEX `uq_lawyer_profiles_roll_number_hmac` ON (roll_number_hmac) WHERE roll_number_hmac IS NOT NULL

> Note: `roll_number_hmac` is a keyed hash of the lawyer's IBP roll number, never the number
> itself. It is what finds a lawyer's old account when they verify again on a new key. The unique
> index stops two accounts from claiming the same roll number.

> Note: `verified_name` is the name confirmed at approval. `nostr_display_name` is the last Nostr
> display name the lawyer saved through the app, kept as a fallback for when relays can't be
> reached. `geohash` and `practicing_since` (year admitted to the bar) are also in the lawyer's
> Nostr profile. They are copied here because the backend does not read relays, and the lawyer
> list needs them to sort by distance and show years of practice.

## **`lawyer_approval_requests`** - requests for lawyer approval
| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| user_id | integer | NOT NULL | |
| approval_status | character varying(20) | NOT NULL | 'pending' |
| rejection_feedback | text | | |
| reviewed_at | timestamptz | | |
| live_check_photo | text | | |
| created_at | timestamptz | NOT NULL | now() |
| updated_at | timestamptz | NOT NULL | now() |
| verification_status | character varying(20) | NOT NULL | 'active' |
| last_renewed_at | timestamptz | | |
| previously_approved | boolean | NOT NULL | false |
| revoked_reason | character varying(20) | | |
| revoked_note | text | | |
| revoked_at | timestamptz | | |
| rejection_parts | text[] | NOT NULL | '{}' |

- PRIMARY KEY (id);
- UNIQUE (user_id)
- CHECK: approval_status IN ('pending','approved','rejected')
- CHECK: verification_status IN ('active','revoked','compromised')
- CHECK: revoked_reason IN ('inactive','host_revoked','lost_device')
- CHECK: rejection_parts <@ ARRAY['affidavit','id_card','details']
- FOREIGN KEY (user_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- INDEX on (approval_status)

> Note: one row per lawyer — the *current* approval state, not a history. Per-attempt history
> already lives in `affidavit_screening_submissions` (resubmission after rejection is capped at
> three attempts, enforced server-side under an advisory lock), and every reader treats approval as
> a single current state. Allowing many rows per lawyer would force each of the ~90
> `approval_status` call sites to pick "the latest row" for no gain. Only lawyers have a row here:
> approval gating applies to lawyers alone, so clients, paralegals and hosts never do.

> Note: `previously_approved` is a one-way latch — once a lawyer has been approved even once it
> stays true through any later rejection. It is what keeps an approved-then-rejected lawyer out
> of the inactive-account cleanup worker's reach.

> Note: approval and verification are two separate switches. `approval_status` records the
> reviewer's decision. `verification_status` is the revocation switch. An approval lasts 30 days
> from `last_renewed_at`, the lawyer's last signed-challenge login. `compromised` means the key
> was reported lost or stolen (see `lost_key_reports`), and that key can never be verified again.
> `revoked_reason`, `revoked_note` and `revoked_at` say why a verification was revoked, so the
> lawyer's own status endpoint can show it. A fresh approval starts a new window and clears them.

> Note: `rejection_parts` names what a reviewer asked a rejected lawyer to change: the affidavit,
> the ID card or the details. The phone app opens the resubmission at the first of them and keeps
> everything else, so a lawyer does not redo, and the on-device AI does not recheck, what the
> reviewer had no problem with. It is read only while the lawyer is rejected. Every rejection
> overwrites it, so nothing clears it.

## **`account_approval`** (view) — every account's effective approval state

| Column | Type | Nullable | Default |
|---|---|---|---|
| user_id | integer | | |
| approval_status | character varying(20) | | |
| rejection_feedback | text | | |
| reviewed_at | timestamptz | | |

```sql
SELECT u.id AS user_id,
       COALESCE(lar.approval_status,
                CASE WHEN u.role = 'lawyer' THEN 'pending' ELSE 'approved' END) AS approval_status,
       lar.rejection_feedback, lar.reviewed_at
FROM users u LEFT JOIN lawyer_approval_requests lar ON lar.user_id = u.id;
```

> Note: only lawyers have a `lawyer_approval_requests` row. Readers join this view instead of
> writing `COALESCE(..., 'approved')` by hand: it reads `approved` for non-lawyers, and `pending`
> for a lawyer whose row is missing, so a missing row fails closed.

## **`practice_areas`** — lookup table of practice-area tags. Both lawyers and admins can add a
new tag freely (it's just a row insert, not a migration); an admin can delete a tag, but only
after reassigning any lawyers still using it, since deleting isn't allowed to silently strip a
tag out from under them.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| name | character varying(64) | NOT NULL | |
| created_by_user_id | integer | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |

- PRIMARY KEY (id)
- UNIQUE (name)
- FOREIGN KEY (created_by_user_id) → users(id) ON DELETE SET NULL

> Note: `created_by_user_id` records who added the tag (a lawyer self-adding one, or an admin) —
> NULL for the original system-seeded areas. No separate "is custom" flag is needed; that's
> already derivable from whether `created_by_user_id` is set.

## **`lawyer_practice_areas`** — one row per practice-area tag a lawyer has.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| lawyer_id | integer | NOT NULL | |
| practice_area_id | bigint | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |

- PRIMARY KEY (id)
- UNIQUE (lawyer_id, practice_area_id)
- FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- FOREIGN KEY (practice_area_id) → practice_areas(id) ON DELETE RESTRICT
- INDEX on (practice_area_id)

> Note: `practice_area_id` is still nullable in the schema. The design intends it to be NOT NULL,
> but no migration has tightened it yet.

> Note: `ON DELETE RESTRICT` (not CASCADE) is the enforcement point for the "reassign lawyers to
> a different area before deleting" rule on `practice_areas` above — a `practice_areas` row
> can't be deleted while any `lawyer_practice_areas` row still references it.

## **`admin_persona_profiles`** — paralegal-specific profile (name, department), already split out of
`users`.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| user_id | integer | NOT NULL | |
| role | character varying(20) | NOT NULL | |
| full_name | text | NOT NULL | |
| department | text | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |

- PRIMARY KEY (id)
- CHECK: role IN ('paralegal', 'tech')
- FOREIGN KEY (user_id) → users(id) ON DELETE CASCADE

## **`user_invites`** — invite-link based Paralegal account creation.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| token_hash | text | NOT NULL | |
| invited_role | character varying(20) | NOT NULL | |
| full_name | text | NOT NULL | |
| department | text | | |
| created_by_user_id | integer | | |
| status | character varying(20) | NOT NULL | 'pending' |
| expires_at | timestamptz | NOT NULL | |
| used_at | timestamptz | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |

- PRIMARY KEY (id)
- CHECK: invited_role IN ('paralegal', 'tech')
- CHECK: status IN ('pending','used','expired','revoked')
- FOREIGN KEY (created_by_user_id) → users(id) ON DELETE SET NULL

## **`refresh_tokens`** — JWT refresh token store.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| user_id | bigint | NOT NULL | |
| token_hash | text | NOT NULL | |
| expires_at | timestamptz | NOT NULL | |
| created_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id)
- UNIQUE INDEX on (token_hash)
- FOREIGN KEY (user_id) → users(id) ON DELETE CASCADE
- INDEX on (user_id)

> Note: there is one row per session, not per user. A user can be signed in on several devices,
> and each device's refresh token rotates on its own. Migration 112 dropped the old one-per-user
> unique constraint.

## **`lost_key_reports`** — a lawyer's "I lost my device" report, for the Host or a paralegal to review.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| user_id | integer | NOT NULL | |
| reported_npub | text | NOT NULL | |
| reported_at | timestamptz | NOT NULL | now() |
| status | character varying(16) | NOT NULL | 'pending' |
| decided_by_user_id | integer | | |
| decided_at | timestamptz | | |
| new_npub | text | | |
| decision_note | text | | |

- PRIMARY KEY (id)
- CHECK: status IN ('pending','reinstated','moved','declined')
- CHECK: decision_note IS NULL OR char_length(decision_note) <= 500
- FOREIGN KEY (user_id) → users(id) ON DELETE CASCADE
- FOREIGN KEY (decided_by_user_id) → users(id) ON DELETE SET NULL
- UNIQUE INDEX `ux_lost_key_reports_one_pending` ON (user_id) WHERE status = 'pending'
- INDEX on (reported_npub)

> Note: the report itself revokes the lawyer at once (`lawyer_approval_requests.verification_status`
> → `compromised`). This table records the review that follows: reinstate the key, move the
> account to a new key, or decline. `reported_npub` is the key at the time of the report. After a
> move, `users.npub` holds the new key, so this column is what keeps the old key recognised and
> refused at login and signup.

# General utility tables

## **`notifications`** — in-app notifications.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| recipient_user_id | integer | NOT NULL | |
| notif_type | character varying(30) | NOT NULL | |
| title | text | NOT NULL | |
| body | text | | |
| reference_id | bigint | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| read_at | timestamptz | | |

- PRIMARY KEY (id)
- FOREIGN KEY (recipient_user_id) → users(id) ON DELETE CASCADE
- UNIQUE INDEX `idx_notifications_dedupe` ON (recipient_user_id, notif_type, reference_id)
- TRIGGER `trg_notifications_app_event` (INSERT, DELETE) and `trg_notifications_app_event_update`
  (UPDATE that changes a value) → `activity.updated` for `recipient_user_id` (see `lawyer_time_slots`)

> Note: `notif_type` deliberately carries **no** CHECK constraint. Notification writes happen
> inside the transaction of the thing being notified about, so a rejected value would roll back
> the whole booking or approval it was attached to. The vocabulary is owned by the application
> instead: `probono_approved`, `probono_rejected`, `payment_verified`, `manual_verified`,
> `manual_rejected`, `reschedule_requested`, `reschedule_accepted`, `reschedule_declined`,
> `booking_cancelled`, `refund_pending`, `booking_created`, `onchain_success`, `refund_settled`.
> The dedupe index is what makes repeated delivery attempts idempotent.

## **`calendar_events`** — unavailability blocks, notes, tasks (FullCalendar-backed).

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| owner_user_id | bigint | NOT NULL | |
| start_time | timestamptz | NOT NULL | |
| end_time | timestamptz | NOT NULL | |
| status | character varying(20) | NOT NULL | 'active' |
| reason | text | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| event_type | character varying(20) | NOT NULL | 'unavailable' |
| title | text | | |
| description | text | | |
| assignee_user_id | bigint | | |
| created_by_user_id | bigint | NOT NULL | |
| task_status | character varying(20) | | |

- PRIMARY KEY (id)
- CHECK: event_type IN ('unavailable','note','task')
- CHECK: status IN ('active','cancelled')
- CHECK: end_time > start_time
- CHECK: task_status IS NULL OR task_status IN ('pending','in_progress','done')
- CHECK: task_status/assignee_user_id required exactly when event_type = 'task'
- FOREIGN KEY (assignee_user_id) → users(id) ON DELETE SET NULL
- FOREIGN KEY (created_by_user_id) → users(id) ON DELETE SET NULL
- FOREIGN KEY (owner_user_id) → users(id) ON DELETE CASCADE

## **`support_tickets`** — universal ticket filing → GitHub issue outbox.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| title | text | NOT NULL | |
| body | text | NOT NULL | |
| reporter_user_id | integer | | |
| reporter_role | character varying(20) | NOT NULL | |
| is_urgent | boolean | NOT NULL | false |
| screenshot_key | text | | |
| log_text | text | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| severity | character varying(10) | NOT NULL | 'normal' |
| diagnostic_context | jsonb | | |
| attached_logs | jsonb | | |
| github_issue_url | text | | |
| github_issue_number | integer | | |
| github_delivery_status | character varying(20) | NOT NULL | 'pending' |
| github_delivery_attempts | integer | NOT NULL | 0 |
| github_last_attempt_at | timestamptz | | |
| github_next_attempt_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| github_last_error | text | | |
| target_repo | character varying(20) | NOT NULL | 'maintainer' |
| vd_delivery_status | character varying(20) | NOT NULL | 'pending' |
| vd_delivery_attempts | integer | NOT NULL | 0 |
| vd_last_attempt_at | timestamptz | | |
| vd_next_attempt_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| vd_last_error | text | | |

- PRIMARY KEY (id)
- CHECK: attached_logs NULL, or object with mode IN ('latest_error','last_20')
- CHECK: reporter_role IN ('client','lawyer','paralegal','tech','host')
- CHECK: severity IN ('critical','grave','serious','normal','minor','wishlist')
- CHECK: target_repo IN ('maintainer','host')
- CHECK: github_delivery_status IN ('pending','in_flight','delivered','failed','abandoned','skipped')
- CHECK: vd_delivery_status IN ('pending','in_flight','delivered','failed','abandoned','no_npub','skipped')
- FOREIGN KEY (reporter_user_id) → users(id) ON DELETE SET NULL
- INDEX on (target_repo)
- INDEX on (github_next_attempt_at) WHERE github_delivery_status IN ('pending','failed') — GitHub outbox
- INDEX on (vd_next_attempt_at) WHERE vd_delivery_status IN ('pending','failed') — MIL - Offline outbox

> Note: the ticket goes to two outboxes, each with its own status columns and the same
> poll/claim/back-off pattern. `github_*` files it as a GitHub issue. `vd_*` sends a copy to the
> reporter's own MIL - Offline phone as a NIP-59 gift wrap. `no_npub` means the reporter has no
> npub to seal it to. Tickets that existed before the `vd_*` columns were marked `skipped`, so
> the first sweep did not re-send them.

## **`host_github_config`** — singleton: GitHub token/repo config for the outbox worker.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | smallint | NOT NULL | 1 |
| repo_url | text | | |
| api_token_enc | bytea | | |
| updated_by_user_id | integer | | |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |

- CHECK (id = 1) — singleton row
- FOREIGN KEY (updated_by_user_id) → users(id) ON DELETE SET NULL

## **`host_branding`** — singleton: instance-level white-labelling (product name, accent colours,
icon/logo), editable by the Host from the dashboard.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | smallint | NOT NULL | 1 |
| product_name | text | | |
| accent_color | text | | |
| sidebar_color | text | | |
| highlight_color | text | | |
| icon_key | text | | |
| logo_data_url | text | | |
| updated_by_user_id | integer | | |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| welcome_line | text | | |
| banner_headline | text | | |
| banner_image_data_url | text | | |
| privacy_org_name | text | | |
| privacy_org_address | text | | |
| privacy_contact_name | text | | |
| privacy_contact_email | text | | |
| logo_kind | text | NOT NULL | 'image' |
| icon_bg_light | text | | |
| icon_bg_dark | text | | |
| icon_ink_light | text | | |
| icon_ink_dark | text | | |
| icon_tile_bg | text | | |
| icon_tile_ink | text | | |
| org_icon_data_url | text | | |
| org_icon_everywhere | boolean | NOT NULL | false |

- PRIMARY KEY (id)
- CHECK (id = 1) — singleton row
- CHECK: product_name IS NULL OR char_length(product_name) BETWEEN 1 AND 60
- CHECK: accent_color, sidebar_color, highlight_color each IS NULL OR match `^#[0-9a-fA-F]{6}$`
- CHECK: icon_key IS NULL OR char_length(icon_key) BETWEEN 1 AND 40
- CHECK: welcome_line IS NULL OR char_length(welcome_line) BETWEEN 1 AND 160
- CHECK: banner_headline IS NULL OR char_length(banner_headline) BETWEEN 1 AND 80
- CHECK: banner_image_data_url IS NULL OR (a `data:image/png|jpeg|webp;base64,` URL AND
  char_length <= 2800000)
- CHECK: privacy_org_name, privacy_org_address, privacy_contact_name, privacy_contact_email each NULL or
  1–120 / 1–400 / 1–120 / 1–254 characters (migration 121; shown on the public Privacy Notice)
- CHECK: logo_kind IN ('image', 'icon') (migration 128)
- CHECK: icon_bg_light, icon_bg_dark each NULL or one of 'accent', 'sidebar', 'highlight', 'black',
  'white' (migration 128)
- CHECK: icon_ink_light, icon_ink_dark each NULL or one of 'auto', 'accent', 'sidebar', 'highlight',
  'black', 'white' (migration 129)
- CHECK: icon_tile_bg NULL or one of 'accent', 'sidebar', 'highlight', their dark-mode shades
  'accent_dark', 'sidebar_dark', 'highlight_dark', 'black', 'white'; icon_tile_ink NULL or one of
  'light', 'dark' (migration 130)
- FOREIGN KEY (updated_by_user_id) → users(id) ON DELETE SET NULL

> Note: every branding column is nullable on purpose — NULL means "use the built-in default", and
> the seeded row is entirely NULL so an instance renders exactly as it did before anyone branded it.
> The row is seeded with `id = 1` and a deployment schema must keep it.
>
> The hex CHECKs are a second gate, not the only one: the handler validates too, but these values
> are published into CSS custom properties on `:root`, so an unvalidated value is a style-injection
> vector rather than a cosmetic bug. Only three palette tokens are host-controllable — the light and
> dark schemes were contrast-tuned by hand, and opening every token discards that work.
> `icon_key` is one of an allow-listed set of bundled icons, never a path or URL; `logo_data_url` is
> an optional uploaded `data:image/...;base64,...` string (same storage pattern as badges and
> `profile_pic_url`) and takes precedence over `icon_key` when present.
>
> `logo_kind` says how to draw `logo_data_url`: `image` shows it as uploaded, `icon` treats it as a
> white, transparent-background PNG that is recoloured on a brand-colour tile. `icon_bg_light` and
> `icon_bg_dark` pick that tile's colour per theme as a palette token, not a hex value, so the icon
> follows later palette edits; NULL means `accent`. `icon_ink_light` and `icon_ink_dark` pick the
> icon's own colour the same way; NULL or `auto` means white or black, whichever contrasts better with
> the tile. All four are ignored while `logo_kind` is `image`.
>
> `org_icon_data_url` is an optional separate organization icon, served as uploaded (no tile or
> recolouring) so it can carry its own background or the brand name. It is the picture the
> organization list and relays show. With `org_icon_everywhere` true it also replaces the logo across
> the instance; NULL means the normal logo or icon is used.
>
> `icon_tile_bg` and `icon_tile_ink` define the one logo shown outside the app (relay picture, mobile
> app, stamped documents): the icon on a palette-colour tile, drawn in the light-surface or dark-surface
> icon colour. NULL means an accent tile and the dark-surface colour. A `_dark` background is the
> dark-mode shade of that palette colour, which differs from the light one only where the colour is
> left at its built-in default. `icon_bg_light` and
> `icon_bg_dark` (migration 128) are **unused since migration 130** and kept until a later migration
> drops them, one deploy after the last code that read them.
>
> `welcome_line`, `banner_headline` and `banner_image_data_url` are the landing-page greeting and
> hero banner. NULL means none is shown. The banner image is capped at about 2 MB decoded
> (2,800,000 characters encoded), and the handler checks the bytes as well.
>
> Host-only: the `branding` dashboard tab is Host-only in the code-defined eligibility ceiling,
> with deliberately no `persona_tab_permissions` row.

## **`host_group_roster_state`** — singleton bookkeeping for the Host's published NIP-51
kind-30000 group roster (which accounts this Host vouches for).

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | smallint | NOT NULL | 1 |
| last_event_id | text | | |
| last_published_at | timestamptz | | |
| member_count | integer | NOT NULL | 0 |
| updated_by_user_id | integer | | |
| dirty_since | timestamptz | | |

- PRIMARY KEY (id); CHECK (id = 1) — singleton row
- FOREIGN KEY (updated_by_user_id) → users(id) ON DELETE SET NULL

> Note: `dirty_since` (migration 143) is set when an approval or revocation changes the roster. A
> worker republishes at most once a minute while it is set, so a wave of claims does not republish
> the whole roster once per lawyer.

> Note: it holds no event *content*; the roster comes from the accounts table. Only what was last
> published, and when, is stored, so a republish can tell whether it would be a no-op. Its old
> twin `host_org_directory_state` was dropped by migration 135: since 109 the maintainer instance
> records each organization's directory entry in `host_organizations`.

## **`service_status_samples`** — one health probe result per component, backing the public status page.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| component | text | NOT NULL | |
| status | text | NOT NULL | |
| latency_ms | integer | | |
| detail | text | | |
| checked_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id)
- CHECK: status IN ('up','degraded','down')
- INDEX on (component, checked_at DESC)

> Note: `services/status_monitor.rs` writes one row per component every 60 seconds and prunes rows
> older than 90 days. Daily uptime is computed from these rows when the page is read, so there is
> no rollup table to keep in step.

## **`service_incidents`** — incidents posted by an operator, shown on the public status page.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| title | text | NOT NULL | |
| body | text | NOT NULL | '' |
| impact | text | NOT NULL | 'minor' |
| state | text | NOT NULL | 'investigating' |
| component | text | | |
| started_at | timestamptz | NOT NULL | now() |
| resolved_at | timestamptz | | |
| updated_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id)
- CHECK: impact IN ('minor','major','critical','maintenance')
- CHECK: state IN ('investigating','identified','monitoring','resolved')
- INDEX on (started_at DESC)

> Note: `component` is free text matching a `service_status_samples.component` key, or NULL for an
> incident that affects the whole service. Incidents are entered by hand (SQL) for now.

## **`evidence_deletion_queue`** — storage objects waiting until the bucket will let them be deleted.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| bucket | text | NOT NULL | |
| object_key | text | NOT NULL | |
| source | text | NOT NULL | |
| enqueued_at | timestamptz | NOT NULL | now() |
| delete_after | timestamptz | NOT NULL | |
| deleted_at | timestamptz | | |

- PRIMARY KEY (id)
- UNIQUE (bucket, object_key)
- CHECK: bucket = 'identity'
- INDEX on (delete_after) WHERE deleted_at IS NULL

> Note: the identity bucket has a locked retention policy, so an object can't be deleted for about
> six months after upload. The evidence sweep clears the database pointers once a decision's grace
> period has passed, which makes the file unreachable through the app. In the same transaction it
> queues the object here with the earliest time the bucket will accept the delete. `bucket` is the
> logical bucket, not the deployment's bucket name.

# Organizations & federation

## **`federation_orgs`** — every MoreInLaw organization this instance knows of, with its signed registration.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| operator_pubkey | text | NOT NULL | |
| slug | text | NOT NULL | |
| name | text | NOT NULL | |
| portal_url | text | NOT NULL | |
| api_url | text | | |
| picture | text | | |
| relays | text[] | NOT NULL | '{}' |
| registration_event | jsonb | | |
| registration_created_at | bigint | | |
| source | text | NOT NULL | |
| proof_status | text | NOT NULL | 'unchecked' |
| proved_at | timestamptz | | |
| proof_error | text | | |
| peer_status | text | NOT NULL | 'none' |
| created_at | timestamptz | NOT NULL | now() |
| updated_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id)
- UNIQUE (operator_pubkey, slug)
- CHECK: operator_pubkey ~ '^[0-9a-f]{64}$'
- CHECK: slug ~ '^[a-z0-9-]{2,63}$'
- CHECK: source IN ('relay','peer_set','manual','hello','self')
- CHECK: proof_status IN ('unchecked','proved','failed')
- CHECK: peer_status IN ('none','pending','active','blocked')

> Note: every instance keeps its own list. `proof_status` records whether the org's claimed
> address was proved, and `peer_status` records whether this instance federates with it.

## **`org_verifications`** — this Host's private "I verified this org" list.

| Column | Type | Nullable | Default |
|---|---|---|---|
| org_id | bigint | NOT NULL | |
| verified_by | bigint | | |
| note | text | | |
| created_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (org_id)
- FOREIGN KEY (org_id) → federation_orgs(id) ON DELETE CASCADE
- FOREIGN KEY (verified_by) → users(id) ON DELETE SET NULL

> Note: `note` never leaves the instance.

## **`peer_verification_lists`** — cached signed verification lists served by approved peers.

| Column | Type | Nullable | Default |
|---|---|---|---|
| org_id | bigint | NOT NULL | |
| event | jsonb | NOT NULL | |
| coords | text[] | NOT NULL | '{}' |
| list_created_at | bigint | NOT NULL | |
| fetched_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (org_id)
- FOREIGN KEY (org_id) → federation_orgs(id) ON DELETE CASCADE

## **`federation_state`** — singleton: federation sync and publish bookkeeping.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | smallint | NOT NULL | |
| last_published_set_id | text | | |
| last_published_coords | text[] | NOT NULL | '{}' |
| last_sync_at | timestamptz | | |
| last_sync_error | text | | |

- PRIMARY KEY (id); CHECK (id = 1) — singleton row

# Lawyer-specific action tables

## **`matters`** — a case: one client, the lawyer currently handling it, and its lifecycle. This
is the entity that ties a client to the work done for them; documents, referrals and pro-bono
requests all hang off it rather than re-deriving the relationship each their own way.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| client_id | integer | NOT NULL | |
| lawyer_id | integer | NOT NULL | |
| title | text | NOT NULL | |
| description | text | | |
| status | character varying(20) | NOT NULL | 'open' |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| closed_at | timestamptz | | |

- PRIMARY KEY (id)
- CHECK: status IN ('open','closed')
- CHECK: closed_at IS NULL OR status = 'closed'
- FOREIGN KEY (client_id) → users(id) ON DELETE CASCADE
- FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE RESTRICT
- INDEX on (lawyer_id, status) — the lawyer's open caseload
- INDEX on (client_id)

> Note: matters are opened by the system, not by a form. A slot that becomes `booked` for a client
> joins that client's open matter with that lawyer, or opens one (a database trigger, so it holds
> for every writer — the main backend and the paywall both book slots). Approving a pro-bono
> request opens one too. A client can hold several matters with the same lawyer; the trigger
> attaches to the most recent open one.

> Note: `lawyer_id` is the lawyer handling the matter **now**, not a permanent author. When a
> referral is accepted the matter moves to the new lawyer and `referrals` keeps the handover
> history, so the current owner is never ambiguous and the chain of custody isn't lost.
> `ON DELETE RESTRICT` on that FK is deliberate — an account with live matters can't be erased
> out from under a client.

## **`lawyer_time_slots`** — booking slots (available/booked/pending/cancelled).

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| lawyer_id | bigint | NOT NULL | |
| client_id | bigint | | |
| start_time | timestamptz | NOT NULL | |
| end_time | timestamptz | NOT NULL | |
| status | character varying(20) | NOT NULL | |
| reason | text | | |
| created_at | timestamptz | | CURRENT_TIMESTAMP |
| updated_at | timestamptz | | CURRENT_TIMESTAMP |
| attorney_confirmed | boolean | NOT NULL | false |
| reserved_until | timestamptz | | |
| matter_id | bigint | | |
| lapsed_at | timestamptz | | |

- PRIMARY KEY (id)
- CHECK: status IN ('booked','unavailable','cancelled','pending')
- CHECK: end_time > start_time
- UNIQUE INDEX `ux_lawyer_slot_active` ON (lawyer_id, start_time, end_time) WHERE status IN
  ('booked','pending') — one active slot per lawyer/time
- FOREIGN KEY (matter_id) → matters(id) ON DELETE SET NULL
- INDEX on (client_id, start_time, id) — a client's bookings
- INDEX on (matter_id) WHERE matter_id IS NOT NULL
- TRIGGER `trg_lawyer_time_slots_app_event` (INSERT, DELETE) and
  `trg_lawyer_time_slots_app_event_update` (UPDATE that changes a value) → `booking.updated` with
  `booking_id`, for the old and new `lawyer_id` and `client_id`

> Note: the `*_app_event` triggers here and on `booking_reschedule_requests`, `refund_requests`,
> `notifications`, `probono_requests`, `screening_submissions` and `referrals` call
> `notify_app_event`, which sends `pg_notify('app_events', {"type", "user_ids", ...})` (migration
> 133). The backend LISTENs and forwards each event over SSE (`GET /api/events`) to the named
> users' open pages, so booking screens and bells update without a reload. Triggers rather than
> handler calls because these tables are written from many places, paywall included; NOTIFY is
> delivered only on commit.

> Note: `matter_id` is nullable on purpose — an unavailability block never has one, and neither
> does a slot that is not yet `booked`. It is set automatically when the slot becomes `booked`
> for a client (trigger `trg_booking_attach_matter`), which attaches it to that client's open
> matter with the lawyer or opens one.

> Note: `lapsed_at` (migration 151) is set by the hold sweeper when it cancels a hold that ran out
> unpaid, so the client's card reads "Expired · not paid" rather than "Cancelled". `reason` can't
> carry it: the client's screens show `reason` as the booking's subject.

> Note: payment-rail settlement fields live in `slot_payments` below, not here — they are
> mutually exclusive per row (only one or two are ever non-NULL, depending on which payment rail
> was used), so keeping them here would add a nullable column for every rail and mix
> payment-settlement concerns into a table whose job is booking/scheduling.

## **`slot_payments`** — 1:1 payment-settlement detail for a booking, split out of
`lawyer_time_slots` so a new payment rail doesn't mean another nullable column on the core
scheduling table.

| Column | Type | Nullable | Default |
|---|---|---|---|
| slot_id | bigint | NOT NULL | |
| payment_tier | character varying(32) | | |
| lightning_payment_hash | text | | |
| payment_proof_key | text | | |
| invoice_id | integer | | |
| onchain_payment_id | integer | | |

- PRIMARY KEY (slot_id)
- FOREIGN KEY (slot_id) → lawyer_time_slots(id) ON DELETE CASCADE
- UNIQUE INDEX `ux_slot_payments_invoice_id` ON (invoice_id) WHERE invoice_id IS NOT NULL
- UNIQUE INDEX `ux_slot_payments_onchain_payment_id` ON (onchain_payment_id) WHERE onchain_payment_id IS NOT NULL

## **`booking_reschedule_requests`** — client-proposed reschedule of an existing booking; the
booking's actual `start_time`/`end_time` only change once the lawyer accepts.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| slot_id | bigint | NOT NULL | |
| requested_by_user_id | bigint | | |
| requested_start_time | timestamptz | NOT NULL | |
| requested_end_time | timestamptz | NOT NULL | |
| status | character varying(16) | NOT NULL | 'pending' |
| reason | text | | |
| decided_at | timestamptz | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |

- PRIMARY KEY (id)
- CHECK: status IN ('pending','accepted','declined','withdrawn')
- CHECK: requested_end_time > requested_start_time
- UNIQUE partial INDEX `ux_brr_one_pending_per_slot` ON (slot_id) WHERE status = 'pending'
- FOREIGN KEY (slot_id) → lawyer_time_slots(id) ON DELETE CASCADE
- FOREIGN KEY (requested_by_user_id) → users(id) ON DELETE SET NULL
- TRIGGER `trg_booking_reschedule_requests_app_event` (INSERT, DELETE) and
  `trg_booking_reschedule_requests_app_event_update` (UPDATE that changes a value) →
  `booking.updated` for the slot's lawyer and client (see `lawyer_time_slots`)

## **`refund_requests`** — lightweight "this booking needs a refund" record. The platform is
non-custodial (Lightning money always lands with the lawyer; on-chain funds are forwarded to
the lawyer within ~60s), so refunds are lawyer-paid and platform-brokered — the platform never
takes custody of the refund either. `amount_sats`/`original_rail`/`original_payment_tier` are a
snapshot, not a live join, since `invoices` rows are hard-deleted on expiry. Manual-proof
payment tiers (`payment_proof_key` set, or `lud16_manual_confirm`/`external_zap_only`)
intentionally get no row here — there is no automated verification for that rail.

Two refund models share the table. An old Lightning payment (`source_invoice_id`) is refunded
through the lawyer's LNURL mint and verified (`refund_bolt11`, `verification_method`, LUD-21 /
NIP-57 / preimage). An on-chain or XBTPay Lightning payment (`source_onchain_payment_id`) is
relayed, not verified: the client pastes `refund_destination`, the lawyer pays it and says it
was paid, which settles it on either rail (`settled`, `settled_at`; migrations 134 and 139). From
migration 136 to 139 an on-chain one went through `marked_paid` and `confirming` while the paywall's
watcher followed the payment on the chain; 139 settled every row left there, and nothing writes those
two statuses or the watch columns any more. They stay until a later migration drops them.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| slot_id | bigint | NOT NULL | |
| client_id | bigint | | |
| lawyer_id | bigint | | |
| original_rail | character varying(16) | NOT NULL | |
| original_payment_tier | text | | |
| amount_sats | bigint | NOT NULL | |
| source_invoice_id | integer | | |
| source_onchain_payment_id | integer | | |
| cancelled_by | character varying(16) | NOT NULL | |
| destination_lnaddr | text | | |
| refund_bolt11 | text | | |
| refund_payment_hash | text | | |
| verify_url | text | | |
| verification_method | text | | |
| status | character varying(32) | NOT NULL | 'pending' |
| settled_at | timestamptz | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| nip57_zapper_pubkey | text | | |
| refund_destination | text | | |
| destination_given_at | timestamptz | | |
| marked_paid_at | timestamptz | | |
| refund_watch_from_height | integer | | |
| refund_txid | text | | |
| refund_received_sats | bigint | | |
| refund_confirmations | integer | NOT NULL | 0 |
| refund_confirmations_required | integer | | |

> Note: `marked_paid_at` is when the lawyer said they paid, shown in the lawyer's record.
> `refund_watch_from_height`, `refund_txid`, `refund_received_sats` and `refund_confirmations*` were
> written by the removed chain watcher (136 to 139) and are kept only for rows it followed; the
> screens still show the transaction of such a settled refund.

- PRIMARY KEY (id)
- CHECK `rr_status_check`: status IN ('needs_client_lightning_address','pending','awaiting_payment',
  'settled','cancelled','needs_client_destination','awaiting_original_confirmation','marked_paid',
  'confirming')
- CHECK: original_rail IN ('lightning','onchain')
- CHECK `rr_cancelled_by_check`: cancelled_by IN ('client','lawyer','system') — 'system' (migration
  151) is a refund the paywall's XBTPay watcher opened for a payment that arrived but couldn't book
- UNIQUE partial INDEX `ux_rr_one_open_per_slot` ON (slot_id) WHERE status <> 'cancelled'
- INDEX `idx_refund_requests_chain_watch` ON (status) WHERE status IN ('pending','marked_paid','confirming')
- FOREIGN KEY (slot_id) → lawyer_time_slots(id) ON DELETE CASCADE
- FOREIGN KEY (client_id) → users(id) ON DELETE SET NULL
- FOREIGN KEY (lawyer_id) → users(id) ON DELETE SET NULL
- TRIGGER `trg_refund_requests_app_event` (INSERT, DELETE) and
  `trg_refund_requests_app_event_update` (UPDATE that changes a value) → `booking.updated` for the
  slot's parties and this row's `lawyer_id`, `client_id` (see `lawyer_time_slots`)

## **`referrals`** — lawyer-to-lawyer matter referral, backing the Counsel tab's "Refer a
matter" button. Models a referral as (referring lawyer, referred-to lawyer, the `matters` row
being handed over, note). The matter is a real case entity; an earlier version used one of the
referring lawyer's bookings as a stand-in because no case entity existed yet.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| referring_lawyer_id | integer | NOT NULL | |
| referred_to_lawyer_id | integer | NOT NULL | |
| matter_id | bigint | NOT NULL | |
| note | text | | |
| status | character varying(20) | NOT NULL | 'pending' |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| responded_at | timestamptz | | |

- PRIMARY KEY (id)
- CHECK: status IN ('pending','accepted','declined')
- CHECK: referring_lawyer_id <> referred_to_lawyer_id (no self-referral)
- UNIQUE (matter_id, referred_to_lawyer_id) — the same matter can't be referred to the same
  colleague twice; re-referring to a *different* colleague after a decline stays allowed
- FOREIGN KEY (referring_lawyer_id) → users(id) — RESTRICT (default), not CASCADE, so an
  account with referral history can't be silently erased out from under one
- FOREIGN KEY (referred_to_lawyer_id) → users(id) — RESTRICT (default)
- FOREIGN KEY (matter_id) → matters(id) ON DELETE CASCADE
- TRIGGER `trg_referrals_app_event` (INSERT, DELETE) and `trg_referrals_app_event_update` (UPDATE
  that changes a value) → `activity.updated` for both lawyers (see `lawyer_time_slots`)

> Note: a referral hands over a `matters` row, not a booking. Accepting one moves
> `matters.lawyer_id` to the referred-to lawyer; this table is the audit trail of that handover.

## **`probono_requests`** — a pro-bono request directed at a specific lawyer, with up to two
supporting documents. That lawyer approves or rejects it.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| client_id | integer | NOT NULL | |
| lawyer_id | integer | NOT NULL | |
| matter_id | bigint | | |
| document1 | text | | |
| document2 | text | | |
| status | character varying(20) | NOT NULL | 'pending' |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |

- PRIMARY KEY (id)
- CHECK: status IN ('pending','approved','rejected')
- CHECK: matter_id IS NULL OR status = 'approved'
- FOREIGN KEY (client_id) → users(id) ON DELETE CASCADE
- FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- FOREIGN KEY (matter_id) → matters(id) ON DELETE SET NULL
- TRIGGER `trg_probono_requests_app_event` (INSERT, DELETE) and
  `trg_probono_requests_app_event_update` (UPDATE that changes a value) → `activity.updated` for
  `lawyer_id` and `client_id` (see `lawyer_time_slots`)

> Note: the request precedes the case, so `matter_id` is nullable and only set once the lawyer
> approves and a `matters` row opens — that's what the CHECK enforces. `client_id` is who asked;
> `lawyer_id` is who was asked and whose decision it is.

## **`case_documents`** — per-matter case/document records. `docs` holds the Quill HTML loaded
into the shared Y.js editor by the in-session document picker.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | integer | NOT NULL | |
| ticket_number | integer | | |
| name | text | | |
| description | text | | |
| docs | text | | |
| image | text | | |
| matter_id | bigint | NOT NULL | |
| created_at | timestamptz | | now() |

- PRIMARY KEY (id)
- FOREIGN KEY (matter_id) → matters(id) ON DELETE CASCADE
- INDEX on (matter_id)

> Note: unrelated to `support_tickets`, despite both having been called "tickets" historically —
> that one is bug reports filed to a GitHub outbox, this one is case material.
>
> There is no `lawyer_id` here: the owning lawyer is `matters.lawyer_id`, so storing it again
> would be a transitive dependency that could disagree with the matter after a referral hands it
> over. Scoping a document to its case rather than to a lawyer is also what lets the document
> follow the matter automatically.

## **`screening_submissions`** — certificate-of-indigency / pro-bono request, reviewed by the assigned lawyer.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| client_id | integer | NOT NULL | |
| lawyer_id | integer | NOT NULL | |
| certificate_key | text | | |
| status | character varying(20) | NOT NULL | 'pending' |
| reviewer_notes | text | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| form_data | jsonb | | |
| form_soft_deleted_at | timestamptz | | |
| signed_declaration_key | text | | |
| client_country | character varying(2) | | |
| location_check | character varying(20) | | |
| reason | text | | |
| form_downloaded_at | timestamptz | | |

- PRIMARY KEY (id)
- CHECK: status IN ('pending','approved','rejected')
- CHECK: location_check IN ('in_philippines','outside_philippines','not_checked')
- CHECK: certificate_key IS NOT NULL OR (client_country IS NOT NULL AND client_country <> 'PH')
- FOREIGN KEY (client_id) → users(id) ON DELETE CASCADE
- FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- INDEX on (client_id, created_at DESC)
- INDEX on (lawyer_id, status, created_at DESC)
- INDEX on (signed_declaration_key) WHERE signed_declaration_key IS NOT NULL
- TRIGGER `trg_screening_submissions_app_event` (INSERT, DELETE) and
  `trg_screening_submissions_app_event_update` (UPDATE that changes a value) → `activity.updated`
  for `lawyer_id` and `client_id` (see `lawyer_time_slots`)

> Note: `form_data` holds a filled-out pro-bono request form. Its nullability *is* the
> discriminator between the two kinds of submission — NULL means a plain
> certificate-of-indigency submission, non-NULL means a pro-bono request — so no separate `kind`
> column is needed. The uploaded file reuses `certificate_key` either way.

> Note: screening is wholly human. The ML columns (`classification_*`, `ml_model_version`,
> `processing_*`, `requeue_count`) were dropped with the on-device model (migration 088). The
> lawyer reads the documents and decides.

> Note: a Certificate of Indigency is a Philippine document, so it is required only for a client
> in the Philippines or with no country set. That is what the `certificate_key` CHECK enforces.
> Elsewhere the client gives a `reason` instead. `client_country` is copied from
> `users.country` when the request is made. `location_check` records whether the client's device
> was in the Philippines when asking (never its coordinates), so the reviewing lawyer can see it.

> Note: `form_soft_deleted_at` is set when the lawyer decides. The retention sweep hard-deletes
> `form_data` a fixed time later, and this column is that clock, not `updated_at`, which any later
> write would reset. `signed_declaration_key` is the signed, printed declaration. It used to live
> only inside `form_data`, but document access only presigns keys some column tracks, and
> clearing the form would have orphaned the object.

> Note: `form_downloaded_at` (migration 137) is set the first time a lawyer saves an approved
> form's files, via `POST /screening/submissions/{id}/downloaded`. NULL means still unsaved. It
> is stamped with `COALESCE(form_downloaded_at, NOW())`, so re-downloading an already-saved form
> never moves it — the attorney portal's expiry countdown reads this to show which approved
> forms still need saving before the retention sweep clears `form_data`.

## **`calendar_sources`** - a user's existing calendar, connected by link
| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | nextval(seq) |
| lawyer_id | integer | NOT NULL | |
| label | text | NOT NULL | 'Calendar' |
| kind | text | NOT NULL | 'ics' |
| url_enc | bytea | NOT NULL | |
| fallback_tz | text | NOT NULL | 'UTC' |
| detail_level | text | NOT NULL | 'busy' |
| enabled | boolean | NOT NULL | true |
| etag | text | | |
| last_modified | text | | |
| last_attempt_at | timestamptz | | |
| last_ok_at | timestamptz | | |
| last_full_at | timestamptz | | |
| last_error | text | | |
| created_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id);
- FOREIGN KEY (lawyer_id) → users(id) ON DELETE CASCADE
- CHECK `calendar_sources_kind_check`: kind is 'ics', 'csv' or 'json' (the reader the worker uses)
- CHECK `calendar_sources_detail_check`: detail_level is 'busy' or 'full'
- CHECK `calendar_sources_label_check`: label is 1 to 60 characters
- CHECK `calendar_sources_error_check`: last_error is NULL or one of unreachable, http, invalid, too_large, unsafe_url, storage, config
- INDEX `ix_calendar_sources_lawyer` on (lawyer_id)
- INDEX `ix_calendar_sources_due` on (last_attempt_at NULLS FIRST) WHERE enabled

> Note: a lawyer pastes the ICS link of the calendar they already keep (Google Calendar, Outlook,
> the firm's website) and the calendar-sync worker reads it every few minutes into
> `external_blocks`. The link is a secret (Google's "secret address" works without a login), so
> `url_enc` holds it as `nonce || AES-256-GCM` under `CHAT_ENCRYPTION_KEY`, like the other
> per-lawyer secrets; the API shows only its host, and logs never carry it. `detail_level` 'busy'
> keeps start and end only; 'full' also keeps title and meeting link. `etag` and `last_modified`
> let the next fetch ask "changed?" and get a cheap 304. `last_ok_at` is the last run that
> succeeded, and it is what a "last synced" warning is computed from; a failing source keeps its
> last good blocks and records a short `last_error` code, never text from the source.
> `last_attempt_at` is set when the worker claims a source, which is also how two replicas avoid
> fetching the same one.
>
> `lawyer_id` is the owning user. It was a lawyer profile until migration 150; a Host or paralegal
> can now connect a calendar too, shown to them alone in their Calendar tab and never on a
> booking page. The column keeps its name so the previous image still runs. The worker reads
> only sources whose owner is a lawyer, host or paralegal.

## **`external_blocks`** - busy time read from a lawyer's calendar source
| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | nextval(seq) |
| source_id | bigint | NOT NULL | |
| external_id | text | NOT NULL | |
| start_time | timestamptz | NOT NULL | |
| end_time | timestamptz | NOT NULL | |
| all_day | boolean | NOT NULL | false |
| tentative | boolean | NOT NULL | false |
| title | text | | |
| link | text | | |

- PRIMARY KEY (id);
- FOREIGN KEY (source_id) → calendar_sources(id) ON DELETE CASCADE
- UNIQUE `external_blocks_source_external_key` (source_id, external_id)
- CHECK `external_blocks_window_check`: end_time > start_time
- INDEX `ix_external_blocks_window` on (source_id, end_time)

> Note: one row per event, or per occurrence of a repeating event, in the lawyer's own calendar.
> `external_id` is the source's id (the ICS UID, plus the occurrence's start for one repeat), so
> a moved event updates its row and a deleted or cancelled one is removed; cancelled events
> never get a row. `end_time` is exclusive, so an event ending at 10:00 doesn't block a slot
> starting at 10:00. The calendar endpoints return these rows with a negative `id`, so they can
> never collide with a `calendar_events` or `lawyer_time_slots` id. `title` and `link` are filled
> only when the source's `detail_level` is 'full', and only the lawyer's own calendar returns
> them; the public booking page gets times only.

## **`calendar_write_targets`** - a calendar MoreInLaw writes a lawyer's bookings into
| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | nextval(seq) |
| lawyer_id | integer | NOT NULL | |
| kind | text | NOT NULL | 'caldav' |
| credential_enc | bytea | NOT NULL | |
| target_host | text | NOT NULL | |
| state | text | NOT NULL | 'active' |
| paused_reason | text | | |
| wanted_at | timestamptz | NOT NULL | now() |
| last_attempt_at | timestamptz | | |
| last_ok_at | timestamptz | | |
| last_error | text | | |
| created_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id);
- FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- UNIQUE (lawyer_id)
- CHECK `calendar_write_targets_kind_check`: kind is 'caldav'
- CHECK `calendar_write_targets_state_check`: state is 'active', 'paused' or 'removing'
- CHECK `calendar_write_targets_paused_check`: paused_reason is set exactly when state is 'paused', and is 'auth' or 'config'
- CHECK `calendar_write_targets_error_check`: last_error is NULL or one of auth, unreachable, http, rate_limited, invalid, too_large, storage, config
- INDEX `ix_calendar_write_targets_due` on (last_attempt_at NULLS FIRST) WHERE state <> 'paused'

> Note: two-way calendar sync, off until a lawyer connects a calendar. The worker writes the
> lawyer's own bookings into it, so they appear in the firm's calendar without anyone copying
> them by hand, and never edits or deletes an event it did not write. `credential_enc` holds the
> calendar address, username and app password as `nonce || AES-256-GCM` under
> `CHAT_ENCRYPTION_KEY`; the API shows only `target_host`. A rejected credential sets `state` to
> 'paused' with `paused_reason` 'auth' and alerts the lawyer; reading the lawyer's calendar keeps
> working, and connecting again clears the pause. 'removing' means the lawyer turned it off and
> asked for MoreInLaw's events to be deleted from the calendar first. `wanted_at` is stamped
> when one of the lawyer's bookings changes, so the worker runs this target soon instead of
> waiting for its periodic pass; `last_attempt_at` is also how two replicas avoid running the
> same target.

## **`calendar_written_events`** - which calendar event each booking was written as
| Column | Type | Nullable | Default |
|---|---|---|---|
| target_id | bigint | NOT NULL | |
| booking_id | bigint | NOT NULL | |
| remote_href | text | NOT NULL | |
| etag | text | | |
| start_time | timestamptz | NOT NULL | |
| end_time | timestamptz | NOT NULL | |
| title_hash | bigint | NOT NULL | |
| link_hash | bigint | NOT NULL | |
| gone_at_target | timestamptz | | |
| updated_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (target_id, booking_id)
- FOREIGN KEY (target_id) → calendar_write_targets(id) ON DELETE CASCADE

> Note: one row per booking written to a target, so a reschedule updates the same event and a
> cancellation deletes it. `booking_id` is a `lawyer_time_slots` id with no foreign key on
> purpose: when a booking row is deleted (deleting a user), this row must survive so the event
> at the target can still be removed. `start_time`, `end_time` and the two hashes record what was
> last written, as hashes so no title or link is stored here. `gone_at_target` is set when the
> firm deleted the event; MoreInLaw then does not re-create it and alerts the lawyer once,
> because cancelling a client's booking only happens in MoreInLaw.

# Host-specific action tables
## **`affidavit_screening_submissions`** — lawyer verification submissions (affidavit, ID card, selfie), reviewed by the Host or a paralegal.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| lawyer_id | integer | | |
| affidavit_key | text | | |
| id_card_key | text | | |
| full_name | text | NOT NULL | |
| country | text | NOT NULL | |
| address | text | NOT NULL | |
| lawyer_registry_website | text | | |
| status | character varying(20) | NOT NULL | 'pending' |
| reviewer_notes | text | | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| selfie_key | text | | |
| generic_verification_state | character varying(20) | NOT NULL | 'not_applicable' |
| generic_verification_matched | boolean | | |
| generic_verification_confidence | double precision | | |
| generic_verification_source_url | text | | |
| generic_verification_checked_at | timestamptz | | |
| face_match_distance | double precision | | |
| verified_registry_url | text | | |
| wrapped_file_key | bytea | | |
| key_version | smallint | | |
| key_destroyed_at | timestamptz | | |
| reviewed_hash | text | | |
| manifest | jsonb | | |
| manifest_event_id | text | | |
| roll_number_hmac | text | | |
| watermark_hash | text | | |
| watermark_file_key | bytea | | |
| watermark_key_version | smallint | | |
| watermark_affidavit_key | text | | |
| watermark_id_card_key | text | | |
| watermark_files | jsonb | | |
| matched_watermark_submission_id | bigint | | |
| watermark_issuer | text | | |
| watermark_fetched_at | timestamptz | | |
| watermark_last_fetched_at | timestamptz | | |
| watermark_fetch_count | integer | NOT NULL | 0 |

- PRIMARY KEY (id)
- CHECK: status IN ('pending','approved','rejected')
- FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- INDEX on (lawyer_id, status, created_at DESC)
- INDEX on (manifest_event_id) WHERE manifest_event_id IS NOT NULL
- INDEX on (watermark_hash) WHERE watermark_hash IS NOT NULL

> Note: the ML columns (`classification_*`, `compliance_fields`, `ml_model_version`,
> `processing_*`, `requeue_count`) were dropped with the on-device model (migration 088). Review
> is wholly human.

> Note: evidence is encrypted. Files arrive encrypted under a random per-submission key, which is
> stored only as `wrapped_file_key`, wrapped under `EVIDENCE_MASTER_KEY` (`key_version` names which
> master key). The identity bucket keeps the ciphertext for about six months, so destroying the
> wrapped key (`key_destroyed_at`) is what makes a decided submission unreadable at once.
> `reviewed_hash` is the SHA-256 of what the reviewer saw, kept for audit after the files go.
> `affidavit_key` and `id_card_key` are nullable because the evidence sweep clears them. All of
> these are NULL on rows from the old plaintext flow.

> Note: `manifest` is the full lawyer-signed event behind a submission made from the MIL - Offline
> app, kept as proof of what was submitted. The wrapped key travels outside it, and the event
> commits to it by hash. The `manifest_event_id` index stops a replayed manifest from creating a
> second submission. `roll_number_hmac` is the keyed hash that links the submission to
> `lawyer_profiles.roll_number_hmac`.

> Note: on approval the affidavit and ID card are stamped, encrypted under a fresh key and handed
> to the lawyer. Only the hash of the stamped plaintext (`watermark_hash`, published as the badge's
> `x` tag) and the wrapped key are kept, and the evidence shred destroys that key with the
> originals. `watermark_files` lists each stamped file's kind, mime type and SHA-256.
> `matched_watermark_submission_id` points at an earlier submission whose stamped copy this one's
> files hash to. `watermark_issuer` is the key named by a valid stamp QR found in them, from this
> instance or another. `watermark_fetched_at`, `watermark_last_fetched_at` and
> `watermark_fetch_count` are the download receipt.

## **`persona_tab_permissions`** — runtime matrix: which dashboard tabs each role can use, a real
backend authorization source.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| role | character varying(20) | NOT NULL | |
| tab_key | character varying(40) | NOT NULL | |
| enabled | boolean | NOT NULL | true |
| updated_by_user_id | integer | | |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |

- PRIMARY KEY (id)
- CHECK: role IN ('host','paralegal', 'tech')
- CHECK: role <> 'host' OR enabled (anti-lockout)
- FOREIGN KEY (updated_by_user_id) → users(id) ON DELETE SET NULL
- UNIQUE INDEX `uq_persona_tab_permissions_role_tab` ON (role, tab_key)

## **`audit_logs`** — structured security/compliance event log.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| occurred_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| category | character varying(20) | NOT NULL | |
| event_type | text | NOT NULL | |
| severity | character varying(10) | NOT NULL | 'info' |
| actor_user_id | integer | | |
| actor_npub | text | | |
| actor_role | character varying(20) | | |
| message | text | NOT NULL | |
| details | jsonb | | |

- PRIMARY KEY (id)
- CHECK: category IN ('auth','account_admin','ticket','sla','badge','session','attachment','other') OR category ~ '^x_[a-z0-9_]+$'
- CHECK: severity IN ('debug','info','warning','error','critical')
- FOREIGN KEY (actor_user_id) → users(id) ON DELETE SET NULL
- INDEX on (category); INDEX on (severity); INDEX on (occurred_at)
- INDEX on (category, occurred_at DESC)
- INDEX on ((details ->> 'lawyer_npub'), occurred_at DESC) WHERE category = 'badge' AND
  event_type IN ('badge.requested','badge.request_approved','badge.request_rejected')

> Note: writes are fire-and-forget, so a `category` missing from the CHECK silently drops the
> event. Any migration that widens the list must write the full union of every category in use plus
> the `x_` firm-category arm (`^x_[a-z0-9_]+$`, up to 20 chars).

## **`account_badges`** — server-authoritative badge record (all vouched-for roles) + JPEG.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| npub | text | NOT NULL | |
| badge_type | text | NOT NULL | |
| issued_at | timestamptz | NOT NULL | now() |
| badge_image | text | NOT NULL | |
| submission_id | bigint | | |
| badge_version | smallint | NOT NULL | 1 |
| nostr_event_id | character varying(64) | | |
| revoked_at | timestamptz | | |
| nip58_award_event_id | character varying(64) | | |
| nip58_badge_coordinate | character varying(128) | | |
| nostr_delivery_status | character varying(20) | NOT NULL | 'pending' |
| nostr_delivery_attempts | integer | NOT NULL | 0 |
| nostr_last_attempt_at | timestamptz | | |
| nostr_next_attempt_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| nostr_last_error | text | | |
| retired_npub | text | | |
| retired_reviewed_hash | text | | |

- PRIMARY KEY (id)
- CHECK: badge_type IN ('lawyer','paralegal','host')
- CHECK: nostr_delivery_status IN ('pending','in_flight','delivered','failed','abandoned')
- FOREIGN KEY (npub) → users(npub) ON UPDATE CASCADE ON DELETE CASCADE
- FOREIGN KEY (submission_id) → affidavit_screening_submissions(id) ON DELETE SET NULL
- UNIQUE INDEX `uq_account_badges_active` ON (npub) WHERE revoked_at IS NULL
- INDEX on (npub)
- INDEX on (nostr_next_attempt_at) WHERE nostr_delivery_status IN ('pending','failed') — the outbox

> Note: a lawyer can move to a new key (see `lost_key_reports`). The move updates `users.npub`, and
> `ON UPDATE CASCADE` carries the badge rows with it. `retired_npub` and `retired_reviewed_hash`
> keep the old key on the retired badge, so its revocation can still be published after the move.

> Note: `nip58_award_event_id`/`nip58_badge_coordinate` are additive, best-effort NIP-58
> dual-publish support (kind-8 Badge Award id + the Host's kind-30009 Badge Definition
> coordinate) alongside the authoritative kind-30777 badge — both nullable, set once per lawyer.

> Note: the `nostr_*` columns are a delivery outbox for publishing the badge to relays, the same
> retry-with-backoff pattern `support_tickets` uses for its GitHub outbox — publishing is
> best-effort and must never block badge issuance itself.

## **`account_badge_relay_deliveries`** — what each relay answered for each badge publish.

| Column | Type | Nullable | Default |
|---|---|---|---|
| badge_id | bigint | NOT NULL | |
| relay_url | text | NOT NULL | |
| status | text | NOT NULL | 'pending' |
| attempts | integer | NOT NULL | 0 |
| last_error | text | | |
| next_attempt_at | timestamptz | NOT NULL | now() |
| delivered_at | timestamptz | | |

- PRIMARY KEY (badge_id, relay_url)
- CHECK: status IN ('pending','delivered','partial')
- FOREIGN KEY (badge_id) → account_badges(id) ON DELETE CASCADE
- INDEX `idx_account_badge_relay_deliveries_due` ON (next_attempt_at) WHERE status = 'pending'

> Note: added by migration 143. `account_badges` is marked `delivered` once any relay accepts, as
> before, because login renewal and the watermark re-send requeue only `delivered` rows. A relay
> that missed stays `pending` here and is retried on a later sweep, never inline, so a dead relay
> cannot hold up the queue. After the last attempt it becomes `partial`. The Host page's badge
> queue counts read this table.

## **`lawyer_account_batches`** — one row per bulk upload of lawyer accounts by the Host.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | nextval(...) |
| label | text | NOT NULL | |
| created_by_user_id | integer | | |
| created_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id)
- FOREIGN KEY (created_by_user_id) → users(id) ON DELETE SET NULL

> Note: added by migration 143. Groups the accounts in `provisioned_lawyer_accounts` for the Host's
> Accounts → Lawyer accounts list.

## **`provisioned_lawyer_accounts`** — a lawyer account the Host created, waiting to be claimed with a one-time code.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | nextval(...) |
| batch_id | bigint | NOT NULL | |
| full_name | text | NOT NULL | |
| group_label | text | | |
| email | text | | |
| code_hmac | text | NOT NULL | |
| code_expires_at | timestamptz | NOT NULL | |
| status | text | NOT NULL | 'awaiting' |
| roll_conflict_at | timestamptz | | |
| roll_source | text | | |
| ibp_name_mismatch | text | | |
| unverified_roll_hmac | text | | |
| user_id | integer | | |
| claimed_at | timestamptz | | |
| created_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id); UNIQUE (code_hmac)
- CHECK: btrim(full_name) <> '' AND length(full_name) <= 200
- CHECK: status IN ('awaiting','claimed','revoked')
- CHECK: roll_source IN ('ibp','typed')
- FOREIGN KEY (batch_id) → lawyer_account_batches(id) ON DELETE CASCADE
- FOREIGN KEY (user_id) → users(id) ON DELETE SET NULL
- INDEX on (batch_id, status, id); INDEX on (group_label); INDEX on (lower(full_name) text_pattern_ops) — name prefix search

> Note: added by migration 143. The code itself is never stored, only its HMAC under
> `CLAIM_CODE_HMAC_KEY`, so the table cannot be turned back into codes. No `users` row exists
> until the lawyer claims; the claim creates an approved lawyer with the Host's name as the
> verified name. "Expired" is not a status: it is computed from `code_expires_at` when read.
> `roll_conflict_at` flags a claim refused because another account holds the roll number.
> `roll_source` says where the claim's roll number came from: `ibp` when read from the QR on the
> lawyer's IBP card and found in IBP's records, `typed` when the QR or IBP failed and the lawyer
> typed it (the Host sees "Roll number not verified"). A typed roll, or one from a card
> whose IBP name differs from the Host's, is kept in `unverified_roll_hmac`, never in `lawyer_profiles`,
> so someone else's number cannot lock out the lawyer who later proves it with their own card. `ibp_name_mismatch` holds IBP's name only
> when it differs from the Host's; nothing else from the IBP check is stored.

## **`retired_lawyer_keys`** — npubs a lawyer replaced through "Change my key".

| Column | Type | Nullable | Default |
|---|---|---|---|
| npub | text | NOT NULL | |
| user_id | integer | | |
| retired_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (npub)
- FOREIGN KEY (user_id) → users(id) ON DELETE CASCADE

> Note: added by migration 143. `ensure_key_not_retired` refuses these npubs on every login and
> signup path with `KEY_REPLACED`, so an old key cannot sign back in after a change.

## **`lawyer_cleanup_worker_config`** / **`lawyer_cleanup_breaker_episode`** — singleton
config/circuit-breaker rows for a background lawyer-cleanup worker.

| Table | Column | Type | Nullable | Default |
|---|---|---|---|---|
| lawyer_cleanup_worker_config | id | smallint | NOT NULL | |
| | enabled | boolean | NOT NULL | false |
| | updated_by_user_id | integer | | |
| | updated_at | timestamptz | NOT NULL | now() |
| lawyer_cleanup_breaker_episode | id | smallint | NOT NULL | |
| | pool_size_at_start | bigint | NOT NULL | |
| | cumulative_deleted | bigint | NOT NULL | |
| | updated_at | timestamptz | NOT NULL | now() |

- Both: CHECK (id = 1) — singleton row
- lawyer_cleanup_worker_config: FOREIGN KEY (updated_by_user_id) → users(id)

# Payments

## **`invoices`** — Lightning invoice-based bookings (lawyer/platform fee split).

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | integer | NOT NULL | |
| lawyer_id | integer | NOT NULL | |
| lawyer_wallet | text | NOT NULL | |
| user_invoice | text | NOT NULL | |
| user_payment_hash | text | NOT NULL | |
| consultation_fee_sats | integer | NOT NULL | |
| platform_fee_sats | integer | NOT NULL | |
| amount_forwarded_to_lawyer_sats | integer | NOT NULL | |
| total_amount_sats | integer | NOT NULL | |
| paid | boolean | | false |
| forwarded_to_lawyer | boolean | | false |
| lawyer_invoice | text | | |
| lawyer_payment_hash | text | | |
| created_at | timestamptz | | CURRENT_TIMESTAMP |
| paid_at | timestamptz | | |
| forwarded_at | timestamptz | | |
| verification_attempts | integer | | 0 |
| forward_error | text | | |
| forward_attempts | integer | | 0 |
| last_forward_attempt | timestamptz | | |
| verify_url | text | | |
| direct_verification_method | text | | |
| nip57_zapper_pubkey | text | | |
| client_id | bigint | | |
| payment_tier | text | | |

- PRIMARY KEY (id)
- FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE

> **Normalization notes:**
> - The platform's own receiving wallet is **not** a column here. It would be the same value on
>   every row — not functionally dependent on `id`, `lawyer_id`, or anything else in the row — so
>   it lives in the singleton `platform_payment_config` (below), same pattern as
>   `host_github_config`.
> - `lawyer_wallet` and `amount_forwarded_to_lawyer_sats` are kept here even though they're
>   technically transitive/derivable (`lawyer_wallet` via `lawyer_id → lawyer_payment_methods`;
>   `amount_forwarded_to_lawyer_sats` = `total_amount_sats - platform_fee_sats`). This is
>   deliberate: `invoices` is a payment ledger, and a ledger row must freeze what the
>   wallet/amounts *were at the time of that invoice* — if a lawyer changes their wallet or a fee
>   formula changes later, historical invoices must not silently change with them. Same
>   snapshot-over-live-join reasoning as `refund_requests`.

## **`platform_payment_config`** — singleton: the platform's own receiving wallet for the
Lightning fee split. Kept out of `invoices` because it is a constant across every row rather than
a fact about any individual invoice.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | smallint | NOT NULL | 1 |
| platform_wallet | text | NOT NULL | |
| updated_by_user_id | integer | | |
| updated_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |

- CHECK (id = 1) — singleton row
- FOREIGN KEY (updated_by_user_id) → users(id) ON DELETE SET NULL

## **`btcpay_onchain_payments`** — on-chain payments: lawyers' BTCPay invoices and static-address requests.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | integer | NOT NULL | |
| lawyer_id | integer | NOT NULL | |
| btcpay_invoice_id | text | | |
| address | text | NOT NULL | |
| txid | text | | |
| amount_received_sats | bigint | | |
| platform_fee_sats | bigint | | |
| lawyer_amount_sats | bigint | | |
| paid | boolean | | false |
| forwarded | boolean | | false |
| forward_txid | text | | |
| forward_error | text | | |
| forward_attempts | integer | | 0 |
| last_forward_attempt | timestamptz | | |
| created_at | timestamptz | | CURRENT_TIMESTAMP |
| paid_at | timestamptz | | |
| forwarded_at | timestamptz | | |
| expires_at | timestamptz | NOT NULL | |
| client_id | bigint | | |
| expected_amount_sats | bigint | | |
| vout | integer | | |
| confirmations | integer | NOT NULL | 0 |
| created_height | integer | | |
| slot_id | bigint | | |
| watch_status | text | | |
| paid_via | text | | |
| bolt12_invoice | text | | |
| payment_hash | text | | |
| receipt_preimage | text | | |
| bridge_hold_invoice | text | | |
| bridge_xbt_invoice | text | | |
| bridge_incoming_msat | bigint | | |
| bridge_outgoing_msat | bigint | | |
| bridge_spread | numeric(6,5) | | |
| bridge_cltv_delta | integer | | |
| bridge_status | text | | |
| settled_at | timestamptz | | |
| resolution | text | | |

- PRIMARY KEY (id)
- UNIQUE (btcpay_invoice_id)
- FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- CHECK `btcpay_onchain_payments_watch_status_check`: watch_status IN ('awaiting', 'seen',
  'confirmed', 'expired', 'cancelled')
- CHECK `btcpay_onchain_payments_paid_via_check`: paid_via IS NULL OR IN ('onchain', 'lightning',
  'bridge')
- CHECK `btcpay_onchain_payments_bridge_status_check`: bridge_status IS NULL OR IN ('quoted', 'funded',
  'paid', 'expired', 'refunded', 'failed')
- CHECK `btcpay_onchain_payments_bridge_fields_check`: a bridge row (bridge_hold_invoice set) has
  watch_status NULL, a payment_hash, a bridge_status, and forwarded = TRUE
- CHECK `btcpay_onchain_payments_watched_fields_check`: a watched row (watch_status set) has
  expected_amount_sats and created_height, and forwarded = TRUE
- CHECK `btcpay_onchain_payments_payment_hash_check`: payment_hash IS NULL OR payment_hash ~
  '^[0-9a-f]{64}$'
- UNIQUE INDEX `ux_btcpay_onchain_payments_txid_vout` on (txid, vout) WHERE both are set
- UNIQUE INDEX `ux_btcpay_onchain_payments_open_address_amount` on (address,
  expected_amount_sats) WHERE watch_status IN ('awaiting', 'seen')
- UNIQUE INDEX `btcpay_onchain_payments_payment_hash_key` on (payment_hash) WHERE payment_hash IS
  NOT NULL
- INDEX `ix_btcpay_onchain_payments_bridge_open` on (id) WHERE bridge_status IN ('quoted', 'funded')
- CHECK `btcpay_onchain_payments_resolution_check`: resolution IS NULL OR IN ('booked', 'stray', 'dead')
- INDEX `ix_btcpay_onchain_payments_xbtpay_open` on (created_at) WHERE resolution IS NULL AND
  watch_status IS NULL AND bolt12_invoice IS NULL AND bridge_status IS NULL — the XBTPay watcher's scan

> Note: `resolution` (migration 151) is what the paywall's XBTPay watcher concluded about an
> XBTPay row, so it stops asking XBTPay: `booked` (it or the client's tab booked the held slot),
> `stray` (money arrived that couldn't book; a refund was opened for the client), `dead` (nothing
> arrived within 7 days). Static, Lightning offer and bridge rows keep it NULL.

> Note: BTCPay rows have a btcpay_invoice_id and leave watch_status NULL. Static-address rows
> (migration 125) have no invoice: the paywall's watcher matches a payment to the lawyer's own
> address by its exact expected_amount_sats, so open requests to one address never share an
> amount, and one output can fund only one request. forwarded = TRUE keeps the custodial
> forwarder from paying them out, since the money already went to the lawyer. Migration 127
> adds 'cancelled': a client releasing their hold frees the amount at once. Migration 134 adds
> paid_via, which rail actually paid an XBTPay invoice that offered both (static rows are
> 'onchain'), so a refund knows whether to ask the client for an address or an invoice. Migration
> 144 adds BOLT12 offer rows, recognised by bolt12_invoice IS NOT NULL (with btcpay_invoice_id
> NULL, address '' and watch_status NULL): payment_hash uniquely identifies the invoice and
> receipt_preimage is recorded once the client's receipt matches. Migration 145 adds bridge rows,
> recognised by bridge_hold_invoice IS NOT NULL: the client pays the BTC hold invoice from the
> lawyer's own bridge, which pays the lawyer's XBT invoice (bridge_xbt_invoice) on the same
> payment_hash. Only the paywall sets paid (paid_via 'bridge'), when that XBT invoice settles; the
> browser then books as on every other rail. bridge_status 'funded' means the client's BTC is held
> by the bridge while the lawyer's XBT invoice is still unpaid; 'refunded' means the bridge gave the
> client's BTC back (lawyer's node offline). watch_status stays NULL so the static watcher never
> scans them, and forwarded is TRUE for the same reason as static rows.

## **`unmatched_payments`** — payments to a lawyer's static address that matched no request.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | nextval('unmatched_payments_id_seq') |
| lawyer_id | integer | NOT NULL | |
| address | text | NOT NULL | |
| txid | text | NOT NULL | |
| vout | integer | NOT NULL | |
| amount_sats | bigint | NOT NULL | |
| height | integer | | |
| seen_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id)
- UNIQUE (txid, vout)
- FOREIGN KEY (lawyer_id) → users(id) ON DELETE CASCADE
- INDEX `ix_unmatched_payments_lawyer` on (lawyer_id, seen_at DESC)

> Note: migration 151 (sweep F10). The paywall's static watcher records a confirmed output to a
> watched address that no open request claims: a wrong amount, or a payment after its request
> lapsed. Nothing says who sent it, so it goes to the lawyer only (a `payment_unmatched`
> notification and a "Matched no booking" row in the Gain payment log); outputs a payment row
> already owns are never recorded. Only watched while the address has an open request.

## **`pro_bono_codes`** / **`pro_bono_monthly_usage`** — pro-bono code issuance and usage-cap
tracking.

| Table | Column | Type | Nullable | Default |
|---|---|---|---|---|
| pro_bono_codes | id | integer | NOT NULL | |
| | code | text | | |
| | lawyer_id | integer | NOT NULL | |
| | description | text | | |
| | valid_month | integer | NOT NULL | |
| | valid_year | integer | NOT NULL | |
| | is_used | boolean | | false |
| | used_by_user_id | integer | | |
| | created_at | timestamptz | | CURRENT_TIMESTAMP |
| | used_at | timestamptz | | |
| | reserved_client_id | integer | | |
| | screening_submission_id | bigint | | |
| | reserved_at | timestamptz | | |
| | code_hash | text | | |
| | code_kind | text | NOT NULL | 'legacy' |
| | code_issued_at_unix | bigint | | |
| | code_nonce | text | | |
| | counts_toward_limit | boolean | NOT NULL | true |
| pro_bono_monthly_usage | id | integer | NOT NULL | |
| | user_id | integer | NOT NULL | |
| | lawyer_id | integer | NOT NULL | |
| | booking_month | integer | NOT NULL | |
| | booking_year | integer | NOT NULL | |
| | code_id | integer | NOT NULL | |
| | booking_id | integer | | |
| | created_at | timestamptz | | CURRENT_TIMESTAMP |

- pro_bono_codes: PRIMARY KEY (id); CHECK valid_month 1–12; CHECK valid_year >= 2024
- pro_bono_codes: CHECK code_kind IN ('legacy','direct','submission')
- pro_bono_codes: UNIQUE (code); UNIQUE (screening_submission_id); UNIQUE INDEX on (code_hash)
- pro_bono_codes: INDEX on (lawyer_id, valid_month, valid_year) WHERE reserved_client_id IS NULL
  AND is_used = false — the claimable codes
- pro_bono_codes: FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- pro_bono_codes: FOREIGN KEY (used_by_user_id) → users(id) ON DELETE SET NULL
- pro_bono_codes: FOREIGN KEY (reserved_client_id) → users(id) ON DELETE SET NULL
- pro_bono_codes: FOREIGN KEY (screening_submission_id) → screening_submissions(id) ON DELETE SET NULL
- pro_bono_monthly_usage: PRIMARY KEY (id); FOREIGN KEY (lawyer_id) → lawyer_profiles(user_id) ON DELETE CASCADE
- pro_bono_monthly_usage: FOREIGN KEY (code_id) → pro_bono_codes(id) ON DELETE CASCADE
- pro_bono_monthly_usage: FOREIGN KEY (user_id) → users(id) ON DELETE CASCADE

> Note: `pro_bono_monthly_usage` is the record of each redemption. It has no unique key on
> (user_id, booking_month, booking_year): a client may redeem several codes in a month. The limit is
> on the lawyer's side, at most 10 unused codes at once (checked by the paywall handler).

> Note: codes are no longer stored. A code is derived with an HMAC (`PROBONO_CODE_HMAC_KEY`) from
> values kept on the row, and recomputed for display. Redemption looks up `code_hash`, the SHA-256
> of the normalised code. `code_kind` says which values it was derived from:
> - `direct`: the lawyer's own generator (`lawyer_id`, `code_issued_at_unix`, `code_nonce`).
> - `submission`: an approved request (`screening_submission_id`, `reserved_client_id`,
>   `lawyer_id`, `code_issued_at_unix`).
> - `legacy`: older random codes, whose plaintext is still in `code`. New rows leave `code` NULL.

> Note: `counts_toward_limit` decides whether a code uses up the lawyer's yearly limit
> (`lawyer_profiles.probono_annual_limit`, which stands for the Philippine Supreme Court's pro-bono
> requirement). A code given to a client outside the Philippines does not count.

# Chat & collaboration

## **`conversations`** — 1:1 pairing for the in-room session chat.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| user_a_id | integer | NOT NULL | |
| user_b_id | integer | NOT NULL | |
| created_at | timestamptz | NOT NULL | now() |
| last_message_at | timestamptz | | |

- PRIMARY KEY (id)
- UNIQUE (user_a_id, user_b_id)
- CHECK: user_a_id < user_b_id
- FOREIGN KEY (user_a_id) → users(id) ON DELETE CASCADE
- FOREIGN KEY (user_b_id) → users(id) ON DELETE CASCADE

> Note: the `user_a_id < user_b_id` CHECK paired with the UNIQUE constraint is what makes a pair
> canonical — it prevents the same two people holding two conversations with the operands
> swapped.

## **`chat_messages`** — encrypted-at-rest in-room session chat (AES-256-GCM).

The server holds the key and can decrypt these for compliance/audit export, so this is **not**
end-to-end encrypted. The separate end-to-end MLS chat has no tables in this schema at all — its
state lives client-side and its ciphertext travels over Nostr relays, never through the database.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| conversation_id | bigint | NOT NULL | |
| sender_user_id | integer | NOT NULL | |
| recipient_user_id | integer | NOT NULL | |
| content_ciphertext | bytea | NOT NULL | |
| content_nonce | bytea | NOT NULL | |
| enc_version | smallint | NOT NULL | 1 |
| created_at | timestamptz | NOT NULL | now() |
| delivered_at | timestamptz | | |
| read_at | timestamptz | | |

- PRIMARY KEY (id)
- FOREIGN KEY (conversation_id) → conversations(id) ON DELETE CASCADE
- FOREIGN KEY (sender_user_id) → users(id) ON DELETE CASCADE
- FOREIGN KEY (recipient_user_id) → users(id) ON DELETE CASCADE

## **`chat_gates`** — whether a lawyer lets a pro bono client message them.

| Column | Type | Nullable | Default |
|---|---|---|---|
| lawyer_id | integer | NOT NULL | |
| client_id | integer | NOT NULL | |
| allowed | boolean | NOT NULL | |
| updated_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (lawyer_id, client_id)
- FOREIGN KEY (lawyer_id) → users(id) ON DELETE CASCADE
- FOREIGN KEY (client_id) → users(id) ON DELETE CASCADE

> Note: a client with a pro bono request to a lawyer can only read that lawyer's messages until the
> lawyer taps Allow chat. No row means not allowed. A pair with no request is never gated, so the
> table holds only the lawyer's choices, not one row per pair. The request's status and any booking
> never open the gate: the lawyer decides. Messages travel over Nostr relays, which the server
> cannot stop, so the apps enforce this and the server only answers what the gate is
> (`api/chat_gate.rs`).

## **`blobs`** — chat attachment metadata (Blossom protocol), lifecycle-tracked.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| sha256 | text | NOT NULL | |
| size_bytes | bigint | NOT NULL | |
| mime_type | text | NOT NULL | |
| uploader_user_id | integer | NOT NULL | |
| conversation_id | bigint | | |
| uploaded_at | timestamptz | NOT NULL | now() |
| withdrawn_at | timestamptz | | |
| last_accessed_at | timestamptz | NOT NULL | now() |

- PRIMARY KEY (id)
- UNIQUE (sha256) — content-addressed, so the same bytes are stored once
- FOREIGN KEY (uploader_user_id) → users(id) ON DELETE CASCADE
- FOREIGN KEY (conversation_id) → conversations(id) ON DELETE SET NULL

## **`rooms`** — video/document session rooms. One room per lawyer.

| Column | Type | Nullable | Default |
|---|---|---|---|
| room_id | integer | NOT NULL | |
| room_name | character varying(255) | NOT NULL | |
| user_count | integer | NOT NULL | |
| active | boolean | NOT NULL | false |
| session_epoch | integer | NOT NULL | 1 |
| host_last_seen_at | timestamptz | | |

- PRIMARY KEY (room_id)
- FOREIGN KEY (room_id) → users(id) ON DELETE CASCADE

> Note: `room_id` **is** the owning lawyer's `users.id` — that shared key is why the primary key
> doubles as a foreign key, and it's what enforces one room per lawyer. `session_epoch` is
> bumped to invalidate the previous session's admissions and Y.js document scope when a room is
> reused for a new consultation. `host_last_seen_at` is the lawyer app's last presence heartbeat
> (`POST /api/presence/heartbeat`); "online" is a ping within 150 seconds, and logout clears it.

## **`room_admissions`** — time-boxed admission of a participant to a room.

| Column | Type | Nullable | Default |
|---|---|---|---|
| room_id | integer | NOT NULL | |
| user_id | integer | NOT NULL | |
| admitted_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| expires_at | timestamptz | NOT NULL | |
| session_epoch | integer | | |

- PRIMARY KEY (room_id, user_id)
- FOREIGN KEY (room_id) → rooms(room_id) ON DELETE CASCADE
- FOREIGN KEY (user_id) → users(id) ON DELETE CASCADE

> Note: `session_epoch` is the `rooms.session_epoch` the lawyer admitted this person in. A
> session's documents, chat, files and video link open only for the lawyer or someone admitted
> in the session the room is on now, so the next client's open booking cannot reach the previous
> client's session (audit H-04). NULL, on rows from before migration 142, never matches.

## **`room_guest_links`** — a lawyer's shared link into their video room, for guests with no account.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | nextval |
| room_id | integer | NOT NULL | |
| token_hash | character(64) | NOT NULL | |
| created_by | integer | NOT NULL | |
| created_at | timestamptz | NOT NULL | now() |
| expires_at | timestamptz | NOT NULL | |
| guest_user_id | integer | | |
| guest_npub | text | | |
| used_at | timestamptz | | |
| last_seen_at | timestamptz | | |
| closed_at | timestamptz | | |
| closed_reason | character varying(20) | | |

- PRIMARY KEY (id); UNIQUE (token_hash)
- CHECK: closed_reason IS NULL OR closed_reason IN ('revoked','session_ended','left')
- CHECK: expires_at > created_at
- INDEX on (room_id) WHERE closed_at IS NULL; INDEX on (guest_user_id) WHERE guest_user_id IS NOT NULL
- FOREIGN KEY (room_id) → rooms(room_id) ON DELETE CASCADE
- FOREIGN KEY (created_by) → users(id) ON DELETE CASCADE
- FOREIGN KEY (guest_user_id) → users(id) ON DELETE SET NULL

> Note: only the SHA-256 of the link token is stored; the token itself is shown to the lawyer once.
> Anyone with the link may open it; each guest gets a row in `room_guest_sessions`. `expires_at`
> limits only new guests. `guest_user_id`, `guest_npub`, `used_at` and `last_seen_at` belong to the
> old one-person link: no longer written, kept until a later migration drops them. Rules live in
> `services/guest_link.rs`.

## **`room_guest_sessions`** — one guest's visit through a shared guest link, so a reload can rejoin and leaving signs only them out.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | nextval |
| link_id | bigint | NOT NULL | |
| guest_user_id | integer | | |
| guest_npub | text | NOT NULL | |
| created_at | timestamptz | NOT NULL | now() |
| last_seen_at | timestamptz | NOT NULL | now() |
| closed_at | timestamptz | | |
| closed_reason | character varying(20) | | |

- PRIMARY KEY (id); UNIQUE (link_id, guest_npub)
- CHECK: closed_reason IS NULL OR closed_reason IN ('left','revoked','session_ended')
- INDEX on (guest_user_id) WHERE guest_user_id IS NOT NULL; INDEX on (link_id) WHERE closed_at IS NULL
- FOREIGN KEY (link_id) → room_guest_links(id) ON DELETE CASCADE
- FOREIGN KEY (guest_user_id) → users(id) ON DELETE SET NULL

> Note: `last_seen_at` moves with the guest page's one-minute renew ping; fifteen minutes without one
> ends the visit, though the same key may rejoin inside that window. Leaving, the lawyer revoking
> the link, or the meeting ending sets `closed_at` and deactivates the guest account.

## **`session_documents`** — index of binary files uploaded in a consultation's Documents tab.

| Column | Type | Nullable | Default |
|---|---|---|---|
| id | bigint | NOT NULL | |
| room_id | integer | NOT NULL | |
| session_epoch | integer | NOT NULL | |
| uploader_user_id | integer | NOT NULL | |
| file_key | text | NOT NULL | |
| filename | text | NOT NULL | |
| mime_type | text | NOT NULL | |
| size_bytes | bigint | NOT NULL | |
| created_at | timestamptz | NOT NULL | CURRENT_TIMESTAMP |
| deleted_at | timestamptz | | |

- PRIMARY KEY (id)
- UNIQUE (file_key)
- CHECK: size_bytes > 0 AND size_bytes <= 52428800 (50 MiB)
- FOREIGN KEY (room_id) → rooms(room_id) ON DELETE CASCADE
- FOREIGN KEY (uploader_user_id) → users(id) — RESTRICT (default)
- INDEX on (room_id, session_epoch, created_at) WHERE deleted_at IS NULL — the panel's query
- INDEX on (created_at) WHERE deleted_at IS NULL — the retention sweep
- INDEX on (deleted_at) WHERE deleted_at IS NOT NULL — the retention sweep's erase pass

> Note: this indexes the bytes, which outlive their list. The Yjs server keeps no copy of an
> upload, so a key held only in the CRDT would die with the process and leave objects that nothing
> can authorize or erase. Text uploads are unaffected — they stay in Yjs, editable and exportable.
>
> `room_id` is the owning lawyer's `users.id` (one room per lawyer), which is also the access rule:
> only that lawyer may fetch the bytes. `session_epoch` is deliberately **not** a foreign key — a
> row must outlive the `rooms.session_epoch` bump that ends its session. `deleted_at` is a soft
> delete, not a hard one, because the sweeper needs the key to erase the object.
> `uploader_user_id` is RESTRICT, so an account that has uploaded files cannot be deleted without
> first handling them (`api/user_deletion.rs`).
