#!/usr/bin/env bash
#
# Offline tests for check-strip.sh: a tiny tree and a two-line strip stand in for MoreInLaw and
# strip/, so nothing is built.
#
# Usage:
#   bash webrtc/scripts/philippines/tests/check-strip.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../check-strip.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }

setup_test() {
  mkdir -p "$T/tree/keep" "$T/tree/db/migrations" "$T/strip"
  echo "registry" >"$T/tree/maintainer-only.txt"
  printf 'one\nREGISTRY=on\ntwo\n' >"$T/tree/keep/config"
  printf 'CREATE TABLE a;\nCREATE TABLE registry;\n' >"$T/tree/db/migrations/001_first.sql"
  printf '# comment\nmaintainer-only.txt\n' >"$T/strip/delete.txt"
  cat >"$T/strip/online-to-ph.patch" <<'EOF'
diff --git a/db/migrations/001_first.sql b/db/migrations/001_first.sql
--- a/db/migrations/001_first.sql
+++ b/db/migrations/001_first.sql
@@ -1,2 +1 @@
 CREATE TABLE a;
-CREATE TABLE registry;
diff --git a/keep/config b/keep/config
--- a/keep/config
+++ b/keep/config
@@ -1,3 +1,2 @@
 one
-REGISTRY=on
 two
EOF
  export PH_STRIP_DIR="$T/strip"
}

check() { "$SCRIPT" "$T/tree" >"$T/out" 2>&1; }

# What to-philippines.sh leaves: the patch applied, delete.txt's paths and db/migrations gone.
strip_tree() {
  printf 'one\ntwo\n' >"$T/tree/keep/config"
  rm -rf "$T/tree/maintainer-only.txt" "$T/tree/db/migrations"
}

t_a_patch_that_applies_passes() {
  check || fail "$(cat "$T/out")"
}

t_a_conflicting_patch_fails_and_names_the_file() {
  printf 'one\nREGISTRY=off\ntwo\n' >"$T/tree/keep/config"
  check && { fail "passed: $(cat "$T/out")"; return; }
  grep -q "keep/config" "$T/out" || { fail "file not named: $(cat "$T/out")"; return; }
  grep -qi "refresh" "$T/out" || fail "no hint: $(cat "$T/out")"
}

t_a_missing_delete_path_fails() {
  rm "$T/tree/maintainer-only.txt"
  check && { fail "passed: $(cat "$T/out")"; return; }
  grep -q "maintainer-only.txt" "$T/out" || fail "$(cat "$T/out")"
}

t_an_already_stripped_tree_passes() {
  strip_tree
  check || { fail "$(cat "$T/out")"; return; }
  grep -q "already stripped" "$T/out" || fail "$(cat "$T/out")"
}

t_a_half_stripped_tree_fails() {
  strip_tree
  echo "registry" >"$T/tree/maintainer-only.txt"
  ! check || fail "passed: $(cat "$T/out")"
}

run_tests() {
  local t
  for t in $(declare -F | awk '{print $3}' | grep '^t_'); do
    [[ -z "${1:-}" || "$t" == *"$1"* ]] || continue
    T="$(mktemp -d "$ROOT_TMP/check-strip-test.XXXXXXXX")"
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
