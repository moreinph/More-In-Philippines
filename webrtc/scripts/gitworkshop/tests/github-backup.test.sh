#!/usr/bin/env bash
#
# Offline tests for github-backup.sh. Bare repositories in a temporary folder stand in for the
# team repositories and for their GitHub backups, so nothing reaches a relay or GitHub.
#
# Usage:
#   bash webrtc/scripts/gitworkshop/tests/github-backup.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../github-backup.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }
tip() { git -C "$1" rev-parse -q --verify refs/heads/main 2>/dev/null; }

setup_test() {
  export T
  export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  git config --global init.defaultBranch main
  git config --global user.name tester
  git config --global user.email tester@example.invalid
  local r
  for r in a b; do
    git init -q "$T/work-$r"
    echo one >"$T/work-$r/f" && git -C "$T/work-$r" add f && git -C "$T/work-$r" commit -q -m one
    git init -q --bare "$T/team-$r.git"
    git -C "$T/work-$r" push -q "$T/team-$r.git" main
    git init -q --bare "$T/gh-$r.git"
  done
  export GITHUB_BACKUP_REPOS="$T/team-a.git $T/gh-a.git
$T/team-b.git $T/gh-b.git"
  export GITHUB_BACKUP_STATE="$T/state" GITHUB_BACKUP_TOKEN_FILE="$T/token"
  unset GITHUB_BACKUP_TIMEOUT
}

commit_to() {
  echo "$RANDOM" >"$T/work-$1/f" && git -C "$T/work-$1" commit -qam "change $RANDOM"
  git -C "$T/work-$1" push -q "$T/team-$1.git" main
}

backup() { "$SCRIPT" >"$T/out" 2>&1; }

t_first_run_fills_empty_backups() {
  backup || { fail "$(cat "$T/out")"; return; }
  [[ "$(tip "$T/gh-a.git")" == "$(tip "$T/team-a.git")" ]] || { fail "a: $(cat "$T/out")"; return; }
  [[ "$(tip "$T/gh-b.git")" == "$(tip "$T/team-b.git")" ]] || fail "b: $(cat "$T/out")"
}

t_up_to_date_sends_nothing() {
  backup || { fail "$(cat "$T/out")"; return; }
  backup || { fail "$(cat "$T/out")"; return; }
  grep -q "up to date" "$T/out" || fail "$(cat "$T/out")"
}

t_new_commits_go_as_a_fast_forward() {
  backup || { fail "$(cat "$T/out")"; return; }
  commit_to a
  commit_to a
  backup || { fail "$(cat "$T/out")"; return; }
  [[ "$(tip "$T/gh-a.git")" == "$(tip "$T/team-a.git")" ]] || fail "$(cat "$T/out")"
}

t_only_main_is_backed_up() {
  git -C "$T/work-a" push -q "$T/team-a.git" main:other
  git -C "$T/work-a" tag v1 && git -C "$T/work-a" push -q "$T/team-a.git" v1
  backup || { fail "$(cat "$T/out")"; return; }
  [[ "$(git -C "$T/gh-a.git" for-each-ref --format='%(refname)')" == refs/heads/main ]] \
    || fail "$(git -C "$T/gh-a.git" for-each-ref)"
}

t_a_named_branch_is_backed_up_under_its_own_name() {
  git -C "$T/work-b" push -q "$T/team-b.git" main:main-dev
  GITHUB_BACKUP_REPOS="$T/team-b.git $T/gh-b.git main-dev" backup || { fail "$(cat "$T/out")"; return; }
  [[ "$(git -C "$T/gh-b.git" for-each-ref --format='%(refname)')" == refs/heads/main-dev ]] \
    || fail "$(git -C "$T/gh-b.git" for-each-ref)"
}

