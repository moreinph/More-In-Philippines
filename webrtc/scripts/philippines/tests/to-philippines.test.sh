#!/usr/bin/env bash
#
# Offline tests for to-philippines.sh. Bare repositories in a temporary folder stand in for
# MoreInLaw's team repository and More-In-Philippines; a two-line strip replaces the real one,
# and the Docker regeneration and check-ph.sh are replaced, so nothing is built or sent.
#
# Usage:
#   bash webrtc/scripts/philippines/tests/to-philippines.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../to-philippines.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
TEAM_NPUB="npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }
ph_main() { git -C "$T/ph.git" rev-parse refs/heads/main; }
parents() { git -C "$T/ph.git" log -1 --format=%P "$1"; }

setup_test() {
  export T
  export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  git config --global init.defaultBranch main
  git config --global user.name tester
  git config --global user.email tester@example.invalid

  git init -q "$T/team"
  mkdir -p "$T/team/keep" "$T/team/db/migrations"
  echo "registry" >"$T/team/maintainer-only.txt"
  echo "SELECT 1;" >"$T/team/db/migrations/001_first.sql"
  printf 'one\nREGISTRY=on\n' >"$T/team/keep/config"
  git -C "$T/team" add -A && git -C "$T/team" commit -q -m "first"
  git init -q --bare "$T/team.git"
  git -C "$T/team" push -q "$T/team.git" main

  # More-In-Philippines as it is before the restart: a history MoreInLaw no longer has.
  git init -q "$T/old"
  echo old >"$T/old/f" && git -C "$T/old" add f && git -C "$T/old" commit -q -m "old history"
  git init -q --bare "$T/ph.git"
  git -C "$T/old" push -q "$T/ph.git" main
  OLD_PH=$(git -C "$T/old" rev-parse HEAD)

  mkdir -p "$T/strip"
  echo "maintainer-only.txt" >"$T/strip/delete.txt"
  cat >"$T/strip/online-to-ph.patch" <<'EOF'
diff --git a/keep/config b/keep/config
--- a/keep/config
+++ b/keep/config
@@ -1,2 +1 @@
 one
-REGISTRY=on
EOF
  cat >"$T/fake-check" <<'EOF'
#!/usr/bin/env bash
echo "check $1" >>"$T/calls"
exit "${FAKE_CHECK_EXIT:-0}"
EOF
  chmod +x "$T/fake-check"
  export TEAM_REPO_URL="$T/team.git" PH_URL="$T/ph.git" PH_STRIP_DIR="$T/strip" \
    PH_REGEN_CMD=true PH_CHECK_CMD="$T/fake-check"
  unset FAKE_CHECK_EXIT
}

team_commit() {
  echo "$RANDOM" >"$T/team/keep/more" && git -C "$T/team" add -A && git -C "$T/team" commit -q -m next
  git -C "$T/team" push -q "$T/team.git" main
  git -C "$T/team" rev-parse HEAD
}

ph() { (cd "$T/team" && "$SCRIPT" "$@") >"$T/out" 2>&1; }

restart() { ph --push --restart main || { fail "restart: $(cat "$T/out")"; return 1; }; }

t_a_release_refuses_a_main_that_shares_no_history() {
  ph --push main; local s=$?
  [[ $s == 1 ]] || { fail "exit $s: $(cat "$T/out")"; return; }
  grep -q -- "--restart" "$T/out" || { fail "$(cat "$T/out")"; return; }
  [[ $(ph_main) == "$OLD_PH" ]] || fail "main moved"
}

t_restart_replaces_main_with_one_commit_on_moreinlaw() {
  local src
  src=$(git -C "$T/team" rev-parse HEAD)
  restart || return
  [[ $(parents "$(ph_main)") == "$src" ]] || { fail "parents: $(parents "$(ph_main)")"; return; }
  ! git -C "$T/ph.git" merge-base --is-ancestor "$OLD_PH" "$(ph_main)" \
    || { fail "the old history is still on main"; return; }
  grep -q "^chore: start More-In-Philippines from MoreInLaw" <(git -C "$T/ph.git" log -1 --format=%s main) \
    || fail "subject: $(git -C "$T/ph.git" log -1 --format=%s main)"
}

t_the_copy_is_stripped_and_checked() {
  restart || return
  ! git -C "$T/ph.git" cat-file -e main:maintainer-only.txt 2>/dev/null || { fail "not deleted"; return; }
  [[ "$(git -C "$T/ph.git" show main:keep/config)" == "one" ]] || { fail "patch not applied"; return; }
  grep -q "^check " "$T/calls" || fail "check-ph not run"
}

t_the_copy_keeps_the_migrations() {
  restart || return
  [[ -n "$(git -C "$T/ph.git" ls-tree main db/migrations/001_first.sql)" ]] || fail "db/migrations was dropped"
}

t_the_commit_is_the_team_npubs() {
  restart || return
  [[ "$(git -C "$T/ph.git" log -1 --format='%an %ae %cn %ce' main)" == "$TEAM_NPUB $TEAM_NPUB $TEAM_NPUB $TEAM_NPUB" ]] \
    || fail "$(git -C "$T/ph.git" log -1 --format='%an %ae %cn %ce' main)"
}

