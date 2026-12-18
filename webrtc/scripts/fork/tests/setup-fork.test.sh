#!/usr/bin/env bash
#
# Offline tests for setup-fork.sh (8-step interactive flow). Uses fake docker, gcloud, and gh
# binaries on PATH, local bare git repositories for upstream and origin, and an isolated
# DOCKER_CONFIG so nothing touches the network, real Docker, or ~/.docker/config.json.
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
  if [[ "${2:-}" == "-f" ]]; then echo "29.1.0"; else echo "Docker version 29.1.0"; fi
  exit 0
fi
if [[ "$1" == compose && "${2:-}" == version ]]; then
  [[ -z "${FAKE_COMPOSE_MISSING:-}" ]] || exit 1
  if [[ "${3:-}" == "--short" ]]; then echo "2.30.0"; else echo "Docker Compose version v2.30.0"; fi
  exit 0
fi
if [[ "$1" == login ]]; then
  if [[ " $* " == *" --password-stdin "* ]]; then
    cat >"$T/login-stdin"
  fi
  [[ -z "${FAKE_LOGIN_FAIL:-}" ]] || exit 1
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
if [[ "$1" == artifacts && "$2" == repositories && "$3" == describe ]]; then
  case "${FAKE_GAR_STATE:-exists}" in
    exists) echo "name: projects/p/locations/r/repositories/repo"; exit 0 ;;
    not_found) echo "ERROR: (gcloud.artifacts.repositories.describe) NOT_FOUND: Repository not found" >&2; exit 1 ;;
    perm_denied) echo "ERROR: (gcloud.artifacts.repositories.describe) PERMISSION_DENIED: denied" >&2; exit 1 ;;
    api_disabled) echo "ERROR: API [artifactregistry.googleapis.com] not enabled on project [my-proj]." >&2; exit 1 ;;
  esac
fi
if [[ "$1" == artifacts && "$2" == repositories && "$3" == create ]]; then
  [[ -z "${FAKE_GAR_CREATE_FAIL:-}" ]] || { echo "PERMISSION_DENIED" >&2; exit 1; }
  echo "Created repository"
  exit 0
fi
if [[ "$1" == auth && "$2" == configure-docker ]]; then
  mkdir -p "$DOCKER_CONFIG"
  printf '{"credHelpers":{"%s":"gcloud"}}\n' "$3" >"$DOCKER_CONFIG/config.json"
  exit 0
fi
exit 0
EOF
  chmod +x "$T/bin/gcloud"

  cat >"$T/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "gh $*" >>"$T/calls"
[[ -z "${FAKE_GH_FAIL:-}" ]] || exit 1
# Simulate gh auth login fixing the remote so the retry push succeeds against our bare fork.
if [[ -n "${FAKE_GH_FIX_ORIGIN:-}" ]]; then
  git remote set-url origin "$FAKE_GH_FIX_ORIGIN"
fi
exit 0
EOF
  chmod +x "$T/bin/gh"
}

make_repos() {
  git init -q --bare "$T/upstream.git"
  git init -q "$T/seed"
  mkdir -p "$T/seed/webrtc/scripts/fork" "$T/seed/webrtc/scripts/standard-setup"
  cat >"$T/seed/webrtc/scripts/fork/publish-firm-images.sh" <<'EOF'
#!/usr/bin/env bash
echo "publish AR_HOST=${AR_HOST:-} PLAT=${DOCKER_DEFAULT_PLATFORM:-} TAG=${1:-}" >>"$T/calls"
echo "==> building backend, web, yjs and peerjs as ${1:-}"
echo "==> published ${1:-} to ${AR_HOST:-}"
[[ -z "${FAKE_PUBLISH_FAIL:-}" ]] || { echo "build exploded" >&2; exit 1; }
EOF
  chmod +x "$T/seed/webrtc/scripts/fork/publish-firm-images.sh"
  cp "$SCRIPT" "$T/seed/webrtc/scripts/fork/setup-fork.sh"
  cp "$README_SRC" "$T/seed/webrtc/scripts/fork/migrations-local-README.md"
  cp "$LIB_SRC" "$T/seed/webrtc/scripts/standard-setup/lib.sh"
  git -C "$T/seed" add -A
  git -C "$T/seed" commit -q -m "release v0.9.20"
  git -C "$T/seed" tag v0.9.20
  git -C "$T/seed" remote add origin "$T/upstream.git"
  git -C "$T/seed" push -q origin main --tags

  git init -q --bare "$T/fork-origin.git"
  git -C "$T/seed" push -q "$T/fork-origin.git" main
  git clone -q "$T/fork-origin.git" "$T/repo"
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
  printf '{"auths":{"registry.firmc.example":{"auth":"dGVzdA=="},"ghcr.io":{"auth":"dGVzdA=="}}}\n' >"$DOCKER_CONFIG/config.json"
  export UPSTREAM_GITHUB="$T/upstream.git"
  export PATH="$T/bin:$PATH"
  export NO_COLOR=1
  export SETUP_FORK_ASSUME_TTY=1
  unset FAKE_DOCKER_PERM FAKE_DOCKER_DOWN FAKE_COMPOSE_MISSING FAKE_LOGIN_FAIL \
    FAKE_GCLOUD_EXPIRED FAKE_GAR_STATE FAKE_GAR_CREATE_FAIL FAKE_GH_FAIL FAKE_GH_FIX_ORIGIN FAKE_PUBLISH_FAIL
}

