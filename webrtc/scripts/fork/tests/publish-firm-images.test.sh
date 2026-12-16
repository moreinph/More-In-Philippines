#!/usr/bin/env bash
#
# Offline tests for publish-firm-images.sh. docker is a fake on PATH that logs every call and its
# build environment to $T/calls; a temporary git repository holds a stub make-deploy-bundle.sh,
# docker-compose.deploy.yaml and Dockerfile.setup so nothing is built or pushed.
#
# Usage:
#   bash webrtc/scripts/fork/tests/publish-firm-images.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../publish-firm-images.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
AR="registry.example.invalid/project/firm-c"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }
calls() { cat "$T/calls" 2>/dev/null; }
called() { calls | grep -q -- "$1"; }

make_fakes() {
  mkdir -p "$T/bin"
  cat >"$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$T/calls"
if [[ "$1" == compose && " $* " == *" build "* ]]; then
  echo "build-env AR_HOST=${AR_HOST:-} IMAGE_TAG=${IMAGE_TAG:-} APP_VERSION=${APP_VERSION:-} PAYMENTS_ENABLED=${PAYMENTS_ENABLED:-} VITE_WEB_LAWYER_SIGNUP=${VITE_WEB_LAWYER_SIGNUP:-}" >>"$T/calls"
  [[ -z "${FAKE_BUILD_FAIL:-}" ]] || exit 1
fi
if [[ "$1" == build && -n "${FAKE_SETUP_BUILD_FAIL:-}" ]]; then
  exit 1
fi
if [[ "$1" == push && -n "${FAKE_PUSH_FAIL_ONCE:-}" && "$2" == *"$FAKE_PUSH_FAIL_ONCE"* && ! -f "$T/push-failed-once" ]]; then
  : >"$T/push-failed-once"
  exit 1
fi
if [[ "$1" == push && -n "${FAKE_PUSH_FAIL:-}" && "$2" == *"$FAKE_PUSH_FAIL"* ]]; then
  exit 1
fi
exit 0
EOF
  chmod +x "$T/bin/docker"
}

put() { mkdir -p "$(dirname "$1/$2")" && printf '%s\n' "$3" >"$1/$2"; }

make_fork_repo() {
  git init -q "$T/repo"
  put "$T/repo" webrtc/docker-compose.deploy.yaml "services: {}"
  put "$T/repo" webrtc/Dockerfile.setup "FROM busybox"
  mkdir -p "$T/repo/webrtc/scripts"
  cat >"$T/repo/webrtc/scripts/make-deploy-bundle.sh" <<'EOF'
#!/usr/bin/env bash
echo "bundle $*" >>"$T/calls"
mkdir -p "$(dirname "$1")"
printf 'bundle' >"$1"
EOF
  chmod +x "$T/repo/webrtc/scripts/make-deploy-bundle.sh"
  git -C "$T/repo" add -A && git -C "$T/repo" commit -q -m "upstream base"
  git -C "$T/repo" tag v0.9.17

  # Unmerged side branch holding a newer upstream release tag not merged into main.
  git -C "$T/repo" checkout -q -b other-release
  put "$T/repo" webrtc/src/other.ts "other"
  git -C "$T/repo" add -A && git -C "$T/repo" commit -q -m "other release"
  git -C "$T/repo" tag v0.9.18

  git -C "$T/repo" checkout -q main
  put "$T/repo" webrtc/src/firm.ts "firm c"
  git -C "$T/repo" add -A && git -C "$T/repo" commit -q -m "firm customization"
}

setup_test() {
  export T
  export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  git config --global init.defaultBranch main
  git config --global user.name "Test" && git config --global user.email test@example.invalid
  make_fakes
  make_fork_repo
  export PATH="$T/bin:$PATH" AR_HOST="$AR" TMPDIR="$T/tmp" PUSH_RETRY_DELAY=0
  mkdir -p "$T/tmp"
  unset FAKE_BUILD_FAIL FAKE_SETUP_BUILD_FAIL FAKE_PUSH_FAIL FAKE_PUSH_FAIL_ONCE PAYMENTS_ENABLED VITE_WEB_LAWYER_SIGNUP
}

