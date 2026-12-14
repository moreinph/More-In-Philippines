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
if [[ "$1" == build ]]; then
  for a in "$@"; do [[ "$a" == RELEASE_NOTES=* ]] && printf '%s' "${a#RELEASE_NOTES=}" >"$T/notes"; done
fi
[[ "$1" == push && -n "${FAKE_PUSH_FAIL:-}" && "$2" == *"$FAKE_PUSH_FAIL"* ]] && exit 1
exit 0
EOF
  chmod +x "$T/bin/"*
}

put() { mkdir -p "$(dirname "$1/$2")" && printf '%s\n' "$3" >"$1/$2"; }

# The notes a release tag carries after its title, as release.sh writes them.
tag_notes() {
  case "$1" in
    v1.2.0) printf 'Fixes the login page.\nAdds the Updates tab.\n\n<details><summary>Other changes (2): tests, docs, CI, refactors</summary>\n\n- Tidies a test.\n\n</details>\n' ;;
    v1.5.0) local i; for i in $(seq 1 60); do printf 'Note line %02d %s\n' "$i" "$(printf 'x%.0s' {1..80})"; done ;;
  esac
}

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
  for tag in $1; do
    { echo "MoreInLaw $tag"; echo; tag_notes "$tag"; } >"$T/tagmsg"
    git -C "$T/work" tag -a "$tag" -F "$T/tagmsg"
  done
  git init -q --bare "$T/gw.git"
  git -C "$T/work" push -q "$T/gw.git" main --tags
}

setup_test() {
  export T
  export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  git config --global init.defaultBranch main
  git config --global user.name "Test" && git config --global user.email test@example.invalid
  make_fakes
  make_gitworkshop "v1.2.0 v1.3.0-rc.1 v1.5.0"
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

t_tag_notes_reach_the_setup_build() {
  publish 1.2.0 || { fail "$(cat "$T/out")"; return; }
  grep -q "Adds the Updates tab." "$T/notes" || fail "notes were: $(cat "$T/notes" 2>/dev/null)"
}

t_notes_lose_their_html_details_block() {
  publish 1.2.0 || { fail "$(cat "$T/out")"; return; }
  grep -qx "### Other changes (2): tests, docs, CI, refactors" "$T/notes" || { fail "no heading: $(cat "$T/notes")"; return; }
  if grep -q "<" "$T/notes"; then fail "HTML left: $(cat "$T/notes")"; fi
}

t_long_notes_are_cut_on_a_line_and_say_so() {
  publish 1.5.0 || { fail "$(cat "$T/out")"; return; }
  [[ "$(tail -n 1 "$T/notes")" == "…and more" ]] || { fail "last line: $(tail -n 1 "$T/notes")"; return; }
  (( $(wc -c <"$T/notes") <= 4000 )) || { fail "$(wc -c <"$T/notes") bytes"; return; }
  if grep -qvxE '(Note line [0-9]{2} x{80}|…and more)' "$T/notes"; then fail "cut inside a line"; fi
}

t_a_tag_without_notes_publishes_and_warns() {
  publish 1.3.0-rc.1 || { fail "$(cat "$T/out")"; return; }
  grep -q "no release notes" "$T/out" || { fail "no warning: $(cat "$T/out")"; return; }
  called "^docker push $PUB/setup:v1.3.0-rc.1$" || fail "no setup image"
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