# Feeds newline-delimited answers ($1) into setup-fork.sh with remaining args ($2..).
run_with_input() {
  local input="$1"; shift
  (cd "$T/repo" && printf '%s' "$input" | bash webrtc/scripts/fork/setup-fork.sh "$@") >"$T/out" 2>&1
}

# Standard happy path when registry is passed as arg: Enter for Save, "firmc" for Publish.
run_setup() { run_with_input $'\nfirmc\n' "$@"; }

test_happy_path_commits_pushes_tag_publishes_and_prints_server_cmd() {
  run_setup "$AR/" || { fail "$(cat "$T/out")"; return 1; }
  [[ -f "$T/repo/db/migrations-local/README.md" ]] || { fail "README missing"; return 1; }
  [[ -z "$(git -C "$T/repo" status --porcelain)" ]] || { fail "tree not clean after Save"; return 1; }
  git -C "$T/fork-origin.git" rev-parse -q --verify refs/tags/v0.9.20 >/dev/null ||
    { fail "base tag v0.9.20 not pushed to origin"; return 1; }
  called "^publish AR_HOST=$AR PLAT= TAG=v0\.9\.20-firmc\.1$" || { fail "publish not called: $(calls)"; return 1; }
  out_has "raw.githubusercontent.com/moreinph/More-In-Philippines/v0.9.20/webrtc/scripts/fork/setup-server.sh" ||
    { fail "missing public tag-pinned server URL: $(cat "$T/out")"; return 1; }
  out_has "sudo bash /tmp/setup-server.sh $AR" || fail "$(cat "$T/out")"
}

test_no_arg_github_fork_suggests_lowercased_ghcr_address() {
  # pushInsteadOf rewrites git push to $T/fork-origin.git while keeping git remote get-url as GitHub.
  git -C "$T/repo" remote set-url origin "https://github.com/FirmC-Legal/More-In-Philippines.git"
  git config --global "url.$T/fork-origin.git.pushInsteadOf" "https://github.com/FirmC-Legal/More-In-Philippines.git"
  # Empty Enter accepts suggested ghcr.io/firmc-legal/moreinlaw, Enter for Save, "firmc" for Publish.
  run_with_input $'\n\nfirmc\n' || { fail "$(cat "$T/out")"; return 1; }
  called '^publish AR_HOST=ghcr\.io/firmc-legal/moreinlaw ' ||
    { fail "did not lowercase GitHub owner for ghcr.io: $(calls)"; return 1; }
}

test_ghcr_login_prompts_for_token_and_uses_password_stdin() {
  printf '{"auths":{}}\n' >"$DOCKER_CONFIG/config.json"
  # Username, token, Enter for Save, "firmc" for Publish.
  run_with_input $'firmc-user\nghp_secretwrite123\n\nfirmc\n' "ghcr.io/firmc/moreinlaw" ||
    { fail "$(cat "$T/out")"; return 1; }
  out_has 'does not accept your account password' || { fail "missing password warning: $(cat "$T/out")"; return 1; }
  out_has 'write:packages' || { fail "missing scope guidance: $(cat "$T/out")"; return 1; }
  out_has 'hidden as you type' || { fail "missing hidden-input note: $(cat "$T/out")"; return 1; }
  called '^docker login ghcr\.io -u firmc-user --password-stdin$' || { fail "wrong docker login call: $(calls)"; return 1; }
  grep -qx 'ghp_secretwrite123' "$T/login-stdin" || { fail "token not piped to stdin"; return 1; }
  ! called 'ghp_secretwrite123' || { fail "token leaked into argv: $(calls)"; return 1; }
}