publish() { (cd "$T/repo" && bash "$SCRIPT" "$@") >"$T/out" 2>&1; }
nothing_pushed() { ! called '^docker push' || fail "pushed: $(calls | grep '^docker push')"; }

test_builds_all_four_and_the_setup_image_then_pushes_all_five() {
  publish v0.9.17-firmc.1 || { fail "$(cat "$T/out")"; return 1; }
  called '^docker compose -f webrtc/docker-compose\.deploy\.yaml build backend web yjs peerjs$' ||
    { fail "did not build the four services explicitly: $(calls)"; return 1; }
  ! called 'paywall' || { fail "should not build paywall separately: $(calls)"; return 1; }
  called "^docker build -f webrtc/Dockerfile\.setup -t $AR/setup:v0\.9\.17-firmc\.1 " ||
    { fail "did not build setup image: $(calls)"; return 1; }
  local img
  for img in backend web yjs peerjs setup; do
    called "^docker push $AR/$img:v0\.9\.17-firmc\.1$" || { fail "did not push $img: $(calls)"; return 1; }
  done
  called "^docker tag $AR/setup:v0\.9\.17-firmc\.1 $AR/setup:latest$" ||
    { fail "did not tag setup:latest: $(calls)"; return 1; }
  called "^docker push $AR/setup:latest$" || fail "did not push setup:latest: $(calls)"
}

test_retries_a_transient_push_failure_once() {
  FAKE_PUSH_FAIL_ONCE=peerjs:v0.9.17-firmc.1 publish v0.9.17-firmc.1 || { fail "$(cat "$T/out")"; return 1; }
  local count
  count=$(calls | grep -c "^docker push $AR/peerjs:v0\.9\.17-firmc\.1$")
  [[ "$count" -eq 2 ]] || { fail "expected 2 push attempts for peerjs, got $count: $(calls)"; return 1; }
  called "^docker push $AR/setup:latest$" || fail "did not finish publishing after retry: $(calls)"
}

test_moves_latest_only_after_every_push() {
  publish v0.9.17-firmc.1 || { fail "$(cat "$T/out")"; return 1; }
  local last_push
  last_push=$(calls | grep '^docker push ' | tail -n 1)
  [[ "$last_push" == "docker push $AR/setup:latest" ]] ||
    { fail "setup:latest was not the last push: $(calls | grep '^docker push')"; return 1; }

  : >"$T/calls"
  if FAKE_PUSH_FAIL=setup:v0.9.17-firmc.1 publish v0.9.17-firmc.1; then
    fail "succeeded despite failed setup push"
    return 1
  fi
  ! called 'setup:latest' || fail "moved setup:latest after failed push: $(calls)"
}

test_a_failed_build_pushes_nothing() {
  if FAKE_BUILD_FAIL=1 publish v0.9.17-firmc.1; then
    fail "succeeded despite failed compose build"
    return 1
  fi
  nothing_pushed || return 1

  : >"$T/calls"
  if FAKE_SETUP_BUILD_FAIL=1 publish v0.9.17-firmc.1; then
    fail "succeeded despite failed setup build"
    return 1
  fi
  nothing_pushed
}

test_refuses_without_ar_host() {
  unset AR_HOST
  if publish v0.9.17-firmc.1; then fail "published without AR_HOST"; return 1; fi
  grep -q 'AR_HOST' "$T/out" || { fail "$(cat "$T/out")"; return 1; }
  ! called '^docker' || fail "called docker before refusing: $(calls)"
}

test_refuses_a_label_without_a_firm_part() {
  if publish v0.9.17; then fail "accepted label without firm suffix"; return 1; fi
  grep -qi 'firm release label' "$T/out" || { fail "$(cat "$T/out")"; return 1; }
  ! called '^docker' || fail "called docker before refusing: $(calls)"
}

test_refuses_a_label_update_sh_would_refuse() {
  if publish v0.9.17-firm_c.1; then fail "accepted underscore in suffix"; return 1; fi
  grep -qi 'firm release label' "$T/out" || { fail "$(cat "$T/out")"; return 1; }
  if publish v0.9.17-firmc+1; then fail "accepted plus in suffix"; return 1; fi
  grep -qi 'firm release label' "$T/out" || { fail "$(cat "$T/out")"; return 1; }
  ! called '^docker' || fail "called docker before refusing: $(calls)"
}

