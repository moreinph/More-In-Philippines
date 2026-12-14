#!/usr/bin/env bash
#
# Publishes one release for firms running the Standard setup: copies the release's four images
# from our private registry to the public one and builds the setup image, which carries the files
# a firm's server needs beside them (make-deploy-bundle.sh's standard mode). Run by a maintainer
# after release.sh, from their own machine. Firms only ever download from PUBLIC_AR_HOST.
#
# Usage:
#   webrtc/scripts/standard-setup/publish-images.sh [--repo <nostr-url|folder>] <version>
#
#   <version>  a version release.sh already released: 1.2.0 publishes v1.2.0
#
# Kept apart from release.sh so that script's order (labels first, tag last) stays as it is, and
# so a failed run here can simply be run again: every push writes the same image under the same
# name. setup:latest, which a firm's first install downloads, moves last and only for a stable
# version, so a half-published or pre-release version is never what a new firm installs.
#
# The setup image also carries the tag's release notes (release.sh writes them into the tag), cut to
# 4000 bytes, for the Host Dashboard's Updates tab.
#
# Settings: those of deploy-lib.sh, plus PUBLIC_AR_HOST and PUBLIC_IMAGES_PUBLISHER_SA, the account
# it acts as: artifactregistry.reader on AR_HOST's repository, artifactregistry.writer on the public
# one, and Token Creator on it for each maintainer who publishes. It holds nothing else.

set -euo pipefail

# shellcheck source=../deploy/deploy-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/../deploy/deploy-lib.sh"
PUBLIC_AR_HOST="${PUBLIC_AR_HOST:-}"
PUBLIC_IMAGES_PUBLISHER_SA="${PUBLIC_IMAGES_PUBLISHER_SA:-}"
IMAGES=(backend web yjs peerjs)

repo="$TEAM_REPO" args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) [[ $# -ge 2 ]] || die "--repo needs a value"; repo="$2"; shift 2 ;;
    -*) die "unknown option $1" ;;
    *) args+=("$1"); shift ;;
  esac
done
[[ ${#args[@]} -eq 1 ]] || die "usage: publish-images.sh [--repo <nostr-url|folder>] <version>"
version="${args[0]}"
[[ "$version" =~ $SEMVER ]] || die "\"$version\" is not a SemVer version (no leading v), such as 1.2.0 or 1.3.0-rc.1"
tag="v$version"
require_repo "$repo"
require_settings AR_HOST PUBLIC_AR_HOST PUBLIC_IMAGES_PUBLISHER_SA GCP_PROJECT
require_tools git gcloud docker
require_sign_in

WORK="$(mktemp -d "${TMPDIR:-/tmp}/publish-images.XXXXXXXX")"
LOCAL=()
cleanup() {
  [[ ${#LOCAL[@]} -eq 0 ]] || docker rmi "${LOCAL[@]}" >/dev/null 2>&1 || true
  rm -rf -- "$WORK"
}
trap cleanup EXIT

clone_gitworkshop "$repo" "$WORK/src"
cd "$WORK/src"
git rev-parse -q --verify "refs/tags/$tag^{commit}" >/dev/null ||
  die "$tag is not on gitworkshop; release it with release.sh first. Nothing was published"
git checkout -q --detach "$tag"
# release-notes.sh folds minor changes into an HTML <details> block for gitworkshop; the Updates tab
# shows notes as plain text, so that block becomes a heading and loses its tags.
notes=$(git tag -l --format='%(contents:body)' "$tag" |
  sed -e 's#^<details><summary>\(.*\)</summary>$#\#\#\# \1#' -e '/^<\/details>$/d')
if [[ -z "$notes" ]]; then
  echo "warning: $tag has no release notes; the Updates tab will show none" >&2
elif (( $(printf '%s' "$notes" | wc -c) > 4000 )); then
  notes=$(printf '%s\n' "$notes" | LC_ALL=C awk -v max=3988 '{ if (used + length($0) + 1 > max) { print "…and more"; exit } used += length($0) + 1; print }')
fi
[[ -f webrtc/Dockerfile.setup ]] ||
  die "$tag predates the Standard setup (no webrtc/Dockerfile.setup); nothing was published"

# Not cd-deployer, which can also deploy production, so publishing needs no production rights. No
# DEPLOY_AS_SELF bypass either: a personal account publishing would leave no trace that it was one.
export CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT="$PUBLIC_IMAGES_PUBLISHER_SA"
gcloud auth configure-docker "${AR_HOST%%/*}" --quiet
[[ "${PUBLIC_AR_HOST%%/*}" == "${AR_HOST%%/*}" ]] || gcloud auth configure-docker "${PUBLIC_AR_HOST%%/*}" --quiet

# All four checked before the first push, so a missing one publishes nothing.
for image in "${IMAGES[@]}"; do
  gcloud artifacts docker images describe "$AR_HOST/$image:$tag" --project="$GCP_PROJECT" --quiet >/dev/null 2>&1 ||
    die "$AR_HOST/$image:$tag is not in the registry; release.sh labels all four, so run it for $version. Nothing was published"
done

for image in "${IMAGES[@]}"; do
  say "publishing $image:$tag"
  LOCAL+=("$AR_HOST/$image:$tag" "$PUBLIC_AR_HOST/$image:$tag")
  docker pull "$AR_HOST/$image:$tag"
  docker tag "$AR_HOST/$image:$tag" "$PUBLIC_AR_HOST/$image:$tag"
  docker push "$PUBLIC_AR_HOST/$image:$tag"
done

say "building setup:$tag"
mkdir -p "$WORK/setup"
bash webrtc/scripts/make-deploy-bundle.sh "$WORK/setup/setup.tgz" standard "$version" "$PUBLIC_AR_HOST"
LOCAL+=("$PUBLIC_AR_HOST/setup:$tag")
docker build -f webrtc/Dockerfile.setup --build-arg "RELEASE_NOTES=$notes" -t "$PUBLIC_AR_HOST/setup:$tag" "$WORK/setup"
docker push "$PUBLIC_AR_HOST/setup:$tag"

if [[ "$version" == *-* ]]; then
  say "$tag is a pre-release; setup:latest stays where it was"
else
  LOCAL+=("$PUBLIC_AR_HOST/setup:latest")
  docker tag "$PUBLIC_AR_HOST/setup:$tag" "$PUBLIC_AR_HOST/setup:latest"
  docker push "$PUBLIC_AR_HOST/setup:latest"
fi
say "published $tag to $PUBLIC_AR_HOST"