test_rejects_uppercase_and_invalid_registry_addresses() {
  local bad
  for bad in "ghcr.io/FirmC/moreinlaw" "https://ghcr.io/firmc/moreinlaw" "--help" \
             "asia-southeast1-docker.pkg.dev/only-proj" "ghcr.io" "docker.io" "registry.digitalocean.com"; do
    if run_setup "$bad"; then fail "accepted invalid registry: $bad"; return 1; fi
  done
  if run_setup "$AR" extra-arg; then fail "accepted extra arg"; return 1; fi
}

test_google_registry_all_five_outcomes() {
  local gar="asia-southeast1-docker.pkg.dev/my-proj/firm-c"
  printf '{"auths":{}}\n' >"$DOCKER_CONFIG/config.json"

  # 1. Not signed in
  if FAKE_GCLOUD_EXPIRED=1 run_setup "$gar"; then fail "accepted expired gcloud"; return 1; fi
  if ! { out_has 'not signed in to Google Cloud' && out_has 'gcloud auth login'; }; then fail "$(cat "$T/out")"; return 1; fi

  # 2. API disabled (must NOT misreport as permission denied!)
  if FAKE_GAR_STATE=api_disabled run_setup "$gar"; then fail "accepted disabled API"; return 1; fi
  out_has 'not enabled on project my-proj' || { fail "$(cat "$T/out")"; return 1; }

  # 3. Permission denied
  if FAKE_GAR_STATE=perm_denied run_setup "$gar"; then fail "accepted perm denied"; return 1; fi
  out_has 'Artifact Registry Writer' || { fail "$(cat "$T/out")"; return 1; }

  # 4. Not found -> answer n -> stops with admin create command
  if FAKE_GAR_STATE=not_found run_with_input $'n\n' "$gar"; then fail "continued after declining create"; return 1; fi
  out_has 'gcloud artifacts repositories create firm-c --repository-format=docker --location=asia-southeast1 --project=my-proj' ||
    { fail "missing admin create command: $(cat "$T/out")"; return 1; }

  # 5. Not found -> answer y -> creates and completes
  : >"$T/calls"
  FAKE_GAR_STATE=not_found run_with_input $'y\n\nfirmc\n' "$gar" || { fail "$(cat "$T/out")"; return 1; }
  called '^gcloud artifacts repositories create firm-c --repository-format=docker --location=asia-southeast1 --project=my-proj' ||
    { fail "did not create GAR repo: $(calls)"; return 1; }
  called '^gcloud auth configure-docker asia-southeast1-docker\.pkg\.dev --quiet$' ||
    { fail "did not configure docker: $(calls)"; return 1; }
}

test_save_step_checks_dirty_tree_and_missing_git_identity() {
  put "$T/repo" webrtc/stray.txt "dirty"
  if run_setup "$AR"; then fail "should stop on unrelated dirty file"; return 1; fi
  out_has 'other uncommitted changes' || { fail "$(cat "$T/out")"; return 1; }
  rm -f "$T/repo/webrtc/stray.txt"

  git config --global --unset user.name
  if run_setup "$AR"; then fail "should stop without git user.name"; return 1; fi
  if ! { out_has 'Git does not know your name and email' && out_has 'git config --global user.name'; }; then
    fail "$(cat "$T/out")"
    return 1
  fi
}

test_save_step_falls_back_to_gh_when_github_push_refused() {
  # Point origin at an unauthenticated https://github.com/ URL whose push fails without gh.
  git -C "$T/repo" remote set-url origin "https://github.com/firmc/More-In-Philippines.git"
  git config --global "url.file:///nonexistent-noauth.pushInsteadOf" "https://github.com/firmc/More-In-Philippines.git"
  # Enter for Save, Enter for gh auth login, "firmc" for Publish.
  FAKE_GH_FIX_ORIGIN="$T/fork-origin.git" run_with_input $'\n\nfirmc\n' "$AR" ||
    { fail "$(cat "$T/out")"; return 1; }
  called '^gh auth login --hostname github\.com --git-protocol https --web$' ||
    { fail "did not invoke gh auth login: $(calls)"; return 1; }
  git -C "$T/fork-origin.git" rev-parse -q --verify refs/tags/v0.9.20 >/dev/null ||
    fail "retry push after gh did not send tag"
}

