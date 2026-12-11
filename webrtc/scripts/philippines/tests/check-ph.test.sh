#!/usr/bin/env bash
#
# Offline tests for check-ph.sh: a minimal tree that passes, then the one thing each test breaks.
#
# Usage:
#   bash webrtc/scripts/philippines/tests/check-ph.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../check-ph.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }

setup_test() {
  mkdir -p "$T/webrtc/db" "$T/webrtc/src-rust/src" "$T/webrtc/src" "$T/db/migrations"
  echo "CREATE TABLE public.host_branding (id int);" >"$T/webrtc/db/schema.sql"
  : >"$T/webrtc/db/dump.sql"
  printf '"/host/branding"\n"/host_identity"\n' >"$T/webrtc/src-rust/src/main.rs"
  echo "fetch('/api/host/branding')" >"$T/webrtc/src/branding.ts"
  echo "SELECT 1;" >"$T/db/migrations/001_first.sql"
}

check() { "$SCRIPT" "$T" >"$T/out" 2>&1; }

t_a_minimal_tree_passes() {
  check || fail "$(cat "$T/out")"
}

t_a_tree_without_migrations_fails() {
  rm -rf "$T/db/migrations"
  check && { fail "passed"; return; }
  grep -q "db/migrations" "$T/out" || fail "$(cat "$T/out")"
}

run_tests() {
  local t
  for t in $(declare -F | awk '{print $3}' | grep '^t_'); do
    [[ -z "${1:-}" || "$t" == *"$1"* ]] || continue
    T="$(mktemp -d "$ROOT_TMP/check-ph-test.XXXXXXXX")"
    if (setup_test >"$T/why" 2>&1 && "$t" >"$T/why" 2>&1); then
      PASS=$((PASS + 1)); echo "PASS $t"
    else
      FAIL=$((FAIL + 1)); echo "FAIL $t"; cat "$T/why"
    fi
    rm -rf -- "$T"
  done
  echo "$PASS passed, $FAIL failed"
  [[ "$FAIL" == 0 ]]
}

run_tests "${1:-}"
