#!/usr/bin/env bash
#
# Sets up a firm's fork of MoreInLaw in one run so its first release can be published.
# Stops with one fix when a step fails.
#
#   webrtc/scripts/fork/setup-fork.sh <registry>
#
# Runs on Linux, macOS, and Windows (use WSL2 [recommended] or Git Bash; Windows PowerShell and
# Command Prompt cannot run .sh scripts directly).

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../standard-setup/lib.sh"

UPSTREAM_NOSTR="${UPSTREAM_NOSTR:-nostr://npub1aq73egkudsuqap0vr3fpqmk776dwknxvtuttszhuhy7hxeffsxastym0jc/relay.ngit.dev/More-In-Philippines}"
UPSTREAM_GITHUB="${UPSTREAM_GITHUB:-https://github.com/moreinph/More-In-Philippines.git}"
RELEASE_RE='^v[0-9]+\.[0-9]+\.[0-9]+$'
STEP_TOTAL=6
STOP_STATUS="Steps already done are kept; the next run skips them."

label() { printf '  %s%-10s%s %s\n' "$C_BOLD" "$1:" "$C_RESET" "$2"; }

normalize_url() {
  local u="${1%/}"
  echo "${u%.git}"
}

is_upstream_url() {
  local u
  u=$(normalize_url "$1")
  case "$u" in
    "$(normalize_url "$UPSTREAM_GITHUB")"|"$(normalize_url "$UPSTREAM_NOSTR")"|\
    "git@github.com:moreinph/More-In-Philippines"|\
    "https://relay.ngit.dev/npub1aq73egkudsuqap0vr3fpqmk776dwknxvtuttszhuhy7hxeffsxastym0jc/More-In-Philippines")
      return 0 ;;
    *) return 1 ;;
  esac
}

is_our_repo_url() {
  local u
  u=$(normalize_url "$1")
  is_upstream_url "$u" && return 0
  case "$u" in
    *MoreInLaw-Online|*moreinlaw-online) return 0 ;;
    *) return 1 ;;
  esac
}

login_cmd() {
  case "$1" in
    *-docker.pkg.dev) echo "gcloud auth login && gcloud auth configure-docker $1" ;;
    *) echo "docker login $1" ;;
  esac
}

docker_config_file() {
  echo "${DOCKER_CONFIG:-$HOME/.docker}/config.json"
}

docker_has_host() {
  local host="$1" cfg
  cfg=$(docker_config_file)
  [[ -r $cfg ]] || return 1
  # Docker Hub stores auth under index.docker.io even when logged in as docker.io.
  case "$host" in
    docker.io|registry-1.docker.io|index.docker.io)
      grep -qF '"https://index.docker.io/v1/"' "$cfg" || grep -qF "\"$host\"" "$cfg"
      ;;
    *)
      grep -qF "\"$host\"" "$cfg" || grep -qF "\"https://$host" "$cfg"
      ;;
  esac
}

repo_step() {
  step 1 Repository
  command -v git >/dev/null ||
    stop "git is not installed" "install Git: https://git-scm.com/downloads" "git --version" "$RUN_AGAIN"
  local root
  root=$(git rev-parse --show-toplevel 2>/dev/null) ||
    stop "not inside a git repository" "cd into your clone of the fork" "" "$RUN_AGAIN"
  cd "$root"
  [[ -f webrtc/scripts/fork/publish-firm-images.sh ]] ||
    stop "this is not a fork of More-In-Philippines" "clone your fork and run it there" "" "$RUN_AGAIN"
  BRANCH=$(git branch --show-current 2>/dev/null) ||
    stop "could not read the current branch" "check git status" "git branch --show-current" "$RUN_AGAIN"
  [[ -n $BRANCH ]] || stop "not on a branch (detached HEAD)" "git switch main" "git branch --show-current" "$RUN_AGAIN"
  ok "fork of More-In-Philippines, branch $BRANCH"
}

