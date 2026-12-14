#!/usr/bin/env bash
#
# Checks a More-In-Philippines tree: the maintainer-only parts are gone, and what every
# organization needs (Host Branding above all) is still there. to-philippines.sh runs it before
# anything is committed; run it by hand on a clone of More-In-Philippines too.
#
# Usage: webrtc/scripts/philippines/check-ph.sh <tree>

set -uo pipefail
tree="${1:?usage: check-ph.sh <tree>}"
cd "$tree" || exit 2
fail=0
bad() { echo "check-ph: $*" >&2; fail=1; }

# Code and configuration only. Docs may still say the maintainer exists elsewhere, and old
# migrations and their dump.sql comments name the tables they once created.
code_paths=(webrtc/src webrtc/src-rust/src webrtc/src-rust/paywall
            webrtc/docker-compose.yaml webrtc/docker-compose.deploy.yaml
            webrtc/.env.example webrtc/.env.deploy.example webrtc/scripts/setup-docker.sh
            .ngit/act/workflows)
gone='host_organizations|HostOrganization|host_registry|MaintainerInstance|maintainer_keys|maintainer_secret_state|AUTODRAFTER_SECRET|app_download|api/app/android|R2_BUCKET|REGISTRY_SYNC_SECS'
# A comment in lawyer_auth.rs records an incident with the old signing key; it is history,
# not configuration.
hits="$(grep -rnE "$gone" "${code_paths[@]}" 2>/dev/null \
  | grep -vE '^webrtc/src-rust/src/components/authentication/lawyer_auth\.rs:[0-9]+:// ' || true)"
[[ -z "$hits" ]] || bad "maintainer-only code is still here:"$'\n'"$hits"

while IFS= read -r path; do
  [[ -z "$path" || "$path" == \#* ]] && continue
  [[ ! -e "$path" ]] || bad "$path should have been deleted"
done < "$(dirname "${BASH_SOURCE[0]}")/strip/delete.txt"

[[ -d db/migrations ]] && compgen -G 'db/migrations/*.sql' >/dev/null \
  || bad "db/migrations is missing or empty: forks need migrations so update.sh upgrades existing databases"

for table in host_organizations app_download_links; do
  grep -qE "CREATE TABLE (IF NOT EXISTS )?public\.$table\b" webrtc/db/schema.sql webrtc/db/dump.sql \
    && bad "webrtc/db creates $table"
done
if [[ -f webrtc/db/prod-schema.sql ]]; then
  for table in host_organizations app_download_links host_org_directory_state; do
    grep -qE "CREATE TABLE public\.$table\b" webrtc/db/prod-schema.sql \
      && bad "webrtc/db/prod-schema.sql creates $table"
  done
fi

# Kept on purpose: an organization brands its own instance.
grep -qE 'CREATE TABLE (IF NOT EXISTS )?public\.host_branding\b' webrtc/db/schema.sql \
  || bad "host_branding is missing from webrtc/db/schema.sql"
grep -q '"/host/branding"' webrtc/src-rust/src/main.rs \
  || bad "the /api/host/branding routes are missing from main.rs"
grep -rqF '/api/host/branding' webrtc/src \
  || bad "the Host Dashboard no longer calls /api/host/branding"
grep -q '"/host_identity"' webrtc/src-rust/src/main.rs \
  || bad "GET /api/host_identity is missing: the directory cannot prove this organization"

[[ "$fail" == 0 ]] && echo "check-ph: OK"
exit "$fail"
