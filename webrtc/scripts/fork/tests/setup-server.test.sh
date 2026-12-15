#!/usr/bin/env bash
#
# Offline tests for setup-server.sh. Copies setup-server.sh alone into an isolated temporary folder
# (with no lib.sh next to it) to verify it is genuinely standalone, using fake docker/gcloud binaries.
#
# Usage:
#   bash webrtc/scripts/fork/tests/setup-server.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_SRC="$HERE/../setup-server.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }
calls() { cat "$T/calls" 2>/dev/null; }
called() { calls | grep -q -- "$1"; }
out_has() { grep -q -- "$1" "$T/out"; }

make_bundle_tar() {
  mkdir -p "$T/bundle-src/scripts/standard-setup"
  echo "v0.9.23-firmc.1" >"$T/bundle-src/VERSION"
  echo "$1" >"$T/bundle-src/REGISTRY"
  cat >"$T/bundle-src/scripts/standard-setup/install.sh" <<'EOF'
#!/usr/bin/env bash
echo "INSTALL_HANDOFF" >>"$T/calls"
EOF
  chmod +x "$T/bundle-src/scripts/standard-setup/install.sh"
  tar czf "$T/setup.tgz" -C "$T/bundle-src" .
}

make_fakes() {
  mkdir -p "$T/bin"
  cat >"$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$T/calls"
if [[ "$1" == version ]]; then
  if [[ "${2:-}" == "-f" ]]; then echo "29.10.2"; else echo "Docker 29.10.2"; fi
  exit 0
fi
if [[ "$1" == compose && "${2:-}" == version ]]; then
  if [[ "${3:-}" == "--short" ]]; then echo "5.8.1"; else echo "Compose 5.8.1"; fi
  exit 0
fi
if [[ "$1" == login ]]; then
  if [[ " $* " == *" --password-stdin "* ]]; then
    cat >"$T/login-stdin"
  fi
  [[ -z "${FAKE_LOGIN_FAIL:-}" ]] || exit 1
  mkdir -p "$DOCKER_CONFIG"
  printf '{"auths":{"%s":{"auth":"ok"}}}\n' "${@: -1}" >"$DOCKER_CONFIG/config.json"
  exit 0
fi
if [[ "$1" == pull ]]; then
  [[ -z "${FAKE_PULL_FAIL:-}" ]] || exit 1
  exit 0
fi
if [[ "$1" == run ]]; then
  cat "$T/setup.tgz"
  exit 0
fi
exit 0
EOF
  chmod +x "$T/bin/docker"

  cat >"$T/bin/gcloud" <<'EOF'
#!/usr/bin/env bash
echo "gcloud $*" >>"$T/calls"
if [[ "$1" == auth && "$2" == configure-docker ]]; then
  mkdir -p "$DOCKER_CONFIG"
  printf '{"credHelpers":{"%s":"gcloud"}}\n' "$3" >"$DOCKER_CONFIG/config.json"
  exit 0
fi
exit 0
EOF
  chmod +x "$T/bin/gcloud"
}

setup_test() {
  export T
  mkdir -p "$T/alone" "$T/srv" "$T/docker"
  # Standalone copy: no lib.sh anywhere near $T/alone/setup-server.sh.
  cp "$SCRIPT_SRC" "$T/alone/setup-server.sh"
  chmod +x "$T/alone/setup-server.sh"
  make_fakes
  export MIL_ROOT="$T/srv"
  export DOCKER_CONFIG="$T/docker"
  export PATH="$T/bin:$PATH"
  export NO_COLOR=1
  export SETUP_SERVER_ALLOW_NONROOT=1
  export SETUP_SERVER_ASSUME_TTY=1
  unset SETUP_SERVER_IS_GCP SETUP_SERVER_NO_EXEC FAKE_LOGIN_FAIL FAKE_PULL_FAIL
}

run_srv() {
  local input="$1"; shift
  (printf '%s' "$input" | bash "$T/alone/setup-server.sh" "$@") >"$T/out" 2>&1
}