upstream_step() {
  step 2 Upstream
  local origin want cur
  origin=$(git remote get-url origin 2>/dev/null) ||
    stop "no origin remote is configured" "clone your fork of More-In-Philippines" "git remote -v" "$RUN_AGAIN"
  if is_our_repo_url "$origin"; then
    stop "origin points to MoreInLaw's own repository, not your fork" \
      "fork More-In-Philippines first, then clone your fork" "git remote get-url origin" "$RUN_AGAIN"
  fi
  # Only a nostr:// fork uses the nostr upstream; GitHub, GitLab and self-hosted forks use plain https.
  case "$origin" in
    nostr://*) want=$UPSTREAM_NOSTR ;;
    *) want=$UPSTREAM_GITHUB ;;
  esac
  if cur=$(git remote get-url upstream 2>/dev/null); then
    is_upstream_url "$cur" ||
      stop "upstream points somewhere else: $cur" "git remote set-url upstream $want" "git remote get-url upstream" "$RUN_AGAIN"
    if [[ $cur == nostr://* ]]; then
      command -v git-remote-nostr >/dev/null ||
        stop "git can't read nostr:// addresses" "install ngit (https://gitworkshop.dev/ngit)" "command -v git-remote-nostr" "$RUN_AGAIN"
    fi
    ok "upstream already set"
  else
    if [[ $want == nostr://* ]]; then
      command -v git-remote-nostr >/dev/null ||
        stop "git can't read nostr:// addresses" "install ngit (https://gitworkshop.dev/ngit)" "command -v git-remote-nostr" "$RUN_AGAIN"
    fi
    git remote add upstream "$want" ||
      stop "could not add the upstream remote" "check write permissions on .git/config" "git remote -v" "$RUN_AGAIN"
    ok "upstream added"
    detail "$want"
  fi
}

releases_step() {
  step 3 Releases
  git fetch --quiet upstream --tags ||
    stop "could not fetch from upstream" "check your network and upstream URL" "git remote get-url upstream" "$RUN_AGAIN"
  local newest
  newest=$(git tag -l 'v*' --sort=-v:refname | grep -m1 -E "$RELEASE_RE" || true)
  [[ -n $newest ]] || stop "no release tags came back from upstream" \
    "wait for the next MoreInLaw release, which brings them" "git ls-remote --tags upstream" "$RUN_AGAIN"
  BASE=$(git tag --merged HEAD -l 'v*' --sort=-v:refname | grep -m1 -E "$RELEASE_RE" || true)
  [[ -n $BASE ]] || stop "no MoreInLaw release is merged into $BRANCH" "git merge $newest" "" "$RUN_AGAIN"
  ok "release $BASE merged into $BRANCH"
  if [[ $BASE != "$newest" ]]; then
    note_warn "newer release $newest is available: git merge $newest"
  fi
}

migrations_step() {
  step 4 "Firm migrations"
  local template="webrtc/scripts/fork/migrations-local-README.md"
  if [[ -f db/migrations-local/README.md ]]; then
    ok "db/migrations-local/ already there"
    return 0
  fi
  [[ -r $template ]] ||
    stop "missing template $template" "pull the latest release from upstream" "ls $template" "$RUN_AGAIN"
  local had_dir=0
  [[ -d db/migrations-local ]] && had_dir=1
  if ! { mkdir -p db/migrations-local && cp "$template" db/migrations-local/README.md; }; then
    [[ $had_dir == 1 ]] || rmdir db/migrations-local 2>/dev/null || true
    stop "could not create db/migrations-local/" "check you can write to $PWD" "" "$RUN_AGAIN"
  fi
  ok "created db/migrations-local/ with README.md"
}

offer_docker_install() {
  # Docker is the only way to build the five images, so without it nothing can be published.
  if [[ -n ${WSL_DISTRO_NAME:-} || $(uname -r) == *[Mm]icrosoft* ]]; then
    stop "Docker is not installed in WSL" \
      "install Docker Desktop and enable WSL integration: https://docs.docker.com/desktop/features/wsl/" \
      "docker version" "$RUN_AGAIN"
  fi
  [[ $(uname -s) == Linux ]] || stop "Docker is not installed" \
    "install Docker Desktop: https://docs.docker.com/desktop/" "docker version" "$RUN_AGAIN"
  [[ -t 0 ]] || stop "Docker is not installed" "curl -fsSL https://get.docker.com | sudo sh" "docker version" "$RUN_AGAIN"
  command -v curl >/dev/null ||
    stop "Docker is not installed (and curl is missing)" "install curl or Docker by hand (https://docs.docker.com/engine/install/)" "docker version" "$RUN_AGAIN"
  local is_root=0
  [[ $(id -u) == 0 ]] && is_root=1
  if [[ $is_root == 0 ]]; then
    command -v sudo >/dev/null ||
      stop "Docker is not installed (and sudo is missing)" "install Docker as root (https://docs.docker.com/engine/install/)" "docker version" "$RUN_AGAIN"
  fi
  detail "Docker is not installed. It builds your images; there is no other way."
  detail "Recommended: install it now with Docker's official script (get.docker.com)."
  local answer
  IFS= read -r -p "$(printf '%*s' "$RESULT_COL" '')Install Docker now? [Y/n] " answer || {
    echo
    stop "Docker is not installed" "curl -fsSL https://get.docker.com | sudo sh" "docker version" "$RUN_AGAIN"
  }
  [[ ${answer:-y} == [Yy]* ]] ||
    stop "Docker is not installed" "curl -fsSL https://get.docker.com | sudo sh" "docker version" "$RUN_AGAIN"
  # The same installer the Standard setup guide uses on servers.
  if [[ $is_root == 1 ]]; then
    curl -fsSL https://get.docker.com | sh ||
      stop "the Docker install failed" "fix the error above, or install Docker by hand (https://docs.docker.com/engine/install/)" "docker version" "$RUN_AGAIN"
    return 0
  fi
  curl -fsSL https://get.docker.com | sudo sh ||
    stop "the Docker install failed" "fix the error above, or install Docker by hand (https://docs.docker.com/engine/install/)" "docker version" "$RUN_AGAIN"
  local me ver
  me=$(id -un)
  sudo usermod -aG docker "$me" ||
    stop "could not add $me to the docker group" "sudo usermod -aG docker $me, then log out and back in" "id -nG $me" "$RUN_AGAIN"
  ver=$(sudo docker version -f '{{.Server.Version}}' 2>/dev/null || true)
  ok "installed Docker${ver:+ $ver}"
  # A new group only applies at the next login, so this run cannot use Docker without sudo.
  note_warn "log out and back in once, so your user can use Docker without sudo"
  plain ""
  label Then "$RUN_AGAIN"
  exit 0
}

docker_step() {
  step 5 Docker
  command -v docker >/dev/null || offer_docker_install
  local out ver compose_ver me
  me=$(id -un)
  if ! out=$(docker version 2>&1); then
    if grep -qi 'permission denied' <<<"$out"; then
      stop "your user can't use Docker yet" "sudo usermod -aG docker $me, then log out and back in" "docker version" "$RUN_AGAIN"
    fi
    stop "Docker is not running" "start Docker (Linux: sudo systemctl start docker; macOS/Windows: start Docker Desktop)" "docker version" "$RUN_AGAIN"
  fi
  docker compose version >/dev/null 2>&1 ||
    stop "Docker Compose v2 is missing" "install the docker compose plugin (docker-compose-plugin)" "docker compose version" "$RUN_AGAIN"
  ver=$(docker version -f '{{.Server.Version}}' 2>/dev/null) ||
    stop "could not read Docker version" "check Docker is running" "docker version" "$RUN_AGAIN"
  compose_ver=$(docker compose version --short 2>/dev/null) ||
    stop "could not read Docker Compose version" "check Docker Compose v2 is installed" "docker compose version" "$RUN_AGAIN"
  ok "Docker $ver running, Compose $compose_ver"
}

registry_step() {
  step 6 Registry
  local host=${AR_HOST%%/*}
  if [[ $host == *-docker.pkg.dev ]]; then
    command -v gcloud >/dev/null ||
      stop "gcloud CLI is not installed" "install Google Cloud CLI: https://cloud.google.com/sdk/docs/install" "command -v gcloud" "$RUN_AGAIN"
    gcloud auth print-access-token >/dev/null 2>&1 ||
      stop "gcloud is not signed in (or session expired)" "gcloud auth login" "gcloud auth print-access-token >/dev/null" "$RUN_AGAIN"
    if ! docker_has_host "$host"; then
      detail "configuring Docker for $host:"
      gcloud auth configure-docker "$host" --quiet ||
        stop "could not configure Docker for $host" "gcloud auth configure-docker $host" "" "$RUN_AGAIN"
    fi
    ok "signed in to $host"
    return 0
  fi
  if ! docker_has_host "$host"; then
    # A password prompt needs a person at a keyboard; piped or in CI, say what to run instead.
    [[ -t 0 ]] || stop "not signed in to $host" "$(login_cmd "$host")" "" "$RUN_AGAIN"
    detail "not signed in yet; signing in now:"
    local login_runner=(docker)
    # Windows Git Bash (mintty) needs winpty so docker.exe sees an interactive console.
    if [[ $(uname -s) == MINGW* || $(uname -s) == MSYS* ]] && command -v winpty >/dev/null; then
      login_runner=(winpty docker)
    fi
    "${login_runner[@]}" login "$host" ||
      stop "sign-in to $host failed" "check your username, password or token, then run it again" "" "$RUN_AGAIN"
  fi
  ok "signed in to $host"
}

print_done() {
  step_break
  printf '\n%s%sDone.%s Next, in this order:\n\n' "$C_BOLD" "$C_GREEN" "$C_RESET"
  # publish-firm-images.sh refuses an uncommitted tree, so saving the new folder comes first.
  if [[ -n "$(git status --porcelain -- db/migrations-local)" ]]; then
    label Save "the new folder and base tag, so any build machine has them:"
    echo "             git add db/migrations-local"
    echo "             git commit -m \"chore: firm migrations folder\""
    echo "             git push origin $BRANCH refs/tags/$BASE"
  fi
  local other_dirty
  other_dirty=$(git status --porcelain -- ':!db/migrations-local')
  if [[ -n $other_dirty ]]; then
    label Note "you have other uncommitted changes; commit or clean them before publishing."
  fi
  label Publish "your first release to your registry (takes a few minutes):"
  local plat=""
  # ARM build machines (e.g. Apple Silicon Macs) build arm64 images unless told otherwise.
  if [[ $(uname -m) == arm64 || $(uname -m) == aarch64 ]]; then
    plat="DOCKER_DEFAULT_PLATFORM=linux/amd64 "
  fi
  echo "             ${plat}AR_HOST=$AR_HOST \\"
  echo "               webrtc/scripts/fork/publish-firm-images.sh $BASE-<firm>.1"
  echo "             <firm> is a short name for your organization, for example firmc."
  label Install "on your server, from your registry (see the guide)."
}

[[ $# -eq 1 ]] || die "usage: setup-fork.sh <registry>"
AR_HOST="${1%/}"
[[ -n $AR_HOST && $AR_HOST != -* && $AR_HOST != *://* && $AR_HOST =~ ^[A-Za-z0-9._:/-]+$ ]] ||
  die "invalid registry \"$1\"; pass host/path without https:// (for example registry.firmc.example/moreinlaw)"
HOST_PART="${AR_HOST%%/*}"
if [[ $HOST_PART == *-docker.pkg.dev && $AR_HOST != */*/* ]]; then
  die "Artifact Registry path needs host/project/repo (for example asia-southeast1-docker.pkg.dev/my-project/moreinlaw)"
elif [[ ( $HOST_PART == ghcr.io || $HOST_PART == docker.io ) && $AR_HOST != */* ]]; then
  die "registry path for $HOST_PART needs a namespace (for example $HOST_PART/my-org)"
fi
RUN_AGAIN="webrtc/scripts/fork/setup-fork.sh $AR_HOST"

ui_init
printf '%sMoreInLaw fork setup%s %s%s%s\n\n' "$C_BOLD" "$C_RESET" "$C_DIM" "$PWD" "$C_RESET"
repo_step
upstream_step
releases_step
migrations_step
docker_step
registry_step
print_done