t_a_release_after_the_restart_merges_without_force() {
  restart || return
  local before next
  before=$(ph_main)
  next=$(team_commit)
  ph --push main || { fail "$(cat "$T/out")"; return; }
  [[ $(parents "$(ph_main)") == "$before $next" ]] || { fail "parents: $(parents "$(ph_main)")"; return; }
  grep -q "^chore: release from MoreInLaw" <(git -C "$T/ph.git" log -1 --format=%s main) \
    || fail "subject: $(git -C "$T/ph.git" log -1 --format=%s main)"
}

t_a_release_names_its_tag() {
  restart || return
  team_commit >/dev/null
  git -C "$T/team" tag -a v1.2.3 -m "MoreInLaw 1.2.3" && git -C "$T/team" push -q "$T/team.git" v1.2.3
  ph --push v1.2.3 || { fail "$(cat "$T/out")"; return; }
  git -C "$T/ph.git" log -1 --format=%s main | grep -q "v1.2.3" \
    || fail "subject: $(git -C "$T/ph.git" log -1 --format=%s main)"
}

t_a_release_tag_is_pushed_on_the_ph_commit() {
  restart || return
  local src
  src=$(team_commit)
  git -C "$T/team" tag -a v1.2.3 -m "MoreInLaw 1.2.3" && git -C "$T/team" push -q "$T/team.git" v1.2.3
  ph --push v1.2.3 || { fail "$(cat "$T/out")"; return; }
  local tag_oid tag_type
  tag_oid=$(git -C "$T/ph.git" rev-parse -q --verify refs/tags/v1.2.3) || { fail "v1.2.3 not pushed to PH"; return; }
  tag_type=$(git -C "$T/ph.git" cat-file -t refs/tags/v1.2.3)
  [[ "$tag_type" == "commit" ]] || { fail "expected lightweight tag (commit), got $tag_type"; return; }
  [[ "$tag_oid" == "$(ph_main)" ]] || { fail "tag points at $tag_oid instead of PH main $(ph_main)"; return; }
  [[ "$tag_oid" != "$src" ]] || fail "tag points at unstripped team commit $src"
}

t_an_untagged_rev_pushes_no_tag() {
  restart || return
  team_commit >/dev/null
  ph --push main || { fail "$(cat "$T/out")"; return; }
  [[ -z "$(git -C "$T/ph.git" tag)" ]] || fail "pushed unexpected tags: $(git -C "$T/ph.git" tag)"
}

t_a_test_tag_on_the_same_commit_is_not_pushed() {
  restart || return
  team_commit >/dev/null
  git -C "$T/team" tag -a test-v1.2.3 -m "test" && git -C "$T/team" push -q "$T/team.git" test-v1.2.3
  ph --push main || { fail "$(cat "$T/out")"; return; }
  [[ -z "$(git -C "$T/ph.git" tag)" ]] || { fail "pushed test tag: $(git -C "$T/ph.git" tag)"; return; }

  team_commit >/dev/null
  git -C "$T/team" tag -a test-v1.2.4 -m "test"
  git -C "$T/team" tag -a v1.2.4 -m "MoreInLaw 1.2.4"
  git -C "$T/team" push -q "$T/team.git" test-v1.2.4 v1.2.4
  ph --push v1.2.4 || { fail "$(cat "$T/out")"; return; }
  [[ "$(git -C "$T/ph.git" tag)" == "v1.2.4" ]] || fail "tags on PH: $(git -C "$T/ph.git" tag)"
}

t_a_missing_tag_is_pushed_when_main_already_has_the_release() {
  restart || return
  team_commit >/dev/null
  ph --push main || { fail "$(cat "$T/out")"; return; }
  local ph_at
  ph_at=$(ph_main)
  git -C "$T/team" tag -a v1.2.3 -m "MoreInLaw 1.2.3" && git -C "$T/team" push -q "$T/team.git" v1.2.3

  ph v1.2.3 || { fail "dry run failed: $(cat "$T/out")"; return; }
  [[ -z "$(git -C "$T/ph.git" tag)" ]] || { fail "pushed tag without --push"; return; }

  ph --push v1.2.3 || { fail "$(cat "$T/out")"; return; }
  [[ "$(ph_main)" == "$ph_at" ]] || { fail "main moved during tag backfill"; return; }
  [[ "$(git -C "$T/ph.git" rev-parse refs/tags/v1.2.3)" == "$ph_at" ]] ||
    fail "tag does not point at $ph_at"
}

