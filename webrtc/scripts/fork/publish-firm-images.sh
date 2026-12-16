#!/usr/bin/env bash
#
# Builds and publishes one custom release of MoreInLaw from a firm's fork of More-In-Philippines
# to the firm's own container registry, together with the setup image that install.sh and
# update.sh unpack on the server.
#
# Usage:
#   AR_HOST=<registry> webrtc/scripts/fork/publish-firm-images.sh <label>
#
#   <label>  vX.Y.Z-<firm> (leading v optional), e.g. v0.9.17-firmc.1.
#            vX.Y.Z must be an upstream release tag already merged into HEAD.
#
# Builds the four app services through docker-compose.deploy.yaml (keeping its web build args as
# the single source of truth) and builds setup:<tag> before pushing anything, so a failed build
# ships nothing. setup:latest moves last, after every other push succeeds, so a half-published
# release is never what a new server installs.
#
# Optional overrides (default true, matching our own released images rather than the compose
# file's empty local-dev defaults): PAYMENTS_ENABLED, VITE_WEB_LAWYER_SIGNUP.

set -euo pipefail

PROG="$(basename "$0" .sh)"
die() { echo "$PROG: $*" >&2; exit 1; }
say() { echo "==> $*"; }

[[ $# -eq 1 ]] || die "usage: AR_HOST=<registry> publish-firm-images.sh <label>"
label="$1"

AR_HOST="${AR_HOST:-}"
AR_HOST="${AR_HOST%/}"
[[ -n "$AR_HOST" ]] || die "AR_HOST is not set; point it at your container registry (for example asia-southeast1-docker.pkg.dev/<project>/<repo>)"

# Same character set update.sh accepts, requiring a non-empty -<firm> suffix so a firm release
# never collides with an upstream release tag.
if [[ ! "$label" =~ ^v?([0-9]+\.[0-9]+\.[0-9]+)-([0-9A-Za-z.-]+)$ ]]; then
  die "\"$label\" is not a firm release label; use vX.Y.Z-<firm> with letters, digits, dots or hyphens (for example v0.9.17-firmc.1)"
fi
base="v${BASH_REMATCH[1]}"
tag="v${label#v}"

for tool in git docker; do
  command -v "$tool" >/dev/null || die "$tool is not installed"
done

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || die "run this inside your git repository"
cd "$ROOT"

[[ -z "$(git status --porcelain)" ]] ||
  die "working tree has uncommitted or untracked changes; commit or clean them before publishing"

git rev-parse -q --verify "refs/tags/$base^{commit}" >/dev/null ||
  die "base release tag $base does not exist here; fetch upstream tags and merge $base first"
git merge-base --is-ancestor "refs/tags/$base^{commit}" HEAD ||
  die "base release $base is not merged into HEAD; merge $base before publishing $tag"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/publish-firm-images.XXXXXXXX")"
cleanup() { rm -rf -- "$WORK"; }
trap cleanup EXIT

export AR_HOST
export IMAGE_TAG="$tag"
export APP_VERSION="$tag"
export PAYMENTS_ENABLED="${PAYMENTS_ENABLED:-true}"
export VITE_WEB_LAWYER_SIGNUP="${VITE_WEB_LAWYER_SIGNUP:-true}"

# Explicit service list: paywall shares Dockerfile.backend and image .../backend, so omitting the
# list would build backend twice.
say "building backend, web, yjs and peerjs as $tag"
docker compose -f webrtc/docker-compose.deploy.yaml build backend web yjs peerjs

say "building setup:$tag for $AR_HOST"
mkdir -p "$WORK/setup"
bash webrtc/scripts/make-deploy-bundle.sh "$WORK/setup/setup.tgz" standard "$tag" "$AR_HOST"
docker build -f webrtc/Dockerfile.setup -t "$AR_HOST/setup:$tag" "$WORK/setup"

# GHCR occasionally denies a brand-new package's first cross-repo layer mount right after the
# source package is created; one short retry clears it without hiding real auth errors.
PUSH_RETRY_DELAY="${PUSH_RETRY_DELAY:-3}"
push_image() {
  local ref="$1"
  if ! docker push "$ref"; then
    sleep "$PUSH_RETRY_DELAY"
    docker push "$ref"
  fi
}

for img in backend web yjs peerjs; do
  say "pushing $img:$tag"
  push_image "$AR_HOST/$img:$tag"
done

say "pushing setup:$tag"
push_image "$AR_HOST/setup:$tag"

say "updating setup:latest to $tag"
docker tag "$AR_HOST/setup:$tag" "$AR_HOST/setup:latest"
push_image "$AR_HOST/setup:latest"

say "published $tag to $AR_HOST"