test_runs_standalone_without_lib_sh_and_hands_off_to_install_sh() {
  local reg="ghcr.io/firmc/moreinlaw"
  make_bundle_tar "$reg"
  run_srv $'firmc-bot\nghp_readonly123\n' "$reg" || { fail "$(cat "$T/out")"; return 1; }
  out_has 'does not accept your account password' || { fail "missing password warning: $(cat "$T/out")"; return 1; }
  out_has 'read:packages' || { fail "missing scope guidance: $(cat "$T/out")"; return 1; }
  out_has 'hidden as you type' || { fail "missing hidden-input note: $(cat "$T/out")"; return 1; }
  called '^docker login ghcr\.io -u firmc-bot --password-stdin$' || { fail "did not run docker login: $(calls)"; return 1; }
  grep -qx 'ghp_readonly123' "$T/login-stdin" || { fail "token not piped to stdin"; return 1; }
  ! called 'ghp_readonly123' || { fail "token leaked into argv: $(calls)"; return 1; }
  called '^docker pull -q ghcr\.io/firmc/moreinlaw/setup:latest$' || { fail "did not pull setup:latest: $(calls)"; return 1; }
  called '^INSTALL_HANDOFF$' || { fail "did not hand off to install.sh: $(calls)"; return 1; }
  out_has 'unpacked v0.9.23-firmc.1' || fail "$(cat "$T/out")"
}

test_google_registry_on_google_vm_uses_gcloud() {
  local reg="asia-southeast1-docker.pkg.dev/my-proj/firm-c"
  make_bundle_tar "$reg"
  SETUP_SERVER_IS_GCP=1 run_srv "" "$reg" || { fail "$(cat "$T/out")"; return 1; }
  called '^gcloud auth configure-docker asia-southeast1-docker\.pkg\.dev --quiet$' ||
    { fail "did not configure gcloud: $(calls)"; return 1; }
  ! called '^docker login' || { fail "should not run docker login on GCP VM: $(calls)"; return 1; }
  called '^INSTALL_HANDOFF$' || fail "$(cat "$T/out")"
}

test_google_registry_on_non_google_server_uses_json_key_stdin_and_warns() {
  local reg="asia-southeast1-docker.pkg.dev/my-proj/firm-c"
  make_bundle_tar "$reg"
  echo '{"type":"service_account","key":"secret"}' >"$T/sa.json"
  SETUP_SERVER_IS_GCP=0 run_srv "$T/sa.json"$'\n' "$reg" || { fail "$(cat "$T/out")"; return 1; }
  out_has 'bills network downloads' || { fail "missing Google billing warning: $(cat "$T/out")"; return 1; }
  called '^docker login -u _json_key --password-stdin asia-southeast1-docker\.pkg\.dev$' ||
    { fail "did not use _json_key --password-stdin: $(calls)"; return 1; }
  grep -q 'service_account' "$T/login-stdin" || { fail "key file was not passed on stdin"; return 1; }
  ! called 'secret' || { fail "secret leaked into argv: $(calls)"; return 1; }
  called '^INSTALL_HANDOFF$' || fail "$(cat "$T/out")"
}

test_refuses_to_overwrite_an_already_installed_server() {
  local reg="ghcr.io/firmc/moreinlaw"
  make_bundle_tar "$reg"
  echo "AR_HOST=$reg" >"$T/srv/.env.deploy"
  if run_srv $'firmc-bot\nghp_readonly123\n' "$reg"; then fail "overwrote existing install"; return 1; fi
  if ! { out_has 'already installed' && out_has 'update.sh'; }; then fail "$(cat "$T/out")"; return 1; fi
}

test_rejects_uppercase_and_invalid_registry_addresses() {
  local bad
  for bad in "ghcr.io/FirmC/moreinlaw" "https://ghcr.io/firmc/moreinlaw" "--help" \
             "asia-southeast1-docker.pkg.dev/only-proj" "ghcr.io" "registry.digitalocean.com"; do
    if run_srv "" "$bad"; then fail "accepted invalid registry: $bad"; return 1; fi
  done
}

test_pull_failure_gives_gcp_hint_on_google_vm() {
  local reg="asia-southeast1-docker.pkg.dev/my-proj/firm-c"
  make_bundle_tar "$reg"
  if SETUP_SERVER_IS_GCP=1 FAKE_PULL_FAIL=1 run_srv "" "$reg"; then
    fail "succeeded despite failed pull"; return 1
  fi
  out_has 'Artifact Registry Reader' || fail "$(cat "$T/out")"
}

test_refuses_non_root_without_override() {
  unset SETUP_SERVER_ALLOW_NONROOT
  if [[ $(id -u) == 0 ]]; then return 0; fi
  if run_srv "" "ghcr.io/firmc/moreinlaw"; then fail "allowed non-root"; return 1; fi
  out_has 'must be run as root' || fail "$(cat "$T/out")"
}

run_test() {
  local name="$1"
  [[ -z "${FILTER:-}" || "$name" == *"$FILTER"* ]] || return 0
  T="$(mktemp -d "$ROOT_TMP/setup-server-test.XXXXXXXX")"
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
