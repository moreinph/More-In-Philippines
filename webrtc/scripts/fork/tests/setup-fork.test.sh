#!/usr/bin/env bash
#
# Offline tests for setup-fork.sh. Uses fake docker/gcloud binaries on PATH, a local bare upstream
# repository via UPSTREAM_GITHUB, and an isolated DOCKER_CONFIG so nothing touches the network,
# real Docker, or ~/.docker/config.json.
#
# Usage:
#   bash webrtc/scripts/fork/tests/setup-fork.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../setup-fork.sh"
README_SRC="$HERE/../migrations-local-README.md"
LIB_SRC="$HERE/../../standard-setup/lib.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
AR="registry.firmc.example/moreinlaw"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }
calls() { cat "$T/calls" 2>/dev/null; }
called() { calls | grep -q -- "$1"; }
out_has() { grep -q -- "$1" "$T/out"; }

put() { mkdir -p "$(dirname "$1/$2")" && printf '%s\n' "$3" >"$1/$2"; }

make_fakes() {
  mkdir -p "$T/bin"
  cat >"$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$T/calls"
if [[ "$1" == version ]]; then
  if [[ -n "${FAKE_DOCKER_PERM:-}" ]]; then
    echo "$FAKE_DOCKER_PERM" >&2
    exit 1
  fi
  if [[ -n "${FAKE_DOCKER_DOWN:-}" ]]; then
    echo "Cannot connect to the Docker daemon" >&2
    exit 1
  fi
  if [[ "${2:-}" == "-f" ]]; then
    echo "29.1.0"
  else
    echo "Docker version 29.1.0"
  fi
  exit 0
fi
if [[ "$1" == compose && "${2:-}" == version ]]; then
  [[ -z "${FAKE_COMPOSE_MISSING:-}" ]] || exit 1
  if [[ "${3:-}" == "--short" ]]; then
    echo "2.30.0"
  else
    echo "Docker Compose version v2.30.0"
  fi
  exit 0
fi
exit 0
EOF
  chmod +x "$T/bin/docker"

  cat >"$T/bin/gcloud" <<'EOF'
#!/usr/bin/env bash
echo "gcloud $*" >>"$T/calls"
if [[ "$1" == auth && "$2" == print-access-token ]]; then
  [[ -z "${FAKE_GCLOUD_EXPIRED:-}" ]] || exit 1
  echo "ya29.fake-token"
  exit 0
fi
if [[ "$1" == auth && "$2" == configure-docker ]]; then
  [[ -z "${FAKE_GCLOUD_CFG_FAIL:-}" ]] || exit 1
  mkdir -p "$DOCKER_CONFIG"
  printf '{"credHelpers":{"%s":"gcloud"}}\n' "$3" >"$DOCKER_CONFIG/config.json"
  exit 0
fi
exit 0
EOF
  chmod +x "$T/bin/gcloud"
}

make_repos() {
  # Upstream bare repo carrying v0.9.20 on main (and optionally v0.9.21 added per test).
  git init -q --bare "$T/upstream.git"
  git init -q "$T/seed"
  put "$T/seed" webrtc/scripts/fork/publish-firm-images.sh "#!/usr/bin/env bash"
  cp "$SCRIPT" "$T/seed/webrtc/scripts/fork/setup-fork.sh"
  cp "$README_SRC" "$T/seed/webrtc/scripts/fork/migrations-local-README.md"
  mkdir -p "$T/seed/webrtc/scripts/standard-setup"
  cp "$LIB_SRC" "$T/seed/webrtc/scripts/standard-setup/lib.sh"
  git -C "$T/seed" add -A
  git -C "$T/seed" commit -q -m "release v0.9.20"
  git -C "$T/seed" tag v0.9.20
  git -C "$T/seed" remote add origin "$T/upstream.git"
  git -C "$T/seed" push -q origin main --tags

  # Firm's own fork remote + local clone.
  git init -q --bare "$T/fork-origin.git"
  git -C "$T/seed" push -q "$T/fork-origin.git" main --tags
  git clone -q "$T/fork-origin.git" "$T/repo"
  # Simulate a GitHub fork origin URL while keeping UPSTREAM_GITHUB pointed at $T/upstream.git.
  git -C "$T/repo" remote set-url origin "https://github.com/firmc/More-In-Philippines.git"
}