test_rerun_after_failed_publish_skips_commit_and_succeeds() {
  if FAKE_PUBLISH_FAIL=1 run_setup "$AR"; then fail "should fail when publish fails"; return 1; fi
  out_has 'build exploded' || { fail "missing publish error tail: $(cat "$T/out")"; return 1; }
  # Re-run: db/migrations-local is already committed; Save must succeed idempotently and Publish completes.
  run_setup "$AR" || { fail "re-run failed: $(cat "$T/out")"; return 1; }
  out_has 'published v0.9.20-firmc.1' || fail "$(cat "$T/out")"
}

test_arm64_host_sets_linux_amd64_for_publish() {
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
  called '^publish AR_HOST=.* PLAT=linux/amd64 TAG=v0\.9\.20-firmc\.1$' ||
    fail "did not set DOCKER_DEFAULT_PLATFORM=linux/amd64 on arm64: $(calls)"
}

test_warns_when_newer_release_not_merged_and_ignores_non_semver_tag() {
  put "$T/seed" webrtc/new.txt "v21"
  git -C "$T/seed" add -A && git -C "$T/seed" commit -q -m "release v0.9.21"
  git -C "$T/seed" tag v0.9.21
  git -C "$T/seed" push -q origin main --tags
  git -C "$T/repo" tag v2026

  run_setup "$AR" || { fail "$(cat "$T/out")"; return 1; }
  if ! { out_has 'release v0.9.20 merged into main' && out_has 'newer release v0.9.21 is available'; }; then
    fail "$(cat "$T/out")"
    return 1
  fi
  called 'TAG=v0\.9\.20-firmc\.1$' || fail "picked wrong base tag: $(calls)"
}

test_docker_permission_denied_hits_permission_stop_under_pipefail() {
  if FAKE_DOCKER_PERM="Got permission denied while trying to connect" run_setup "$AR"; then
    fail "should stop on permission denied"; return 1
  fi
  out_has "your user can't use Docker yet" || fail "$(cat "$T/out")"
}

test_wsl_without_docker_points_to_docker_desktop_wsl() {
  mkdir -p "$T/nodocker"
  local cmd p
  for cmd in bash git grep sed awk sort uname id dirname basename cat mkdir cp rm rmdir printf tr; do
    p=$(command -v "$cmd" 2>/dev/null || true)
    [[ -n "$p" ]] && ln -sf "$p" "$T/nodocker/$cmd"
  done
  if (cd "$T/repo" && WSL_DISTRO_NAME=Ubuntu PATH="$T/nodocker" bash webrtc/scripts/fork/setup-fork.sh "$AR") </dev/null >"$T/out" 2>&1; then
    fail "succeeded without docker in WSL"; return 1
  fi
  if ! { out_has 'Docker is not installed in WSL' && out_has 'desktop/features/wsl'; }; then fail "$(cat "$T/out")"; return 1; fi
}

test_missing_git_stops_with_git_install_fix() {
  mkdir -p "$T/nogit"
  local cmd p
  for cmd in bash dirname basename printf tr; do
    p=$(command -v "$cmd" 2>/dev/null || true)
    [[ -n "$p" ]] && ln -sf "$p" "$T/nogit/$cmd"
  done
  if (cd "$T/repo" && PATH="$T/nogit" bash webrtc/scripts/fork/setup-fork.sh "$AR") </dev/null >"$T/out" 2>&1; then
    fail "succeeded without git"; return 1
  fi
  if ! { out_has 'git is not installed' && out_has 'git-scm.com'; }; then fail "$(cat "$T/out")"; return 1; fi
}

test_stops_when_origin_missing_or_points_to_upstream() {
  git -C "$T/repo" remote remove origin
  if run_setup "$AR"; then fail "should stop without origin"; return 1; fi
  out_has 'no origin remote' || { fail "$(cat "$T/out")"; return 1; }

  git -C "$T/repo" remote add origin "$T/upstream.git"
  if run_setup "$AR"; then fail "should stop when origin is upstream"; return 1; fi
  out_has "MoreInLaw's own repository" || fail "$(cat "$T/out")"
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