test_normalizes_a_label_without_leading_v() {
  publish 0.9.17-firmc.1 || { fail "$(cat "$T/out")"; return 1; }
  called 'IMAGE_TAG=v0\.9\.17-firmc\.1 ' || { fail "IMAGE_TAG not normalized: $(calls)"; return 1; }
  called 'APP_VERSION=v0\.9\.17-firmc\.1 ' || { fail "APP_VERSION not normalized: $(calls)"; return 1; }
  called "^bundle .* standard v0\.9\.17-firmc\.1 $AR$" || { fail "bundle version not normalized: $(calls)"; return 1; }
  called "^docker push $AR/backend:v0\.9\.17-firmc\.1$" || { fail "backend tag not normalized: $(calls)"; return 1; }
  called "^docker push $AR/setup:v0\.9\.17-firmc\.1$" || fail "setup tag not normalized: $(calls)"
}

test_refuses_a_base_release_not_merged() {
  if publish v0.9.18-firmc.1; then fail "accepted unmerged base release v0.9.18"; return 1; fi
  grep -qi 'not merged' "$T/out" || { fail "$(cat "$T/out")"; return 1; }
  if publish v0.9.99-firmc.1; then fail "accepted missing base release v0.9.99"; return 1; fi
  grep -qi 'does not exist' "$T/out" || { fail "$(cat "$T/out")"; return 1; }
  ! called '^docker' || fail "called docker before refusing: $(calls)"
}

test_refuses_uncommitted_changes() {
  echo "dirty" >>"$T/repo/webrtc/src/firm.ts"
  if publish v0.9.17-firmc.1; then fail "accepted modified tracked file"; return 1; fi
  grep -qi 'uncommitted' "$T/out" || { fail "$(cat "$T/out")"; return 1; }
  git -C "$T/repo" checkout -- webrtc/src/firm.ts

  echo "untracked" >"$T/repo/untracked.sql"
  if publish v0.9.17-firmc.1; then fail "accepted untracked file"; return 1; fi
  grep -qi 'uncommitted' "$T/out" || { fail "$(cat "$T/out")"; return 1; }
  ! called '^docker' || fail "called docker before refusing: $(calls)"
}

test_the_setup_image_names_the_firms_registry() {
  publish v0.9.17-firmc.1 || { fail "$(cat "$T/out")"; return 1; }
  called "^bundle .* standard v0\.9\.17-firmc\.1 $AR$" ||
    fail "make-deploy-bundle.sh did not receive firm registry: $(calls)"
}

test_bakes_the_label_into_the_web_image() {
  publish v0.9.17-firmc.1 || { fail "$(cat "$T/out")"; return 1; }
  called 'APP_VERSION=v0\.9\.17-firmc\.1 ' || { fail "APP_VERSION not exported: $(calls)"; return 1; }
  called 'PAYMENTS_ENABLED=true ' || { fail "PAYMENTS_ENABLED did not default to true: $(calls)"; return 1; }
  called 'VITE_WEB_LAWYER_SIGNUP=true$' || { fail "VITE_WEB_LAWYER_SIGNUP did not default to true: $(calls)"; return 1; }

  : >"$T/calls"
  PAYMENTS_ENABLED=false VITE_WEB_LAWYER_SIGNUP=false publish v0.9.17-firmc.1 || { fail "$(cat "$T/out")"; return 1; }
  called 'PAYMENTS_ENABLED=false ' || { fail "PAYMENTS_ENABLED override ignored: $(calls)"; return 1; }
  called 'VITE_WEB_LAWYER_SIGNUP=false$' || fail "VITE_WEB_LAWYER_SIGNUP override ignored: $(calls)"
}

run_test() {
  local name="$1"
  [[ -z "${FILTER:-}" || "$name" == *"$FILTER"* ]] || return 0
  T="$(mktemp -d "$ROOT_TMP/publish-firm-images-test.XXXXXXXX")"
  ( setup_test && "$name" )
  if [[ $? -eq 0 ]]; then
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
