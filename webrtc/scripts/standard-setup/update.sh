#!/usr/bin/env bash
#
# Moves a Standard setup server to another MoreInLaw release. Run as root:
#
#   sudo /opt/moreinlaw/scripts/standard-setup/update.sh 1.3.0    # or no version: the latest
#   sudo /opt/moreinlaw/scripts/standard-setup/update.sh --web    # the same, from a browser page
#
#   1. Downloads that release's setup image (the files beside the images).
#   2. Compares .env.deploy with the release's settings list: a new secret is made and added; a
#      new setting the Host must answer stops the update, named, before anything changes.
#   3. Keeps the current files in .previous-bundle/ and puts the release's in their place.
#   4. Runs deploy-roll.sh: backup, migrations, the new containers, health check, and the
#      previous version back if the new one does not come up. On failure the previous files
#      are put back too. .env.deploy and backups/ are never replaced.
#
# An older version works the same way, as a rollback: migrations only ever add, so the older
# images still run on the newer database.
#
# --web serves the page on this server's own loopback only (web/setup_web.py --mode update), so
# the Host reaches it through an SSH tunnel and nothing new is exposed.

set -euo pipefail

# Bash reads a script while it runs it, and step 3 replaces this very file: carry on from a copy.
# web/ goes along because the page is read from disk on every request, so it would otherwise
# change under the Host's eyes in the middle of the update.
if [[ -z "${MIL_UPDATE_COPY:-}" ]]; then
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  copy="$(mktemp -d)"
  trap 'rm -rf -- "$copy"' EXIT
  cp "$here/update.sh" "$here/lib.sh" "$copy/"
  [[ ! -d "$here/web" ]] || cp -r "$here/web" "$copy/"
  # The copy's own name would mean nothing in a hint, so it is told the real script and arguments.
  MIL_UPDATE_SELF="$here/update.sh" MIL_UPDATE_ARGS="$*" MIL_UPDATE_COPY="$copy" \
    MIL_ROOT="${MIL_ROOT:-$(cd "$here/../.." && pwd)}" exec bash "$copy/update.sh" "$@"
fi
# Under the page the copy stays: the page still reads its file from there after this ends, and
# serve_page's own run (no MIL_WEB) removes it.
trap '[[ -n "${MIL_WEB:-}" ]] || rm -rf -- "$MIL_UPDATE_COPY"' EXIT

# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
BUNDLE_ITEMS=(docker-compose.deploy.yaml coturn db scripts VERSION REGISTRY)
PREVIOUS="$MIL_ROOT/.previous-bundle"
PYTHON="${MIL_PYTHON:-python3}"
STEP_TOTAL=4
RUN_AGAIN="sudo $MIL_ROOT/scripts/standard-setup/update.sh"

# $1: a folder holding a whole bundle. Replaces the server's bundle files with its.
put_bundle() {
  local item
  for item in "${BUNDLE_ITEMS[@]}"; do
    rm -rf -- "${MIL_ROOT:?}/$item" || return 1
    [[ ! -e "$1/$item" ]] || cp -a "$1/$item" "$MIL_ROOT/" || return 1
  done
}

# Called inside an if, where set -e is off, so every step reports its own failure.
keep_previous() {
  local item
  rm -rf -- "$PREVIOUS" && mkdir -p "$PREVIOUS" || return 1
  for item in "${BUNDLE_ITEMS[@]}"; do
    [[ ! -e "$MIL_ROOT/$item" ]] || cp -a "$MIL_ROOT/$item" "$PREVIOUS/" || return 1
  done
}

# Puts the kept files back and sets STOP_STATUS to what is true afterwards.
restore_previous() {
  if put_bundle "$PREVIOUS"; then
    STOP_STATUS="The previous version's files are back in place."
  else
    STOP_STATUS="The previous version's files could not all be put back; they are kept in $PREVIOUS, so copy them over $MIL_ROOT by hand."
  fi
}

note_of() { awk -F'|' -v k="$1" '$1 == k { print $3 }' "$2"; }

page_available() { command -v "$PYTHON" >/dev/null 2>&1 && [[ -f "$MIL_UPDATE_COPY/web/setup_web.py" ]]; }

# $1: AR_HOST. Prints the highest stable vX.Y.Z tag of its setup image, or "latest" when the registry
# cannot be read. The page and the update must name the same release, and "latest" can move between
# the Host reading the page and clicking Update. The public registry answers tags/list anonymously.
newest_tag() {
  local newest
  newest=$(curl -fsS --max-time 10 "https://${1%%/*}/v2/${1#*/}/setup/tags/list" 2>/dev/null |
    grep -oE '"v[0-9]+\.[0-9]+\.[0-9]+"' | tr -d '"' | sort -V | tail -n 1) || newest=""
  echo "${newest:-latest}"
}

# $1: the version asked for ("latest" for none). Runs the page in place of the terminal run; the
# page starts this script again for the update itself, and its exit code is the update's.
serve_page() {
  # Not exec: the copy holds the page file, so it must outlive the page.
  "$PYTHON" "$MIL_UPDATE_COPY/web/setup_web.py" --mode update --script "$MIL_UPDATE_COPY/update.sh" \
    --current "$(cat "$MIL_ROOT/VERSION" 2>/dev/null || echo unknown)" --target "$1"
}

