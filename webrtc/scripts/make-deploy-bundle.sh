#!/usr/bin/env bash
# Builds the tarball of files a deploy copies to a VM's /opt/autodrafter. Used by both deploy
# scripts, so the test server and production always get the same layout:
#   scripts/deploy/deploy-test.sh        (test server)  -> mode "test"
#   scripts/deploy/deploy-production.sh  (production)   -> mode "production"
#
# The images carry the app itself; this bundle is only what runs beside them on the VM: the
# compose file, the relay config, the database init files, the deploy/backup scripts, the backup
# timer, the Ops Agent config, and the migrations. .env.deploy is never in it -- it lives only
# on each VM.
#
# Both modes ship the same files today; the mode is kept so each workflow states which server it
# targets. db/dump.sql is in neither: it's the CI fixture and carries 131 real users' data, so it
# must never reach a server. Every server starts from db/prod-schema.sql (docker-compose.deploy.yaml's
# DB_INIT_FILE default), and only when its database volume is empty.
#
# Mode "standard" is a firm's own server (scripts/standard-setup/publish-images.sh puts it in the
# setup image): the same core plus install.sh, update.sh and the S3 backup, without our
# Google-only backup and logging agent, and with VERSION and REGISTRY files naming the release it
# belongs to and where its images are, so install.sh needs neither built in.
#
# Usage: bash webrtc/scripts/make-deploy-bundle.sh <output.tgz> [test|production]
#        bash webrtc/scripts/make-deploy-bundle.sh <output.tgz> standard <version> <registry>
set -euo pipefail

USAGE="usage: make-deploy-bundle.sh <output.tgz> [test|production] | <output.tgz> standard <version> <registry>"
OUT="${1:?$USAGE}"
MODE="${2:-test}"
case "$MODE" in
  test | production) ;;
  standard) VERSION="${3:?$USAGE}" REGISTRY="${4:?$USAGE}" ;;
  *) echo "Unknown mode \"$MODE\": use test, production or standard." >&2; exit 1 ;;
esac
case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac # absolute, since the tar below changes directory

cd "$(dirname "$0")/../.." # repo root

files=(
  docker-compose.deploy.yaml
  coturn
  db/prod-schema.sql
  scripts/deploy-migrate.sh
  scripts/deploy-roll.sh
)
extra=()
if [ "$MODE" = standard ]; then
  files+=(scripts/standard-setup)
  # The tests stay home, and publishing images is the maintainer's job, not the Host's.
  excludes=(--exclude=scripts/standard-setup/tests --exclude=scripts/standard-setup/publish-images.sh)
  STAGE=$(mktemp -d)
  trap 'rm -rf -- "$STAGE"' EXIT
  echo "v${VERSION#v}" >"$STAGE/VERSION"
  echo "$REGISTRY" >"$STAGE/REGISTRY"
  extra=(-C "$STAGE" VERSION REGISTRY)
else
  files+=(scripts/backup-to-gcs.sh deploy/systemd deploy/ops-agent)
  excludes=()
fi

migrations=(db/migrations)
[ -d db/migrations-local ] && migrations+=(db/migrations-local)

# webrtc/* lands at the bundle's top level; the root db/migrations (and db/migrations-local, when
# a firm fork has one) land under db/, which is where deploy-migrate.sh reads them on the VM.
tar czf "$OUT" "${excludes[@]}" -C webrtc "${files[@]}" -C .. "${migrations[@]}" "${extra[@]}"
echo "==> $OUT ($MODE, $(du -h "$OUT" | cut -f1))"
