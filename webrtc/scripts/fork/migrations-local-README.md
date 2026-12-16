# Firm-local database migrations

Put your organization's own SQL migrations in this folder (`*.sql` directly inside `db/migrations-local/`). Do not add or edit files in `db/migrations/`: that folder belongs to upstream MoreInLaw and is updated on every release merge.

## How migrations run

On every install and update, `deploy-migrate.sh` runs:

1. All unapplied upstream files in `db/migrations/*.sql` (version-sorted).
2. All unapplied firm files in `db/migrations-local/*.sql` (version-sorted, e.g. `001_initial.sql`, `002_add_notes.sql`).

Applied firm files are recorded in `public.deploy_migrations` as `local/<filename>`, so your numbering can never collide with upstream's.

## Rules for new files

- **Never edit or rename a deployed file.** `deploy_migrations` tracks files by name: an edit is skipped on servers that already ran it, and a rename runs it a second time. Add a new migration instead.
- **No transaction wrappers or `CONCURRENTLY`.** Do not write `BEGIN`, `COMMIT`, `ROLLBACK`, or `CREATE INDEX CONCURRENTLY`. `deploy-migrate.sh` wraps each file and its `deploy_migrations` insert in a single transaction (`--single-transaction`, `ON_ERROR_STOP=1`), so a failure rolls back cleanly and stops the update before containers change.
- **Keep migrations idempotent and additive.** Use `IF NOT EXISTS` / `IF EXISTS` (or guarded `DO $$ ... $$` blocks) so a file can be re-run safely by hand, and avoid dropping or renaming columns still read by the previous image so rollbacks remain safe.
- **Specify `ON DELETE` on foreign keys to upstream tables.** Any foreign key referencing `public.users(id)` (or other deletable upstream rows) should use `ON DELETE CASCADE` or `ON DELETE SET NULL` unless you intentionally want to block deleting that row (`ON DELETE RESTRICT`).
- **Custom `audit_logs` categories use the `x_` prefix.** Upstream migration 146 reserves `^x_[a-z0-9_]+$` (up to 20 characters, e.g. `x_billing`, `x_case_sync`) on `public.audit_logs.category` and keeps that rule across updates. Use `x_` categories instead of modifying `audit_logs_category_check`.

## Packaging

`webrtc/scripts/fork/publish-firm-images.sh` automatically includes `db/migrations-local/` in the `setup` image whenever this folder is committed in your fork.