setup_test() {
  export T
  export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  git config --global init.defaultBranch main
  git config --global user.name "Test" && git config --global user.email test@example.invalid
  make_fakes
  make_repos
  export DOCKER_CONFIG="$T/docker"
  mkdir -p "$DOCKER_CONFIG"
  printf '{"auths":{"registry.firmc.example":{"auth":"dGVzdA=="}}}\n' >"$DOCKER_CONFIG/config.json"
  export UPSTREAM_GITHUB="$T/upstream.git"
  export PATH="$T/bin:$PATH"
  export NO_COLOR=1
  unset FAKE_DOCKER_PERM FAKE_DOCKER_DOWN FAKE_COMPOSE_MISSING FAKE_GCLOUD_EXPIRED FAKE_GCLOUD_CFG_FAIL
}

run_setup() { (cd "$T/repo" && bash webrtc/scripts/fork/setup-fork.sh "$@") </dev/null >"$T/out" 2>&1; }

test_happy_path_adds_upstream_creates_migrations_and_prints_save_with_tag() {
  run_setup "$AR/" || { fail "$(cat "$T/out")"; return 1; }
  [[ -f "$T/repo/db/migrations-local/README.md" ]] || { fail "README not created"; return 1; }
  [[ "$(git -C "$T/repo" remote get-url upstream)" == "$T/upstream.git" ]] || { fail "upstream not set"; return 1; }
  out_has 'release v0.9.20 merged into main' || { fail "$(cat "$T/out")"; return 1; }
  out_has 'git push origin main refs/tags/v0.9.20' || { fail "missing tag push: $(cat "$T/out")"; return 1; }
  out_has "AR_HOST=$AR " || { fail "trailing slash not stripped: $(cat "$T/out")"; return 1; }
  out_has 'publish-firm-images.sh v0.9.20-<firm>.1' || fail "$(cat "$T/out")"
}

test_rerun_before_commit_still_shows_save_block() {
  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  # Second run before committing db/migrations-local/ (same as after Docker install re-login).
  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  out_has 'upstream already set' || { fail "$(cat "$T/out")"; return 1; }
  out_has 'db/migrations-local/ already there' || { fail "$(cat "$T/out")"; return 1; }
  out_has 'git add db/migrations-local' || fail "Save block lost on re-run: $(cat "$T/out")"
}

test_rerun_after_commit_omits_save_block() {
  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  git -C "$T/repo" add db/migrations-local
  git -C "$T/repo" commit -q -m "chore: firm migrations folder"
  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  ! out_has 'git add db/migrations-local' || fail "Save block shown after commit: $(cat "$T/out")"
}

test_warns_when_newer_release_not_merged() {
  put "$T/seed" webrtc/new.txt "v21"
  git -C "$T/seed" add -A && git -C "$T/seed" commit -q -m "release v0.9.21"
  git -C "$T/seed" tag v0.9.21
  git -C "$T/seed" push -q origin main --tags

  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  out_has 'release v0.9.20 merged into main' || { fail "wrong base reported: $(cat "$T/out")"; return 1; }
  out_has 'newer release v0.9.21 is available' || { fail "missing newer release warning: $(cat "$T/out")"; return 1; }
  out_has 'publish-firm-images.sh v0.9.20-<firm>.1' || fail "wrong base in Done: $(cat "$T/out")"
}

test_ignores_non_semver_tag_on_head() {
  put "$T/repo" webrtc/custom.txt "custom"
  git -C "$T/repo" add -A && git -C "$T/repo" commit -q -m "firm commit"
  git -C "$T/repo" tag v2026

  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  out_has 'release v0.9.20 merged into main' || { fail "picked non-semver tag: $(cat "$T/out")"; return 1; }
  out_has 'publish-firm-images.sh v0.9.20-<firm>.1' || fail "$(cat "$T/out")"
}

test_stops_when_no_release_tags_on_upstream() {
  git -C "$T/upstream.git" tag -d v0.9.20 >/dev/null
  git -C "$T/repo" tag -d v0.9.20 >/dev/null
  if run_setup "$AR"; then fail "should stop without release tags"; return 1; fi
  out_has 'STOPPED' || { fail "missing STOPPED: $(cat "$T/out")"; return 1; }
  out_has 'no release tags came back from upstream' || fail "$(cat "$T/out")"
}