t_a_missing_tag_backfill_tags_its_own_ph_commit_not_newer_main() {
  restart || return
  local c1
  c1=$(team_commit)
  ph --push main || { fail "$(cat "$T/out")"; return; }
  local p1
  p1=$(ph_main)
  team_commit >/dev/null
  ph --push main || { fail "$(cat "$T/out")"; return; }
  local p2
  p2=$(ph_main)

  git -C "$T/team" tag -a v1.2.3 -m "MoreInLaw 1.2.3" "$c1" && git -C "$T/team" push -q "$T/team.git" v1.2.3
  ph --push v1.2.3 || { fail "$(cat "$T/out")"; return; }
  [[ "$(ph_main)" == "$p2" ]] || { fail "main moved"; return; }
  [[ "$(git -C "$T/ph.git" rev-parse refs/tags/v1.2.3)" == "$p1" ]] ||
    fail "backfilled v1.2.3 onto $(git -C "$T/ph.git" rev-parse refs/tags/v1.2.3) instead of $p1 (main is $p2)"
}

t_a_tag_ph_already_has_is_left_alone() {
  restart || return
  local p0
  p0=$(ph_main)
  git -C "$T/ph.git" update-ref refs/tags/v1.2.3 "$p0"
  team_commit >/dev/null
  git -C "$T/team" tag -a v1.2.3 -m "MoreInLaw 1.2.3" && git -C "$T/team" push -q "$T/team.git" v1.2.3
  ph --push v1.2.3 || { fail "$(cat "$T/out")"; return; }
  [[ "$(git -C "$T/ph.git" rev-parse refs/tags/v1.2.3)" == "$p0" ]] ||
    fail "moved existing PH tag v1.2.3 from $p0"
}

t_a_release_already_sent_changes_nothing() {
  restart || return
  local before
  before=$(ph_main)
  ph --push main || { fail "$(cat "$T/out")"; return; }
  grep -q "already holds" "$T/out" || { fail "$(cat "$T/out")"; return; }
  [[ $(ph_main) == "$before" ]] || fail "main moved"
}

t_refuses_a_commit_not_on_the_team_main() {
  restart || return
  local before
  before=$(ph_main)
  echo local >"$T/team/unpublished" && git -C "$T/team" add -A && git -C "$T/team" commit -q -m unpublished
  ph --push main; local s=$?
  [[ $s == 1 ]] || { fail "exit $s: $(cat "$T/out")"; return; }
  grep -q "not on MoreInLaw's main" "$T/out" || { fail "$(cat "$T/out")"; return; }
  [[ $(ph_main) == "$before" ]] || fail "main moved"
}

t_a_strip_that_no_longer_applies_is_final() {
  printf 'changed\n' >"$T/team/keep/config" && git -C "$T/team" commit -qam drift
  git -C "$T/team" push -q "$T/team.git" main
  ph --push --restart main; local s=$?
  [[ $s == 5 ]] || { fail "exit $s: $(cat "$T/out")"; return; }
  grep -q "refresh strip/online-to-ph.patch" "$T/out" || { fail "$(cat "$T/out")"; return; }
  [[ $(ph_main) == "$OLD_PH" ]] || fail "main moved"
}

t_a_failed_check_is_final_and_sends_nothing() {
  FAKE_CHECK_EXIT=1 ph --push --restart main; local s=$?
  [[ $s == 5 ]] || { fail "exit $s: $(cat "$T/out")"; return; }
  [[ $(ph_main) == "$OLD_PH" ]] || fail "main moved"
}

t_an_unreachable_ph_is_worth_trying_again() {
  PH_URL="$T/missing.git" ph --push --restart main; local s=$?
  [[ $s == 4 ]] || fail "exit $s: $(cat "$T/out")"
}

# git runs git-remote-hang for a hang:: address; it never answers, like the stuck relay of
# 2026-12-04 that held every run until systemd killed it at 30 minutes.
hang_helper() {
  mkdir -p "$T/bin"
  printf '#!/usr/bin/env bash\nexec sleep 60\n' >"$T/bin/git-remote-hang"
  chmod +x "$T/bin/git-remote-hang"
  export PATH="$T/bin:$PATH" PH_NET_TIMEOUT=2
}

t_a_hung_ph_clone_times_out_worth_trying_again() {
  hang_helper
  local start=$SECONDS
  PH_URL="hang::x" ph --push --restart main; local s=$?
  [[ $s == 4 ]] || { fail "exit $s: $(cat "$T/out")"; return; }
  (( SECONDS - start < 20 )) || fail "took $((SECONDS - start))s"
}

t_a_hung_team_fetch_times_out_worth_trying_again() {
  hang_helper
  local start=$SECONDS
  TEAM_REPO_URL="hang::x" ph --push --restart main; local s=$?
  [[ $s == 4 ]] || { fail "exit $s: $(cat "$T/out")"; return; }
  (( SECONDS - start < 20 )) || fail "took $((SECONDS - start))s"
  [[ $(ph_main) == "$OLD_PH" ]] || fail "main moved"
}

t_without_push_nothing_is_sent() {
  ph --restart main || { fail "$(cat "$T/out")"; return; }
  [[ $(ph_main) == "$OLD_PH" ]] || fail "main moved"
}

run_tests() {
  local t
  for t in $(declare -F | awk '{print $3}' | grep '^t_'); do
    [[ -z "${1:-}" || "$t" == *"$1"* ]] || continue
    T="$(mktemp -d "$ROOT_TMP/to-philippines-test.XXXXXXXX")"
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
