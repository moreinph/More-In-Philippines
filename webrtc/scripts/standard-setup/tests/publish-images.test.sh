#!/usr/bin/env bash
#
# Offline tests for publish-images.sh. gcloud and docker are fakes on PATH that log every call to
# $T/calls, and a bare repository stands in for gitworkshop, with a stub make-deploy-bundle.sh in
# the released commit, so nothing reaches Google Cloud or a registry.
#
# Usage:
#   bash webrtc/scripts/standard-setup/tests/publish-images.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../publish-images.sh"
ROOT_TMP="${TMPDIR:-/tmp}"
AR="registry.example.invalid/project/private"
PUB="registry.example.invalid/project/public"
DEPLOY_SA="cd-deployer@project.iam.gserviceaccount.example"
PUBLISHER="public-images-publisher@project.iam.gserviceaccount.example"
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }
calls() { cat "$T/calls" 2>/dev/null; }
called() { calls | grep -q -- "$1"; }

make_fakes() {
  mkdir -p "$T/bin"
  cat >"$T/bin/gcloud" <<'EOF'
#!/usr/bin/env bash
echo "gcloud $*" >>"$T/calls"
echo "gcloud $1 $2 as=${CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT:-self}" >>"$T/as"
case "$1 $2 $3 $4" in
  "artifacts docker images describe")
    [[ -n "${FAKE_MISSING:-}" && "$5" == */"$FAKE_MISSING":* ]] && exit 1
    exit 0 ;;
esac
exit 0
EOF
  cat >"$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$T/calls"
echo "docker $1 as=${CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT:-self}" >>"$T/as"
[[ "$1" == push && -n "${FAKE_PUSH_FAIL:-}" && "$2" == *"$FAKE_PUSH_FAIL"* ]] && exit 1
exit 0
EOF
  chmod +x "$T/bin/"*
}

put() { mkdir -p "$(dirname "$1/$2")" && printf '%s\n' "$3" >"$1/$2"; }

# $1: tags to make on main's tip. A commit before the Standard setup carries v0.9.0.
make_gitworkshop() {
  git init -q "$T/work"
  put "$T/work" webrtc/src/app.ts "one"
  git -C "$T/work" add -A && git -C "$T/work" commit -q -m "chore: start"
  git -C "$T/work" tag -a v0.9.0 -m "old"
  put "$T/work" webrtc/Dockerfile.setup "FROM busybox"
  mkdir -p "$T/work/webrtc/scripts"
  cat >"$T/work/webrtc/scripts/make-deploy-bundle.sh" <<'EOF'
echo "bundle $*" >>"$T/calls"
printf 'bundle' >"$1"
EOF
  git -C "$T/work" add -A && git -C "$T/work" commit -q -m "feat: standard setup"
  local tag
  for tag in $1; do git -C "$T/work" tag -a "$tag" -m "$tag"; done
  git init -q --bare "$T/gw.git"
  git -C "$T/work" push -q "$T/gw.git" main --tags
}

setup_test() {
  export T
  export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  git config --global init.defaultBranch main
  git config --global user.name "Test" && git config --global user.email test@example.invalid
  make_fakes
  make_gitworkshop "v1.2.0 v1.3.0-rc.1"
  export PATH="$T/bin:$PATH" AR_HOST="$AR" PUBLIC_AR_HOST="$PUB" GCP_DEPLOY_SA="$DEPLOY_SA" \
    PUBLIC_IMAGES_PUBLISHER_SA="$PUBLISHER" \
    GCP_PROJECT=test-project TMPDIR="$T/tmp" DEPLOY_ENV_FILE="$T/deploy.env"
  mkdir -p "$T/tmp"
  unset FAKE_MISSING FAKE_PUSH_FAIL TEAM_REPO CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT DEPLOY_AS_SELF
}

publish() { "$SCRIPT" --repo "$T/gw.git" "$@" >"$T/out" 2>&1; }
nothing_pushed() { ! called '^docker push' || fail "pushed: $(calls | grep 'docker push')"; }

t_refuses_without_the_public_registry_before_any_call() {
  unset PUBLIC_AR_HOST
  if publish 1.2.0; then fail "published with no public registry"; return; fi
  grep -q PUBLIC_AR_HOST "$T/out" || { fail "$(cat "$T/out")"; return; }
  ! called '^gcloud\|^docker' || fail "called out before refusing: $(calls)"
}