# Someone committed on GitHub directly: the backup must not overwrite it, and the other
# repository must still be backed up.
t_a_diverged_backup_is_refused_and_left_alone() {
  backup || { fail "$(cat "$T/out")"; return; }
  git clone -q "$T/gh-a.git" "$T/direct"
  echo direct >"$T/direct/g" && git -C "$T/direct" add g && git -C "$T/direct" commit -q -m direct
  git -C "$T/direct" push -q origin main
  local theirs; theirs="$(tip "$T/gh-a.git")"
  commit_to a
  commit_to b
  backup && { fail "succeeded: $(cat "$T/out")"; return; }
  [[ "$(tip "$T/gh-a.git")" == "$theirs" ]] || { fail "a was overwritten"; return; }
  grep -q "not sent" "$T/out" || { fail "$(cat "$T/out")"; return; }
  [[ "$(tip "$T/gh-b.git")" == "$(tip "$T/team-b.git")" ]] || fail "b not backed up: $(cat "$T/out")"
}

t_a_rewritten_source_is_refused() {
  backup || { fail "$(cat "$T/out")"; return; }
  local before; before="$(tip "$T/gh-a.git")"
  git -C "$T/work-a" commit -q --amend -m rewritten
  git -C "$T/work-a" push -q -f "$T/team-a.git" main
  backup && { fail "succeeded: $(cat "$T/out")"; return; }
  [[ "$(tip "$T/gh-a.git")" == "$before" ]] || fail "backup was overwritten"
}

# git runs git-remote-hang for a hang:: address; it never answers, like the stuck relay of
# 2026-12-04 that held a ph-sync run until systemd killed it.
t_a_hung_source_times_out_and_sends_nothing() {
  mkdir -p "$T/bin"
  printf '#!/usr/bin/env bash\nexec sleep 60\n' >"$T/bin/git-remote-hang"
  chmod +x "$T/bin/git-remote-hang"
  local start=$SECONDS
  PATH="$T/bin:$PATH" GITHUB_BACKUP_TIMEOUT=2 GITHUB_BACKUP_REPOS="hang::x $T/gh-a.git" backup \
    && { fail "succeeded: $(cat "$T/out")"; return; }
  (( SECONDS - start < 20 )) || { fail "took $((SECONDS - start))s"; return; }
  [[ -z "$(tip "$T/gh-a.git")" ]] || fail "something was sent"
}

t_a_run_while_one_is_going_is_skipped() {
  mkdir -p "$T/state"
  exec 8>"$T/state/lock"
  flock -n 8
  backup || { fail "$(cat "$T/out")"; return; }
  grep -q "still going" "$T/out" || { fail "$(cat "$T/out")"; return; }
  [[ -z "$(tip "$T/gh-a.git")" ]] || fail "something was sent"
}

t_a_github_target_without_a_token_file_fails_loud() {
  GITHUB_BACKUP_REPOS="$T/team-a.git https://github.com/MoreInLaw/none.git" backup \
    && { fail "succeeded: $(cat "$T/out")"; return; }
  grep -q "token" "$T/out" || fail "$(cat "$T/out")"
}

# git-remote-fake asks git for github.com's credentials the way git-remote-https does, records
# what it got, and fails. The token must reach it and appear nowhere in the output.
t_the_token_reaches_git_and_never_the_log() {
  echo "github_pat_SECRET123" >"$T/token"
  mkdir -p "$T/bin"
  cat >"$T/bin/git-remote-fake" <<'EOF'
#!/usr/bin/env bash
printf 'protocol=https\nhost=github.com\n\n' | git credential fill >"$T/got" 2>/dev/null
exit 1
EOF
  chmod +x "$T/bin/git-remote-fake"
  PATH="$T/bin:$PATH" GITHUB_BACKUP_REPOS="$T/team-a.git fake::x" backup \
    && { fail "succeeded: $(cat "$T/out")"; return; }
  grep -q "password=github_pat_SECRET123" "$T/got" || { fail "helper got: $(cat "$T/got")"; return; }
  grep -q "username=x-access-token" "$T/got" || { fail "helper got: $(cat "$T/got")"; return; }
  ! grep -q SECRET123 "$T/out" || fail "token in output: $(cat "$T/out")"
}