test_stops_when_no_origin_or_origin_is_upstream() {
  git -C "$T/repo" remote remove origin
  if run_setup "$AR"; then fail "should stop without origin"; return 1; fi
  if ! { out_has 'STOPPED' && out_has 'no origin remote'; }; then fail "$(cat "$T/out")"; return 1; fi

  git -C "$T/repo" remote add origin "$T/upstream.git"
  if run_setup "$AR"; then fail "should stop when origin is upstream"; return 1; fi
  if ! { out_has 'STOPPED' && out_has "MoreInLaw's own repository"; }; then fail "$(cat "$T/out")"; return 1; fi

  git -C "$T/repo" remote set-url origin "https://github.com/org/MoreInLaw-Online.git"
  if run_setup "$AR"; then fail "should stop when origin is MoreInLaw-Online"; return 1; fi
  if ! { out_has 'STOPPED' && out_has "MoreInLaw's own repository"; }; then fail "$(cat "$T/out")"; return 1; fi
}

test_gitlab_origin_uses_https_upstream_without_ngit() {
  git -C "$T/repo" remote set-url origin "https://gitlab.firmc.example/team/moreinlaw.git"
  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  [[ "$(git -C "$T/repo" remote get-url upstream)" == "$T/upstream.git" ]] || fail "did not use HTTPS upstream"
}

