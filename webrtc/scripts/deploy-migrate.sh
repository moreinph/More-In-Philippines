#!/usr/bin/env bash
# Applies every db/migrations/*.sql file the VM's database hasn't had yet, then any
# db/migrations-local/*.sql files a firm fork adds, in version order.
#
# Runs on the deploy VM, as root, in the folder above its own -- called by deploy-roll.sh, never by
# hand in normal use. Each file runs in its own transaction together with the row that records
# it in `deploy_migrations`, so a failed migration leaves no trace and stops the deploy before
# any container changes.
#
# Keyed by filename, not number: two migrations share `050`, and the old `_sqlx_migrations`
# table is a dead vestige that must never be trusted (see CLAUDE.md, "Database"). Firm files are
# recorded as `local/<file>` so a firm's numbering can never collide with ours. The table was
# seeded once with the 65 files already applied by hand (CD build guide, step 10).
#
# Rules for new migrations: no BEGIN/COMMIT and no CREATE INDEX CONCURRENTLY inside the file
# (this script supplies the transaction), and keep them additive so rolling back an image can
# still run against the new schema.
set -euo pipefail
cd "$(dirname "$0")/.."

psql_db() {
  docker compose -f docker-compose.deploy.yaml --env-file .env.deploy \
    exec -T db psql -U test_user -d autodrafter -v ON_ERROR_STOP=1 -qAt "$@"
}

psql_db -c "CREATE TABLE IF NOT EXISTS deploy_migrations (
  filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())" </dev/null

apply_dir() {
  local dir="$1" prefix="$2" f name key
  local -a files=()
  [ -d "$dir" ] || return 0
  # Read into an array rather than `while read ... < <(...)`: `docker compose exec -T` forwards
  # stdin into the container and would otherwise drain every remaining filename on the first check.
  mapfile -t files < <(find "$dir" -maxdepth 1 -type f -name '*.sql' | sort -V)
  for f in "${files[@]}"; do
    [ -n "$f" ] || continue
    name=$(basename "$f")
    key="${prefix}${name}"
    if [ -n "$(psql_db -c "SELECT 1 FROM deploy_migrations WHERE filename = '$key'" </dev/null)" ]; then
      continue
    fi
    echo "==> applying $key"
    { cat "$f"; echo; echo "INSERT INTO deploy_migrations (filename) VALUES ('$key');"; } \
      | psql_db --single-transaction
  done
}

apply_dir db/migrations ""
apply_dir db/migrations-local "local/"
echo "==> migrations up to date"