main() {
  ui_init
  local web=0 arg
  local -a args=()
  for arg in "$@"; do
    if [[ "$arg" == --web ]]; then web=1; else args+=("$arg"); fi
  done
  set -- "${args[@]+"${args[@]}"}"
  [[ "$(id -u)" == 0 ]] || die "run it as root: sudo ${MIL_UPDATE_SELF:-$0} ${MIL_UPDATE_ARGS:-}"
  [[ -f "$ENV_FILE" ]] || die "$ENV_FILE is missing, so MoreInLaw is not installed here; run install.sh first"
  local tag="latest" registry version new_list missing added key item current
  if [[ -n "${1:-}" ]]; then
    [[ "$1" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] ||
      die "\"$1\" is not a version; give one such as 1.3.0, or nothing for the latest"
    tag="v${1#v}"
  fi
  registry=$(env_get AR_HOST) || die "$ENV_FILE has no AR_HOST; it says where the images come from"
  if [[ $web == 1 ]]; then
    if page_available; then
      current=$(cat "$MIL_ROOT/VERSION" 2>/dev/null || echo unknown)
      if [[ -z "${1:-}" ]]; then
        # Firm releases carry a -<firm> suffix and may sit on a private registry; latest always tracks them.
        if [[ "$current" == *-* ]]; then tag="latest"; else tag=$(newest_tag "$registry"); fi
      fi
      if [[ "${tag#v}" == "${current#v}" ]]; then
        say "already on $current"
        return 0
      fi
      serve_page "$tag"
      return
    fi
    note_warn "python3 is not available here, so there is no browser page; carrying on in the terminal"
  fi

  STAGE=$(mktemp -d)
  # Under the page the copy stays: the page still reads its file from there after this ends.
  trap 'rm -rf -- "$STAGE"; [[ -n "${MIL_WEB:-}" ]] || rm -rf -- "$MIL_UPDATE_COPY"' EXIT
  current=$(cat "$MIL_ROOT/VERSION" 2>/dev/null || echo unknown)

  step 1 "Download"
  docker pull -q "$registry/setup:$tag" >/dev/null ||
    stop "could not download $registry/setup:$tag" \
      "check the version and this server's internet access (if the registry is private, sign this server in to it as root)" "" "$RUN_AGAIN"
  docker run --rm "$registry/setup:$tag" >"$STAGE/setup.tgz" ||
    stop "could not read the files of $tag" "check this server's internet access" "" "$RUN_AGAIN"
  mkdir -p "$STAGE/new"
  tar xzf "$STAGE/setup.tgz" -C "$STAGE/new" ||
    stop "the files of $tag could not be unpacked" "run it again; if it repeats, give another version" "" "$RUN_AGAIN"
  version=$(cat "$STAGE/new/VERSION" 2>/dev/null) ||
    stop "the files of $tag carry no VERSION" "give another version" "" "$RUN_AGAIN"
  new_list="$STAGE/new/scripts/standard-setup/settings.list"
  [[ -f "$new_list" ]] ||
    stop "the files of $tag carry no settings list" "give another version" "" "$RUN_AGAIN"
  if [[ "$version" == "$current" ]]; then
    ok "already on $version"
    return 0
  fi
  ok "$version (you run $current)"

  step 2 "Settings"
  missing=$(SETTINGS_LIST="$new_list" missing_required)
  if [[ -n "$missing" ]]; then
    for key in $missing; do detail "$key: $(note_of "$key" "$new_list")"; done
    stop "$version needs settings this server does not have yet" \
      "add them to $ENV_FILE (the release notes say what to put)" "" "$RUN_AGAIN"
  fi
  added=$(SETTINGS_LIST="$new_list" fill_generated)
  if [[ -n "$added" ]]; then
    ok "$version adds new secrets: ${added//$'\n'/ }"
    note_warn "save a new copy of $ENV_FILE off this server: the old copy lacks them"
    emit settings "$ENV_FILE"
  else
    ok "nothing new to answer"
  fi

  step 3 "Files"
  keep_previous ||
    stop "the current files could not be kept in $PREVIOUS" "free some disk space on this server" "df -h $MIL_ROOT" "$RUN_AGAIN"
  if ! put_bundle "$STAGE/new"; then
    restore_previous
    stop "the files of $version could not be put in place" "free some disk space on this server" "df -h $MIL_ROOT" "$RUN_AGAIN"
  fi
  ok "the previous files are kept in $PREVIOUS"

  step 4 "Restart"
  if bash "$MIL_ROOT/scripts/deploy-roll.sh" "$version" "$version" >"$STAGE/roll.log" 2>&1; then
    # The new version is running by now: a timer that will not install is no reason to swap files back.
    install_backup_timer || note_warn "the daily backup timer could not be set up; run $MIL_ROOT/scripts/standard-setup/update.sh again"
    ok "now running $version"
    return 0
  fi
  restore_previous
  while IFS= read -r line; do detail "$line"; done < <(tail -n 15 "$STAGE/roll.log")
  stop "the update to $version failed" \
    "read the lines above; the previous version's containers are started again by the roll" \
    "docker compose -f $MIL_ROOT/docker-compose.deploy.yaml ps" "$RUN_AGAIN"
}

main "$@"
