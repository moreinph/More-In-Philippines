#!/usr/bin/env bash
#
# Builds More-In-Philippines, the copy of MoreInLaw that other organizations fork to run their
# own instance, from a commit on MoreInLaw's team repository, and with --push sends it to
# More-In-Philippines' main as one commit.
#
#   1. <rev> must be on the team repository's main. What is there is public already and passed
#      to-gitworkshop.sh's real-data guard on the way, so the guard is not run again here and
#      nothing unpublished can reach the copy.
#   2. strip/delete.txt and strip/online-to-ph.patch take out what only MoreInLaw's maintainer
#      instance uses: the organization registry and the Android download ledger.
#   3. schema.sql and prod-schema.sql are regenerated, db/migrations is kept (with maintainer-only
#      migrations stubbed by the strip patch so update.sh upgrades existing fork databases), and
#      check-ph.sh checks the result.
#   4. The commit's parents are More-In-Philippines' main and <rev>: its history carries
#      MoreInLaw's, and a fork merges each release without force. When <rev> carries a release tag
#      (v[0-9]*), --push also sends a lightweight tag pointing at the PH commit in the same push.
#      --restart makes <rev> the only parent and replaces main by force, for when MoreInLaw's
#      history was rewritten and the two no longer share any (2026-11-24, C23).
#
# When the patch no longer applies, Online changed a stripped file: refresh the patch (apply
# what still applies with --3way in a scratch copy, finish by hand, `git diff` it back) rather
# than forcing it. Nothing is sent from a copy that failed any step.
#
# Usage:
#   webrtc/scripts/philippines/to-philippines.sh [--push] [--restart] [--out DIR] [<rev>]
#
#   <rev>      the commit to copy, main by default; a release tag names itself in the subject
#   --out DIR  build in DIR (must not exist) and keep it, to test the copy before pushing
#   --push     send it to More-In-Philippines' main
#   --restart  replace main by force (with a lease: refused if main moved since it was read)
#
# Exit status: 0 sent, built, or nothing new; 4 a repository could not be read or the push was
# refused, worth trying again; 5 the strip or check-ph.sh failed, which needs a person; 1 any
# other refusal. auto-to-philippines.sh retries only 4.
#
# Settings: TEAM_REPO_URL and PH_URL name the two repositories. PH_NET_TIMEOUT (seconds, default
# 300) bounds each read of them. PH_STRIP_DIR, PH_REGEN_CMD and PH_CHECK_CMD replace the strip,
# the Docker regeneration and check-ph.sh, for the tests.
#
# Needs Docker (make-prod-schema.sh) and push access to More-In-Philippines as a maintainer.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEAM_REPO_URL="${TEAM_REPO_URL:-nostr://npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v/relay.ngit.dev/MoreInLaw-Online}"
PH_URL="${PH_URL:-nostr://npub1aq73egkudsuqap0vr3fpqmk776dwknxvtuttszhuhy7hxeffsxastym0jc/relay.ngit.dev/More-In-Philippines}"
STRIP="${PH_STRIP_DIR:-$HERE/strip}"
NET_TIMEOUT="${PH_NET_TIMEOUT:-300}"
# The same author identity to-gitworkshop.sh gives MoreInLaw's one commit.
TEAM_NPUB="npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v"
die() { echo "to-philippines: $*" >&2; exit 1; }
retry() { echo "to-philippines: $*" >&2; exit 4; }
broken() { echo "to-philippines: $*" >&2; exit 5; }

push=0 restart=0 out=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --push) push=1; shift ;;
    --restart) restart=1; shift ;;
    --out) out="${2:?--out needs a directory}"; shift 2 ;;
    -*) die "unknown option $1" ;;
    *) break ;;
  esac
