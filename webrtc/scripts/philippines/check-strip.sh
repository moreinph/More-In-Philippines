#!/usr/bin/env bash
#
# Checks that the More-In-Philippines strip (strip/delete.txt and strip/online-to-ph.patch) still
# applies to a tree, without changing it. Run by CI and by pr.sh push on every change: before this,
# a pull request that edited a stripped file broke the strip unnoticed, and the next release then
# failed to reach More-In-Philippines (v0.9.7, v0.9.9 and v0.9.19, each found only after the
# release was cut).
#
# A tree that is already stripped passes too: More-In-Philippines runs the same CI.
#
# When it fails, refresh the strip as to-philippines.sh's header says, in the same change.
#
# Usage: webrtc/scripts/philippines/check-strip.sh [<tree>]   (default: this repository)
# Settings: PH_STRIP_DIR replaces strip/, for the tests.

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STRIP="${PH_STRIP_DIR:-$HERE/strip}"
tree="${1:-$(cd "$HERE/../../.." && pwd)}"
cd "$tree" || exit 2

deletes=()
while IFS= read -r path || [[ -n "$path" ]]; do
  [[ -z "$path" || "$path" == \#* ]] || deletes+=("$path")
done <"$STRIP/delete.txt"
present=0
for path in "${deletes[@]}"; do [[ -e "$path" ]] && present=$((present + 1)); done

# Plain apply, not to-philippines.sh's --3way: a patch that needs a merge to land is one release
# away from a conflict. db/migrations is excluded from the reverse check because copies made before
# More-In-Philippines kept the folder (2026-12-10) have none.
if [[ "$present" == "${#deletes[@]}" ]] && git apply --check "$STRIP/online-to-ph.patch" 2>/dev/null; then
  echo "check-strip: the More-In-Philippines strip applies"
  exit 0
fi
if [[ "$present" == 0 ]] && git apply --check -R --exclude='db/migrations/*' "$STRIP/online-to-ph.patch" 2>/dev/null; then
  echo "check-strip: already stripped (a More-In-Philippines tree)"
  exit 0
fi

{
  echo "check-strip: the More-In-Philippines strip no longer applies to this tree."
  for path in "${deletes[@]}"; do
    [[ -e "$path" ]] || echo "  strip/delete.txt names $path, which is not here"
  done
  git apply --check "$STRIP/online-to-ph.patch" 2>&1 | sed -n 's/^error: patch failed: \(.*\):[0-9]*$/  the patch no longer fits \1/p' | sort -u
  echo "Refresh webrtc/scripts/philippines/strip in this same change (see to-philippines.sh's header)."
} >&2
exit 1
