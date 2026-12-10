#!/usr/bin/env bash
# What pr.sh push checks before it sends anything: the migration check, the
# More-In-Philippines strip check,
# the private-names check (CI cannot run it: the list is never committed) and, when
# the push touches the backend, the Newman integration tests. tsc, lint and the
# Rust unit tests run in ngit-ci and are not repeated here. All but private names
# need Docker. Every step runs even after one fails, and a PASS/FAIL summary comes last.
#
# Usage: webrtc/scripts/gitworkshop/check.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEBRTC="$(cd "$HERE/../.." && pwd)"
SUMMARY=()
FAILED=0

step() {
  local name="$1"; shift
  echo "== $name"
  if "$@"; then SUMMARY+=("PASS $name"); else SUMMARY+=("FAIL $name"); FAILED=1; fi
}
# HEAD, not the working tree: pr.sh pushes commits, and an uncommitted fix would hide a broken migration.
need_docker() { docker info >/dev/null 2>&1 || { echo "Docker is not running: start it, then rerun" >&2; return 1; }; }
migrations() {
  need_docker || return 1
  bash "$WEBRTC/scripts/check-migrations.sh" origin/main HEAD
}

# Newman only calls the API, so a push that changes none of these cannot break it.
backend_changed() {
  local mb
  mb="$(git -C "$WEBRTC" merge-base origin/main HEAD)" || { echo "no merge base with origin/main; fetch it first" >&2; return 2; }
  git -C "$WEBRTC/.." diff --name-only "$mb" HEAD -- webrtc/src-rust webrtc/db db webrtc/postman \
    webrtc/Dockerfile.backend webrtc/docker-compose.yaml | grep -q .
}

# One collection on its own Compose project, as CI's matrix leg does.
integration_leg() {
  local file="$1" name="${1%.json}" log="$LOGS/${1%.json}.log" profiles="" rc=0
  # The booking collections get a pro bono code from the paywall, so they need it as pro_bono.json does.
  case "$file" in pro_bono.json | booking.json | booking_payments.json) profiles=paywall ;; esac
  # As CI: claims need roll linking on, but lawyer_verification.json checks it is off without the key.
  if [ "$file" = invites.json ]; then export ROLL_NUMBER_HMAC_KEY="$(openssl rand -hex 32)"; else unset ROLL_NUMBER_HMAC_KEY; fi
  export COMPOSE_PROJECT_NAME="check-$$-$name" COLLECTION_FILE="$file" NEWMAN_DELAY_MS=1 COMPOSE_PROFILES="$profiles"
  docker compose --env-file "$ENVF" up --no-build --abort-on-container-exit --exit-code-from newman >"$log" 2>&1 || rc=$?
  docker compose --env-file "$ENVF" down -v --remove-orphans >/dev/null 2>&1 || true
  if [ "$rc" != 0 ]; then
    echo "-- $file failed; the end of its log:"
    grep '^newman' "$log" | tail -n 60
    echo "$file" >>"$LOGS/failed"
  fi
  return 0
}

integration() {
  local changed=0
  backend_changed || changed=$?
  if [ "$changed" = 1 ]; then echo "no backend change"; SKIPPED_INTEGRATION=1; return 0; fi
  [ "$changed" = 0 ] || return 1
  need_docker || return 1
  export BACKEND_IMAGE=auto_drafter_backend:check LOGS ENVF
  LOGS="$(mktemp -d)"
  ENVF="$LOGS/env"
  # Throwaway secrets as CI makes them; the real webrtc/.env is never read or written.
  # POSTGRES_USER must be test_user, the role dump.sql's statements name.
  cat >"$ENVF" <<EOF
POSTGRES_DB=autodrafter_test
POSTGRES_USER=test_user
POSTGRES_PASSWORD=autodrafter_test
DATABASE_URL=postgres://test_user:autodrafter_test@test-db:5432/autodrafter_test
JWT_SECRET=$(openssl rand -hex 32)
USE_HTTPS=false
AUTODRAFTER_SECRET=$(openssl rand -hex 32)
CHAT_ENCRYPTION_KEY=$(openssl rand -hex 32)
PROBONO_CODE_HMAC_KEY=$(openssl rand -hex 32)
CLAIM_CODE_HMAC_KEY=$(openssl rand -hex 32)
EOF
  (
    cd "$WEBRTC" || exit 1
    docker compose --env-file "$ENVF" build backend || exit 1
    export -f integration_leg
    find postman/collections -maxdepth 1 -name '*.json' -printf '%f\n' | sort | xargs -P4 -I{} bash -c 'integration_leg "$1"' _ {}
  ) || { rm -rf "$LOGS"; return 1; }
  local failed=""
  [ -s "$LOGS/failed" ] && failed="$(tr '\n' ' ' <"$LOGS/failed")"
  rm -rf "$LOGS"
  [ -z "$failed" ] || { echo "integration failed: $failed" >&2; return 1; }
}

step migrations migrations
step "philippines strip" bash "$WEBRTC/scripts/philippines/check-strip.sh"
SKIPPED_INTEGRATION=0
step integration integration
[ "$SKIPPED_INTEGRATION" = 1 ] && SUMMARY[${#SUMMARY[@]}-1]="SKIP integration (no backend change)"
# Passes as "skipped" for anyone without the private names file: the list itself must never be
# committed, so only its holders can check against it.
step "private names" python3 "$WEBRTC/scripts/gitworkshop/private_names.py" check "$WEBRTC/.."

echo "summary"
printf '%s\n' "${SUMMARY[@]}"
exit "$FAILED"
