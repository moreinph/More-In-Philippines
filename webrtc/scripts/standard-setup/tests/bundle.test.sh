#!/usr/bin/env bash
#
# Tests make-deploy-bundle.sh's standard mode, the files a Standard setup server receives inside
# the setup image: everything install.sh and update.sh need beside the images, the release's
# version and registry, and nothing of ours (the CI fixture with real users' data, our Google-only
# backup and logging agent, the tests, the maintainer's publish script).
#
# Usage:
#   bash webrtc/scripts/standard-setup/tests/bundle.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLER="$HERE/../../make-deploy-bundle.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }
has() { grep -qxE "(\./)?$1/?" "$T/list"; }

make_bundle() {
  OUT=$(bash "$BUNDLER" "$T/b.tgz" "$@" 2>&1)
  STATUS=$?
  [[ $STATUS -ne 0 ]] || tar tzf "$T/b.tgz" >"$T/list"
}

test_standard_carries_what_install_and_update_need() {
  make_bundle standard 1.2.0 registry.example.invalid/p/public
  [[ $STATUS -eq 0 ]] || fail "bundling failed ($STATUS): $OUT" || return 1
  local f
  for f in docker-compose.deploy.yaml coturn/turnserver.conf db/prod-schema.sql \
    scripts/deploy-roll.sh scripts/deploy-migrate.sh VERSION REGISTRY \
    scripts/standard-setup/settings.list scripts/standard-setup/install.sh \
    scripts/standard-setup/update.sh scripts/standard-setup/backup.sh scripts/standard-setup/lib.sh \
    scripts/standard-setup/systemd/moreinlaw-backup.timer \
    scripts/standard-setup/web/setup_web.py scripts/standard-setup/web/index.html; do
    has "$f" || fail "missing $f" || return 1
  done
  grep -q '^db/migrations/.*\.sql$' "$T/list" || fail "no migrations"
}

test_standard_records_the_version_and_the_registry_it_was_made_for() {
  make_bundle standard 1.2.0 registry.example.invalid/p/public
  [[ "$(tar xzOf "$T/b.tgz" VERSION)" == "v1.2.0" ]] || fail "VERSION is $(tar xzOf "$T/b.tgz" VERSION)" || return 1
  [[ "$(tar xzOf "$T/b.tgz" REGISTRY)" == "registry.example.invalid/p/public" ]] ||
    fail "REGISTRY is $(tar xzOf "$T/b.tgz" REGISTRY)"
}

test_standard_leaves_out_what_only_we_use() {
  make_bundle standard 1.2.0 registry.example.invalid/p/public
  [[ $STATUS -eq 0 ]] || fail "bundling failed ($STATUS): $OUT" || return 1
  local bad
  bad=$(grep -E 'dump\.sql|/tests/|publish-images\.sh|backup-to-gcs\.sh|ops-agent|^deploy/systemd' "$T/list")
  [[ -z "$bad" ]] || fail "should not be there: $bad"
}

test_standard_refuses_without_a_version_or_a_registry() {
  make_bundle standard
  [[ $STATUS -ne 0 ]] || fail "made a standard bundle with no version" || return 1
  make_bundle standard 1.2.0
  [[ $STATUS -ne 0 ]] || fail "made a standard bundle with no registry"
}

test_our_own_modes_are_unchanged() {
  make_bundle production
  [[ $STATUS -eq 0 ]] || fail "bundling failed ($STATUS): $OUT" || return 1
  has scripts/backup-to-gcs.sh || fail "production lost backup-to-gcs.sh" || return 1
  ! grep -q 'standard-setup' "$T/list" || fail "production carries the Standard setup"
}

make_skeleton_repo() {
  local r="$T/repo"
  mkdir -p "$r/db/migrations" \
    "$r/webrtc/coturn" "$r/webrtc/db" "$r/webrtc/scripts/standard-setup" \
    "$r/webrtc/deploy/systemd" "$r/webrtc/deploy/ops-agent"
  cp "$BUNDLER" "$r/webrtc/scripts/make-deploy-bundle.sh"
  : >"$r/webrtc/docker-compose.deploy.yaml"
  : >"$r/webrtc/coturn/turnserver.conf"
  : >"$r/webrtc/db/prod-schema.sql"
  : >"$r/webrtc/scripts/deploy-migrate.sh"
  : >"$r/webrtc/scripts/deploy-roll.sh"
  : >"$r/webrtc/scripts/backup-to-gcs.sh"
  : >"$r/webrtc/scripts/standard-setup/install.sh"
  : >"$r/webrtc/deploy/systemd/backup.timer"
  : >"$r/webrtc/deploy/ops-agent/config.yaml"
  echo "SELECT 1;" >"$r/db/migrations/001_one.sql"
}

test_ships_the_firms_migrations_when_present() {
  make_skeleton_repo
  mkdir -p "$T/repo/db/migrations-local"
  echo "SELECT 2;" >"$T/repo/db/migrations-local/001_x_intake.sql"
  local skel="$T/repo/webrtc/scripts/make-deploy-bundle.sh"

  BUNDLER="$skel" make_bundle standard 1.2.0-firmc.1 registry.example.invalid/p/firm
  [[ $STATUS -eq 0 ]] || fail "standard bundling failed ($STATUS): $OUT" || return 1
  has db/migrations-local/001_x_intake.sql || fail "standard bundle missing migrations-local: $(cat "$T/list")" || return 1

  BUNDLER="$skel" make_bundle production
  [[ $STATUS -eq 0 ]] || fail "production bundling failed ($STATUS): $OUT" || return 1
  has db/migrations-local/001_x_intake.sql || fail "production bundle missing migrations-local: $(cat "$T/list")"
}

test_bundles_as_before_without_a_firm_folder() {
  make_skeleton_repo
  local skel="$T/repo/webrtc/scripts/make-deploy-bundle.sh"
  BUNDLER="$skel" make_bundle standard 1.2.0 registry.example.invalid/p/public
  [[ $STATUS -eq 0 ]] || fail "bundling without migrations-local failed ($STATUS): $OUT" || return 1
  has db/migrations/001_one.sql || fail "missing db/migrations/001_one.sql" || return 1
  ! grep -q 'migrations-local' "$T/list" || fail "unexpected migrations-local in bundle"
}

run_test() {
  local name="$1"
  [[ -z "${FILTER:-}" || "$name" == *"$FILTER"* ]] || return 0
  T="$(mktemp -d "$ROOT_TMP/bundle-test.XXXXXXXX")"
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
