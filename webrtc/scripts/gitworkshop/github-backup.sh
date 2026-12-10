#!/usr/bin/env bash
#
# Keeps a private GitHub copy of each team repository's main line, so the code survives if the
# relays lose it. Run every 15 minutes by github-backup.timer on serverlan, as the autodeploy user.
#
# Each run reads the branch (main unless the repository's line names another) from the team
# repository and pushes it unchanged (same commits, same ids, npub authors) to the same branch of
# the GitHub repository. It never forces: if GitHub's copy is not an ancestor of the team's
# branch (someone committed on GitHub, or the branch was rewritten), that repository is not sent
# and the run fails in the journal for a person to look at. The other repositories still go.
#
# Usage:
#   webrtc/scripts/gitworkshop/github-backup.sh
#
# Settings: GITHUB_BACKUP_REPOS (lines of "<source> <github-url> [branch]", branch default main;
# default the six team repositories and their MoreInLaw/ copies), GITHUB_BACKUP_STATE (default
# ~/.local/state/github-backup), GITHUB_BACKUP_TOKEN_FILE (default
# ~/.config/github-backup/token, a fine-grained token with Contents read and write on the
# copies) and GITHUB_BACKUP_TIMEOUT (seconds for each read or push, default 300).

set -uo pipefail

TEAM="nostr://npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v/relay.ngit.dev"
REPOS="${GITHUB_BACKUP_REPOS:-$TEAM/MoreInLaw-Online https://github.com/MoreInLaw/MoreInLaw-Online.git
$TEAM/MoreInLaw-Offline https://github.com/MoreInLaw/MoreInLaw-Offline.git main-dev
$TEAM/MoreInLaw-Download https://github.com/MoreInLaw/MoreInLaw.net.git
$TEAM/PerContribution https://github.com/MoreInLaw/PerContribution.git
$TEAM/Gemma4Abstraction https://github.com/MoreInLaw/Gemma4Abstraction.git
$TEAM/ContinuousProjectsGUI https://github.com/MoreInLaw/ContinuousProjectsGUI.git}"
STATE="${GITHUB_BACKUP_STATE:-$HOME/.local/state/github-backup}"
TOKEN_FILE="${GITHUB_BACKUP_TOKEN_FILE:-$HOME/.config/github-backup/token}"
NET_TIMEOUT="${GITHUB_BACKUP_TIMEOUT:-300}"
say() { echo "==> $*"; }
warn() { echo "github-backup: $*" >&2; }
net() { timeout --kill-after=10 "$NET_TIMEOUT" git "$@"; }

mkdir -p "$STATE"
exec 9>"$STATE/lock"
flock -n 9 || { say "a run is still going; skipped"; exit 0; }

# Given through GIT_CONFIG_* rather than a URL or -c, so the token is never in a process's
# command line or in git's error messages. The empty helper first drops any the user has.
if [[ -f "$TOKEN_FILE" ]]; then
  export GIT_CONFIG_COUNT=2 GIT_TERMINAL_PROMPT=0
  export GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0=
  export GIT_CONFIG_KEY_1=credential.https://github.com.helper
  printf -v GIT_CONFIG_VALUE_1 \
    '!f() { test "$1" = get || exit 0; echo username=x-access-token; printf "password=%%s\\n" "$(tr -d "[:space:]" <%q)"; }; f' \
    "$TOKEN_FILE"
  export GIT_CONFIG_VALUE_1
fi

backup_one() {
  local src="$1" dest="$2" branch="$3" url="$1" name mirror theirs ours ref
  name="$(basename "${src%.git}")"
  if [[ "$dest" == https://github.com/* && ! -f "$TOKEN_FILE" ]]; then
    warn "$name: no token at $TOKEN_FILE, so nothing was sent"; return 1
  fi
  # Reading needs no signature, so the grasp server's plain git address avoids ngit here.
  if [[ "$url" =~ ^nostr://([^/]+)/([^/]+)/(.+)$ ]]; then
    url="https://${BASH_REMATCH[2]}/${BASH_REMATCH[1]}/${BASH_REMATCH[3]}.git"
  fi
  ref="refs/heads/$branch"
  mirror="$STATE/$name.git"
  [[ -d "$mirror/objects" ]] || git init -q --bare "$mirror"
  net -C "$mirror" fetch -q "$url" "+$ref:$ref" \
    || { warn "$name: could not read $branch from $src within ${NET_TIMEOUT}s"; return 1; }
  ours="$(git -C "$mirror" rev-parse "$ref")"

  theirs="$(net -C "$mirror" ls-remote "$dest" "$ref")" \
    || { warn "$name: could not read $dest within ${NET_TIMEOUT}s"; return 1; }
  theirs="${theirs%%[[:space:]]*}"
  if [[ "$theirs" == "$ours" ]]; then
    say "$name $branch: up to date at ${ours:0:8}"; return 0
  fi
  if [[ -n "$theirs" ]] && ! git -C "$mirror" merge-base --is-ancestor "$theirs" "$ours" 2>/dev/null; then
    warn "$name: $dest's $branch (${theirs:0:8}) is not part of the team's (${ours:0:8}), so it was not sent. Someone committed on GitHub, or $branch was rewritten; a person must decide which to keep."
    return 1
  fi
  net -C "$mirror" push -q "$dest" "$ref:$ref" \
    || { warn "$name: $dest refused the push or did not answer; nothing changed there"; return 1; }
  say "$name $branch: sent ${theirs:0:8}..${ours:0:8}"
}

failed=0
while read -r src dest branch; do
  [[ -n "$src" ]] || continue
  backup_one "$src" "$dest" "${branch:-main}" || failed=1
done <<<"$REPOS"
exit "$failed"