t_refuses_without_the_publisher_account_before_any_call() {
  unset PUBLIC_IMAGES_PUBLISHER_SA
  if publish 1.2.0; then fail "published with no publisher account"; return; fi
  grep -q PUBLIC_IMAGES_PUBLISHER_SA "$T/out" || { fail "$(cat "$T/out")"; return; }
  ! called '^gcloud\|^docker' || fail "called out before refusing: $(calls)"
}

# The registry calls are the ones that need rights; the sign-in check before them is the maintainer's own.
registry_calls_act_as_the_publisher() {
  local registry
  registry=$(grep -E '^(gcloud artifacts|docker (pull|push|tag))' "$T/as")
  [[ -n "$registry" ]] || { fail "no registry calls logged"; return; }
  ! grep -v "as=$PUBLISHER\$" <<<"$registry" || { fail "calls not as the publisher"; return; }
  ! grep -q cd-deployer "$T/as" || fail "cd-deployer was used: $(grep cd-deployer "$T/as")"
}

t_every_registry_call_acts_as_the_publisher() {
  publish 1.2.0 || { fail "$(cat "$T/out")"; return; }
  registry_calls_act_as_the_publisher
}

t_deploy_as_self_still_borrows_the_publisher() {
  DEPLOY_AS_SELF=1 publish 1.2.0 || { fail "$(cat "$T/out")"; return; }
  registry_calls_act_as_the_publisher
}

t_refuses_a_version_that_is_not_semver() {
  if publish v1.2.0; then fail "accepted v1.2.0"; return; fi
  grep -q SemVer "$T/out" || fail "$(cat "$T/out")"
}

t_refuses_a_version_never_released() {
  if publish 1.4.0; then fail "published an unreleased version"; return; fi
  grep -q "release.sh" "$T/out" || { fail "$(cat "$T/out")"; return; }
  nothing_pushed
}

t_refuses_a_release_from_before_the_standard_setup() {
  if publish 0.9.0; then fail "published a release with no setup image"; return; fi
  grep -q "predates" "$T/out" || { fail "$(cat "$T/out")"; return; }
  nothing_pushed
}

t_refuses_when_a_released_image_is_missing_and_pushes_nothing() {
  if FAKE_MISSING=yjs publish 1.2.0; then fail "published with yjs missing"; return; fi
  grep -q "yjs" "$T/out" || { fail "$(cat "$T/out")"; return; }
  nothing_pushed
}

t_a_stable_release_publishes_five_images_and_moves_latest() {
  publish 1.2.0 || { fail "$(cat "$T/out")"; return; }
  local image
  for image in backend web yjs peerjs; do
    called "^docker pull $AR/$image:v1.2.0$" || { fail "no pull of $image"; return; }
    called "^docker tag $AR/$image:v1.2.0 $PUB/$image:v1.2.0$" || { fail "no tag of $image"; return; }
    called "^docker push $PUB/$image:v1.2.0$" || { fail "no push of $image"; return; }
  done
  called "^bundle .* standard 1.2.0 $PUB$" || { fail "bundle not made for 1.2.0 from $PUB: $(calls | grep bundle)"; return; }
  called "^docker push $PUB/setup:v1.2.0$" || { fail "no setup image"; return; }
  called "^docker push $PUB/setup:latest$" || fail "setup:latest was not moved"
}

t_a_pre_release_leaves_latest_alone() {
  publish 1.3.0-rc.1 || { fail "$(cat "$T/out")"; return; }
  called "^docker push $PUB/setup:v1.3.0-rc.1$" || { fail "no setup image"; return; }
  ! called "setup:latest" || fail "moved setup:latest for a pre-release"
}

t_latest_moves_only_after_every_other_push_worked() {
  if FAKE_PUSH_FAIL=setup:v1.2.0 publish 1.2.0; then fail "succeeded with a failed push"; return; fi
  ! called "setup:latest" || fail "moved setup:latest after a failed push"
}

run_test() {
  local name="$1"
  [[ -z "${FILTER:-}" || "$name" == *"$FILTER"* ]] || return 0
  T="$(mktemp -d "$ROOT_TMP/publish-images-test.XXXXXXXX")"
  ( setup_test && "$name" )
  if [[ $? -eq 0 ]]; then
    echo "ok   $name"
    PASS=$((PASS + 1))
  else
    echo "FAIL $name"
    FAIL=$((FAIL + 1))
  fi
  rm -rf -- "$T"
}

FILTER="${1:-}"
for name in $(declare -F | awk '{print $3}' | grep '^t_'); do run_test "$name"; done
echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