t_tags_opt_in_mirrors_v_release_tags_even_when_branch_is_up_to_date() {
  # First sync main without any tags (mirrors More-In-Philippines' state before tags existed).
  GITHUB_BACKUP_REPOS="$T/team-a.git $T/gh-a.git main - tags" backup || { fail "$(cat "$T/out")"; return; }
  [[ "$(git -C "$T/gh-a.git" for-each-ref --format='%(refname)')" == refs/heads/main ]] \
    || { fail "unexpected refs: $(git -C "$T/gh-a.git" for-each-ref)"; return; }

  # Add a v* release tag and a non-release tag on the same commit, then re-run.
  git -C "$T/work-a" tag v0.9.23 && git -C "$T/work-a" push -q "$T/team-a.git" v0.9.23
  git -C "$T/work-a" tag test-v0.9.23 && git -C "$T/work-a" push -q "$T/team-a.git" test-v0.9.23
  GITHUB_BACKUP_REPOS="$T/team-a.git $T/gh-a.git main - tags" backup || { fail "$(cat "$T/out")"; return; }
  [[ "$(git -C "$T/gh-a.git" rev-parse -q --verify refs/tags/v0.9.23)" == "$(tip "$T/team-a.git")" ]] \
    || { fail "v0.9.23 not mirrored: $(cat "$T/out")"; return; }
  ! git -C "$T/gh-a.git" rev-parse -q --verify refs/tags/test-v0.9.23 >/dev/null \
    || { fail "non-release tag should not be mirrored"; return; }
  grep -q "tags: sent v0.9.23" "$T/out" || fail "$(cat "$T/out")"
}

t_a_diverged_tag_is_refused_and_not_overwritten() {
  git -C "$T/work-a" tag v0.9.23 && git -C "$T/work-a" push -q "$T/team-a.git" v0.9.23
  GITHUB_BACKUP_REPOS="$T/team-a.git $T/gh-a.git main - tags" backup || { fail "$(cat "$T/out")"; return; }
  local orig; orig="$(git -C "$T/gh-a.git" rev-parse refs/tags/v0.9.23)"

  # Move v0.9.23 on source to a new commit: backup must refuse to overwrite the tag on GitHub.
  commit_to a
  git -C "$T/work-a" tag -f v0.9.23 && git -C "$T/work-a" push -q -f "$T/team-a.git" v0.9.23
  GITHUB_BACKUP_REPOS="$T/team-a.git $T/gh-a.git main - tags" backup \
    && { fail "succeeded despite diverged tag: $(cat "$T/out")"; return; }
  [[ "$(git -C "$T/gh-a.git" rev-parse refs/tags/v0.9.23)" == "$orig" ]] \
    || { fail "tag on destination was overwritten"; return; }
  grep -q "not overwritten" "$T/out" || fail "$(cat "$T/out")"
}

t_per_repo_token_file_overrides_default() {
  echo "github_pat_DEFAULT" >"$T/token"
  echo "github_pat_MOREINPH" >"$T/token-ph"
  mkdir -p "$T/bin"
  cat >"$T/bin/git-remote-fake" <<'EOF'
#!/usr/bin/env bash
printf 'protocol=https\nhost=github.com\n\n' | git credential fill >"$T/got" 2>/dev/null
exit 1
EOF
  chmod +x "$T/bin/git-remote-fake"
  PATH="$T/bin:$PATH" GITHUB_BACKUP_REPOS="$T/team-a.git fake::x main $T/token-ph" backup \
    && { fail "succeeded: $(cat "$T/out")"; return; }
  grep -q "password=github_pat_MOREINPH" "$T/got" || fail "helper got: $(cat "$T/got")"
}

run_tests() {
  local t
  for t in $(declare -F | awk '{print $3}' | grep '^t_'); do
    [[ -z "${1:-}" || "$t" == *"$1"* ]] || continue
    T="$(mktemp -d "$ROOT_TMP/github-backup-test.XXXXXXXX")"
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
