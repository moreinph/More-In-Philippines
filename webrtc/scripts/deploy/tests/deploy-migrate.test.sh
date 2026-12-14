#!/usr/bin/env bash
#
# Offline tests for deploy-migrate.sh: it applies the migrations of the server folder it sits in
# (the folder above scripts/), skips the ones deploy_migrations already lists, and records each
# one it applies. docker is a fake on PATH that plays psql; nothing touches a real database.
#
# Usage:
#   bash webrtc/scripts/deploy/tests/deploy-migrate.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../../deploy-migrate.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }

# FAKE_APPLIED: filenames the fake database already lists in deploy_migrations.
make_fakes() {
  mkdir -p "$T/bin"
  cat >"$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
args=" $* "
if [[ "$args" == *" --single-transaction "* ]]; then
  cat >>"$T/applied-sql"
  exit 0
fi
# Real `docker compose exec -T` forwards stdin into the container until EOF; draining stdin here
# catches any loop in deploy-migrate.sh that reads filenames from stdin.
cat >/dev/null
if [[ "$args" == *"SELECT 1 FROM deploy_migrations WHERE filename = '"* ]]; then
  name=${args#*filename = \'}
  name=${name%%\'*}
  grep -qxF "$name" <<<"${FAKE_APPLIED:-}" && echo 1
fi
exit 0
EOF
  chmod +x "$T/bin/docker"
}

make_server_dir() {
  mkdir -p "$T/srv/scripts" "$T/srv/db/migrations"
  cp "$SCRIPT" "$T/srv/scripts/deploy-migrate.sh"
  echo "SELECT 'one';" >"$T/srv/db/migrations/001_one.sql"
  echo "SELECT 'two';" >"$T/srv/db/migrations/002_two.sql"
}

run_migrate() {
  OUT=$(cd / && PATH="$T/bin:$PATH" T="$T" FAKE_APPLIED="${1:-}" bash "$T/srv/scripts/deploy-migrate.sh" </dev/null 2>&1)
  STATUS=$?
}

test_applies_the_migrations_of_its_own_server_folder() {
  run_migrate ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -q "SELECT 'one'" "$T/applied-sql" && grep -q "SELECT 'two'" "$T/applied-sql" ||
    fail "not every migration was applied: $(cat "$T/applied-sql" 2>/dev/null)"
}

test_skips_a_migration_already_recorded_and_records_the_new_one() {
  run_migrate "001_one.sql"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  ! grep -q "SELECT 'one'" "$T/applied-sql" || fail "re-applied 001_one.sql" || return 1
  grep -q "INSERT INTO deploy_migrations (filename) VALUES ('002_two.sql')" "$T/applied-sql" ||
    fail "002_two.sql was not recorded"
}

test_applies_the_firms_migrations_after_ours() {
  mkdir -p "$T/srv/db/migrations-local"
  echo "SELECT 'firm_one';" >"$T/srv/db/migrations-local/001_x_intake.sql"
  echo "SELECT 'firm_two';" >"$T/srv/db/migrations-local/002_x_audit.sql"
  run_migrate ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  local l_two l_firm1 l_firm2
  l_two=$(grep -n "SELECT 'two'" "$T/applied-sql" | head -n1 | cut -d: -f1)
  l_firm1=$(grep -n "SELECT 'firm_one'" "$T/applied-sql" | head -n1 | cut -d: -f1)
  l_firm2=$(grep -n "SELECT 'firm_two'" "$T/applied-sql" | head -n1 | cut -d: -f1)
  [[ -n "$l_two" && -n "$l_firm1" && -n "$l_firm2" && $l_two -lt $l_firm1 && $l_firm1 -lt $l_firm2 ]] ||
    fail "wrong order (two=$l_two firm1=$l_firm1 firm2=$l_firm2): $(cat "$T/applied-sql" 2>/dev/null)"
}

test_records_the_firms_migrations_as_local() {
  mkdir -p "$T/srv/db/migrations-local"
  echo "SELECT 'firm_one';" >"$T/srv/db/migrations-local/001_x_intake.sql"
  run_migrate ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -qF "==> applying local/001_x_intake.sql" <<<"$OUT" || fail "missing output line: $OUT" || return 1
  grep -qF "INSERT INTO deploy_migrations (filename) VALUES ('local/001_x_intake.sql');" "$T/applied-sql" ||
    fail "not recorded as local/: $(cat "$T/applied-sql" 2>/dev/null)"
}

test_skips_a_firm_migration_already_recorded() {
  mkdir -p "$T/srv/db/migrations-local"
  echo "SELECT 'firm_one';" >"$T/srv/db/migrations-local/001_x_intake.sql"
  echo "SELECT 'firm_two';" >"$T/srv/db/migrations-local/002_x_audit.sql"
  run_migrate $'001_one.sql\n002_two.sql\nlocal/001_x_intake.sql'
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  ! grep -q "SELECT 'firm_one'" "$T/applied-sql" || fail "re-applied local/001_x_intake.sql" || return 1
  grep -q "SELECT 'firm_two'" "$T/applied-sql" || fail "did not apply local/002_x_audit.sql"
}

test_a_firm_file_named_like_ours_does_not_clash() {
  mkdir -p "$T/srv/db/migrations-local"
  echo "SELECT 'firm_same_name';" >"$T/srv/db/migrations-local/001_one.sql"
  run_migrate "001_one.sql"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  ! grep -q "SELECT 'one'" "$T/applied-sql" || fail "re-applied our 001_one.sql" || return 1
  grep -q "SELECT 'firm_same_name'" "$T/applied-sql" || fail "skipped firm 001_one.sql" || return 1
  grep -qF "INSERT INTO deploy_migrations (filename) VALUES ('local/001_one.sql');" "$T/applied-sql" ||
    fail "firm 001_one.sql not recorded under local/"
}

test_runs_as_before_without_a_firm_folder() {
  [[ ! -e "$T/srv/db/migrations-local" ]] || fail "unexpected migrations-local" || return 1
  run_migrate ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -qF "==> migrations up to date" <<<"$OUT" || fail "missing up-to-date message: $OUT" || return 1
  ! grep -q "local/" "$T/applied-sql" || fail "applied unexpected local migration"
}

test_a_firm_folder_with_no_sql_files_is_fine() {
  mkdir -p "$T/srv/db/migrations-local"
  echo "Firm migrations live here." >"$T/srv/db/migrations-local/README.md"
  run_migrate ""
  [[ $STATUS -eq 0 ]] || fail "expected success with README only, got $STATUS: $OUT" || return 1
  ! grep -q "Firm migrations live here" "$T/applied-sql" || fail "applied README.md"
}

test_ignores_files_that_are_not_sql() {
  mkdir -p "$T/srv/db/migrations-local"
  echo "SELECT 'firm_one';" >"$T/srv/db/migrations-local/001_x_intake.sql"
  echo "not sql" >"$T/srv/db/migrations-local/README.md"
  echo "backup" >"$T/srv/db/migrations-local/001_x_intake.sql.bak"
  run_migrate ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -q "SELECT 'firm_one'" "$T/applied-sql" || fail "did not apply 001_x_intake.sql" || return 1
  ! grep -qE "not sql|backup" "$T/applied-sql" || fail "applied non-sql file: $(cat "$T/applied-sql")"
}

run_test() {
  local name="$1"
  [[ -z "${FILTER:-}" || "$name" == *"$FILTER"* ]] || return 0
  T="$(mktemp -d "$ROOT_TMP/deploy-migrate-test.XXXXXXXX")"
  export T
  make_fakes
  make_server_dir
  if "$name"; then
    echo "ok   $name"
    PASS=$((PASS + 1))
  else
    echo "FAIL $name"
    FAIL=$((FAIL + 1))
  fi
  rm -rf -- "$T"
}

FILTER="${1:-}"
for name in $(declare -F | awk '{print $3}' | grep '^test_'); do run_test "$name"; done
echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