test_nostr_origin_requires_git_remote_nostr() {
  git -C "$T/repo" remote set-url origin "nostr://npub1firm/relay.example/More-In-Philippines"
  # Ensure git-remote-nostr is not on a restricted PATH containing only our fakes + standard dirs without it.
  if (cd "$T/repo" && PATH="$T/bin:/usr/bin:/bin" bash webrtc/scripts/fork/setup-fork.sh "$AR") </dev/null >"$T/out" 2>&1; then
    fail "succeeded without git-remote-nostr"
    return 1
  fi
  if command -v git-remote-nostr >/dev/null 2>&1 && [[ "$(command -v git-remote-nostr)" == /usr/bin/* || "$(command -v git-remote-nostr)" == /bin/* ]]; then
    # Installed in /usr/bin on this machine; skip negative assertion.
    return 0
  fi
  if ! { out_has 'STOPPED' && out_has 'install ngit'; }; then fail "$(cat "$T/out")"; return 1; fi
}

test_accepts_equivalent_upstream_without_dot_git() {
  local no_git="${T}/upstream"
  ln -s "$T/upstream.git" "$no_git"
  git -C "$T/repo" remote add upstream "$no_git"
  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  out_has 'upstream already set' || fail "$(cat "$T/out")"
}

test_docker_permission_denied_hits_permission_stop_under_pipefail() {
  if FAKE_DOCKER_PERM="Got permission denied while trying to connect" run_setup "$AR"; then
    fail "should stop on permission denied"
    return 1
  fi
  out_has "your user can't use Docker yet" || { fail "missed lowercase permission denied: $(cat "$T/out")"; return 1; }

  if FAKE_DOCKER_PERM="Permission denied while trying to connect" run_setup "$AR"; then
    fail "should stop on capitalized Permission denied"
    return 1
  fi
  out_has "your user can't use Docker yet" || fail "missed capitalized Permission denied: $(cat "$T/out")"
}

test_docker_not_running_and_missing_compose() {
  if FAKE_DOCKER_DOWN=1 run_setup "$AR"; then fail "should stop when docker down"; return 1; fi
  out_has 'Docker is not running' || { fail "$(cat "$T/out")"; return 1; }

  if FAKE_COMPOSE_MISSING=1 run_setup "$AR"; then fail "should stop when compose missing"; return 1; fi
  if ! { out_has 'Docker Compose v2 is missing' && out_has 'docker compose version'; }; then fail "$(cat "$T/out")"; return 1; fi
}

test_registry_validation_rejects_bad_ar_host() {
  local bad
  for bad in "https://registry.firmc.example/moreinlaw" "--help" "asia-southeast1-docker.pkg.dev/only-project" "ghcr.io" "docker.io"; do
    if run_setup "$bad"; then fail "accepted invalid registry: $bad"; return 1; fi
  done
  if run_setup "$AR" extra-arg; then fail "accepted extra arg"; return 1; fi
}

test_docker_hub_recognizes_index_docker_io_in_config() {
  printf '{"auths":{"https://index.docker.io/v1/":{"auth":"dGVzdA=="}}}\n' >"$DOCKER_CONFIG/config.json"
  run_setup "docker.io/firmc" || { fail "$(cat "$T/out")"; return 1; }
  out_has 'signed in to docker.io' || fail "$(cat "$T/out")"
}

test_gcloud_checks_auth_and_configures_docker() {
  local gar="asia-southeast1-docker.pkg.dev/my-proj/firm-c"
  # Even if config.json already has credHelpers, expired gcloud auth must stop.
  printf '{"credHelpers":{"asia-southeast1-docker.pkg.dev":"gcloud"}}\n' >"$DOCKER_CONFIG/config.json"
  if FAKE_GCLOUD_EXPIRED=1 run_setup "$gar"; then fail "accepted expired gcloud auth"; return 1; fi
  if ! { out_has 'gcloud is not signed in' && out_has 'gcloud auth login'; }; then fail "$(cat "$T/out")"; return 1; fi

  # When gcloud is signed in and config.json lacks the host, configure-docker is called.
  printf '{"auths":{}}\n' >"$DOCKER_CONFIG/config.json"
  : >"$T/calls"
  run_setup "$gar" || { fail "$(cat "$T/out")"; return 1; }
  called '^gcloud auth configure-docker asia-southeast1-docker\.pkg\.dev --quiet$' ||
    { fail "did not run configure-docker: $(calls)"; return 1; }
  out_has 'signed in to asia-southeast1-docker.pkg.dev' || fail "$(cat "$T/out")"
}

test_missing_migrations_template_stops_cleanly_without_empty_dir() {
  rm -f "$T/repo/webrtc/scripts/fork/migrations-local-README.md"
  if run_setup "$AR"; then fail "should stop without template"; return 1; fi
  out_has 'missing template' || { fail "$(cat "$T/out")"; return 1; }
  [[ ! -d "$T/repo/db/migrations-local" ]] || fail "left empty db/migrations-local directory behind"
}

test_notes_other_uncommitted_changes_in_done() {
  put "$T/repo" webrtc/dirty.txt "uncommitted"
  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  out_has 'other uncommitted changes' || fail "$(cat "$T/out")"
}

test_wsl_without_docker_points_to_docker_desktop_wsl() {
  mkdir -p "$T/nodocker"
  local cmd p
  for cmd in bash git grep sed awk sort uname id dirname basename cat mkdir cp rm rmdir printf; do
    p=$(command -v "$cmd" 2>/dev/null || true)
    [[ -n "$p" ]] && ln -sf "$p" "$T/nodocker/$cmd"
  done
  if (cd "$T/repo" && WSL_DISTRO_NAME=Ubuntu PATH="$T/nodocker" bash webrtc/scripts/fork/setup-fork.sh "$AR") </dev/null >"$T/out" 2>&1; then
    fail "succeeded without docker in WSL"
    return 1
  fi
  if ! { out_has 'Docker is not installed in WSL' && out_has 'desktop/features/wsl'; }; then fail "$(cat "$T/out")"; return 1; fi
}

test_arm64_host_adds_amd64_platform_hint_in_done() {
  cat >"$T/bin/uname" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  -s) echo "Darwin" ;;
  -m) echo "arm64" ;;
  -r) echo "24.0.0" ;;
  *) echo "Darwin" ;;
esac
EOF
  chmod +x "$T/bin/uname"
  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  out_has "DOCKER_DEFAULT_PLATFORM=linux/amd64 AR_HOST=$AR" || fail "$(cat "$T/out")"
}

test_missing_git_stops_with_git_install_fix() {
  mkdir -p "$T/nogit"
  local cmd
  for cmd in bash dirname basename printf; do
    local p; p=$(command -v "$cmd" 2>/dev/null || true)
    [[ -n "$p" ]] && ln -sf "$p" "$T/nogit/$cmd"
  done
  if (cd "$T/repo" && PATH="$T/nogit" bash webrtc/scripts/fork/setup-fork.sh "$AR") </dev/null >"$T/out" 2>&1; then
    fail "succeeded without git"
    return 1
  fi
  if ! { out_has 'git is not installed' && out_has 'git-scm.com'; }; then fail "$(cat "$T/out")"; return 1; fi
}

run_test() {
  local name="$1"
  [[ -z "${FILTER:-}" || "$name" == *"$FILTER"* ]] || return 0
  T="$(mktemp -d "$ROOT_TMP/setup-fork-test.XXXXXXXX")"
  if ( setup_test && "$name" ); then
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