done
[[ $# -le 1 ]] || die "usage: to-philippines.sh [--push] [--restart] [--out DIR] [<rev>]"
rev="${1:-main}"
source_commit="$(git rev-parse --verify -q "$rev^{commit}")" || die "cannot read $rev"
# Prefer an explicit v* release tag name; otherwise match only v[0-9]* so test-v* tags are ignored.
if [[ "$rev" == v[0-9]* ]] && git rev-parse -q --verify "refs/tags/$rev^{commit}" >/dev/null; then
  tag="$rev"
else
  tag="$(git describe --tags --exact-match --match 'v[0-9]*' "$source_commit" 2>/dev/null || true)"
fi
label="${tag:+$tag, }${source_commit:0:8}"

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
if [[ -n "$out" ]]; then
  [[ ! -e "$out" ]] || die "$out already exists"
  mkdir -p "$out"; ph="$(cd "$out" && pwd)"
else
  ph="$work/ph"
fi

# A relay that accepts the connection and never answers held every run on 2026-12-04 until
# systemd killed it, which recorded nothing; a timeout turns that into a retry. The push is not
# bounded: cut off midway it may have landed, and retrying that needs its own design.
net() { timeout --kill-after=10 "$NET_TIMEOUT" "$@"; }

echo "Reading More-In-Philippines' main"
net git clone -q "$PH_URL" "$ph" 2>/dev/null || { [[ -n "$out" ]] && rm -rf "$ph"; retry "could not clone $PH_URL within ${NET_TIMEOUT}s"; }
ph_main="$(git -C "$ph" rev-parse -q --verify HEAD || true)"
ph_has_tag=0
if [[ -n "$tag" ]] && git -C "$ph" rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  ph_has_tag=1
fi

echo "Reading MoreInLaw's main"
# --no-tags: never auto-follow team tags pointing at unstripped team commits into $ph.
net git -C "$ph" fetch -q --no-tags "$TEAM_REPO_URL" main || retry "could not read main of $TEAM_REPO_URL within ${NET_TIMEOUT}s"
team_main="$(git -C "$ph" rev-parse FETCH_HEAD)"
if ! git -C "$ph" cat-file -e "$source_commit^{commit}" 2>/dev/null \
   || ! git -C "$ph" merge-base --is-ancestor "$source_commit" "$team_main"; then
  die "$rev ($label) is not on MoreInLaw's main at $TEAM_REPO_URL; only what is published there goes to More-In-Philippines"
fi

if [[ "$restart" == 0 ]]; then
  [[ -n "$ph_main" ]] || die "More-In-Philippines has no main yet: run once with --restart"
  if git -C "$ph" merge-base --is-ancestor "$source_commit" "$ph_main"; then
    if [[ -n "$tag" && "$ph_has_tag" == 0 ]]; then
      ph_for_commit="$(git -C "$ph" rev-list --first-parent --parents "$ph_main" \
        | awk -v s="$source_commit" '{for (i=2; i<=NF; i++) if ($i == s) { print $1; exit }}')"
      if [[ -n "$ph_for_commit" ]]; then
        if [[ "$push" == 0 ]]; then
          echo "More-In-Philippines' main already holds $label at ${ph_for_commit:0:8}, without tag $tag. Run with --push to send the tag."
          exit 0
        fi
        git -C "$ph" tag "$tag" "$ph_for_commit"
        git -C "$ph" push -q origin "refs/tags/$tag" \
          || retry "More-In-Philippines refused the tag push and nothing changed there. Run again."
        echo "Sent tag $tag (${ph_for_commit:0:8}) to $PH_URL."
        exit 0
      fi
    fi
    echo "More-In-Philippines' main already holds $label; nothing to send."
    exit 0
  fi
  git -C "$ph" merge-base "$ph_main" "$source_commit" >/dev/null \
    || die "More-In-Philippines' main shares no history with MoreInLaw: run once with --restart"
fi

# Every file comes from <rev>, so one MoreInLaw deleted goes here too.
git -C "$ph" read-tree -u --reset "$source_commit"

while IFS= read -r path || [[ -n "$path" ]]; do
  [[ -z "$path" || "$path" == \#* ]] && continue
  [[ -e "$ph/$path" ]] || broken "strip/delete.txt names $path, which $label does not have: refresh the strip"
  # -f: after the read-tree every file is staged against PH's main, and plain rm refuses that.
  git -C "$ph" rm -q -f -- "$path"
done <"$STRIP/delete.txt"
git -C "$ph" apply --index --3way "$STRIP/online-to-ph.patch" \
  || broken "the strip patch no longer applies to $label: refresh strip/online-to-ph.patch"
if git -C "$ph" diff --cached --name-only --diff-filter=U | grep -q .; then
  broken "the strip patch left conflicts on $label: refresh strip/online-to-ph.patch"
fi

echo "Regenerating schema.sql and prod-schema.sql (Docker, about a minute)"
if [[ -n "${PH_REGEN_CMD:-}" ]]; then
  (cd "$ph" && $PH_REGEN_CMD) || broken "PH_REGEN_CMD failed"
else
  (cd "$ph/webrtc" && python3 scripts/make-schema.py >/dev/null) || broken "make-schema.py failed"
  (cd "$ph/webrtc" && bash scripts/make-prod-schema.sh >"$work/prod-schema.log" 2>&1) \
    || { tail -20 "$work/prod-schema.log" >&2; broken "make-prod-schema.sh failed"; }
fi

"${PH_CHECK_CMD:-$HERE/check-ph.sh}" "$ph" || broken "the copy failed check-ph.sh (above), so nothing was committed"

git -C "$ph" add -A -f
tree="$(git -C "$ph" write-tree)"
if [[ "$restart" == 1 ]]; then
  parents=(-p "$source_commit")
  subject="chore: start More-In-Philippines from MoreInLaw $label"
else
  parents=(-p "$ph_main" -p "$source_commit")
  subject="chore: release from MoreInLaw $label"
fi
when="$(date -u +%s) +0000"
commit="$(GIT_AUTHOR_NAME="$TEAM_NPUB" GIT_AUTHOR_EMAIL="$TEAM_NPUB" GIT_AUTHOR_DATE="$when" \
  GIT_COMMITTER_NAME="$TEAM_NPUB" GIT_COMMITTER_EMAIL="$TEAM_NPUB" GIT_COMMITTER_DATE="$when" \
  git -C "$ph" commit-tree --no-gpg-sign "$tree" "${parents[@]}" -m "$subject" \
  -m "Generated by webrtc/scripts/philippines/to-philippines.sh from MoreInLaw $source_commit.")"
git -C "$ph" reset -q "$commit"
echo "$rev ($label) -> ${commit:0:8} \"$subject\" in $ph"

if [[ "$push" == 0 ]]; then
  echo "Nothing sent. Test the copy, then run again with --push."
  [[ -n "$out" ]] || echo "(built in a temporary folder; use --out DIR to keep it)"
  exit 0
fi
push_refs=("$commit:refs/heads/main")
if [[ -n "$tag" && "$ph_has_tag" == 0 ]]; then
  # Lightweight tag: no tagger identity to trip the push guard.
  git -C "$ph" tag "$tag" "$commit"
  push_refs+=("refs/tags/$tag")
fi
if [[ "$restart" == 1 ]]; then
  # The lease is the main read above, so a push someone made since is never thrown away.
  echo "Replacing More-In-Philippines' main by force."
  git -C "$ph" push -q --force-with-lease="refs/heads/main:$ph_main" origin "${push_refs[@]}" \
    || retry "More-In-Philippines refused the push and nothing changed there. If main moved, run again."
else
  git -C "$ph" push -q origin "${push_refs[@]}" \
    || retry "More-In-Philippines refused the push and nothing changed there. If main moved, run again."
fi
echo "Sent to $PH_URL main${tag:+ (and tag $tag)}."
