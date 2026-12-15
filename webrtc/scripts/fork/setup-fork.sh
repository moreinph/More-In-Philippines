#!/usr/bin/env bash
#
# Sets up a firm's fork of MoreInLaw in one run, saves db/migrations-local/, and publishes the
# first release so the server can install from the firm's image storage. Stops with one fix when
# a step fails.
#
#   webrtc/scripts/fork/setup-fork.sh [registry]
#
# Runs on Linux, macOS, and Windows (use WSL2 [recommended] or Git Bash; Windows PowerShell and
# Command Prompt cannot run .sh scripts directly).

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../standard-setup/lib.sh"

UPSTREAM_NOSTR="${UPSTREAM_NOSTR:-nostr://npub1aq73egkudsuqap0vr3fpqmk776dwknxvtuttszhuhy7hxeffsxastym0jc/relay.ngit.dev/More-In-Philippines}"
UPSTREAM_GITHUB="${UPSTREAM_GITHUB:-https://github.com/moreinph/More-In-Philippines.git}"
RELEASE_RE='^v[0-9]+\.[0-9]+\.[0-9]+$'
STEP_TOTAL=8
STOP_STATUS="Steps already done are kept; the next run skips them."
PUB_LOG=""
cleanup_tmp() { [[ -z "$PUB_LOG" || "${KEEP_PUB_LOG:-0}" == 1 ]] || rm -f -- "$PUB_LOG"; }
trap cleanup_tmp EXIT

label() { printf '  %s%-10s%s %s\n' "$C_BOLD" "$1:" "$C_RESET" "$2"; }

has_tty() { [[ -t 0 || -n "${SETUP_FORK_ASSUME_TTY:-}" ]]; }

term_cols() {
  local c=""
  [[ -t 1 ]] && c=$(tput cols 2>/dev/null || true)
  [[ $c =~ ^[0-9]+$ && $c -ge 40 ]] || c="${COLUMNS:-80}"
  [[ $c =~ ^[0-9]+$ && $c -ge 40 ]] || c=80
  echo "$c"
}

# Prints one single-line spinner update truncated to terminal width so \r never wraps and spams.
spin_print() {
  local pad="$1" frame="$2" text="$3" mins="$4" secs="$5" cols="$6"
  local suffix max
  suffix=$(printf ' (%dm %02ds)' "$mins" "$secs")
  # Reserve space for the spinner glyph (up to 2 cells in ambiguous-width fonts) and a 1-col right margin.
  max=$((cols - RESULT_COL - 4 - ${#suffix}))
  if (( max < 10 )); then
    printf '\r\033[K%s%s%s' "$pad" "$frame" "$suffix"
    return
  fi
  if (( ${#text} > max )); then
    text="${text:0:$((max - 3))}..."
  fi
  printf '\r\033[K%s%s %s%s' "$pad" "$frame" "$text" "$suffix"
}

# Runs a command in the background with a rotating square spinner while stdout is a terminal.
# Usage: spin_run <label> <out_file> <cmd...>
spin_run() {
  local msg="$1" out_file="$2"; shift 2
  local -a frames=('◰' '◳' '◲' '◱')
  local pad pid rc=0 i=0 start_ts=$SECONDS elapsed mins secs cols=80
  pad=$(printf '%*s' "$RESULT_COL" '')
  set +e
  "$@" >"$out_file" 2>&1 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [[ -t 1 ]]; then
      (( i % 5 == 0 )) && cols=$(term_cols)
      elapsed=$((SECONDS - start_ts))
      mins=$((elapsed / 60))
      secs=$((elapsed % 60))
      spin_print "$pad" "${frames[$((i % 4))]}" "$msg" "$mins" "$secs" "$cols"
      i=$((i + 1))
    fi
    sleep 0.2 2>/dev/null || sleep 1
  done
  [[ -t 1 ]] && printf '\r\033[K'
  wait "$pid"
  rc=$?
  set -e
  return "$rc"
}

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

github_owner() {
  local u="$1" rest owner=""
  case "$u" in
    https://github.com/*/*)
      rest="${u#https://github.com/}"
      owner="${rest%%/*}" ;;
    git@github.com:*/*)
      rest="${u#git@github.com:}"
      owner="${rest%%/*}" ;;
  esac
  # Docker and OCI image paths must be strictly lowercase even when a GitHub username has capitals.
  printf '%s' "$owner" | tr '[:upper:]' '[:lower:]'
}

# Sets AR_HOST after validating the registry address; returns 1 and sets VALIDATE_ERR on error.
validate_registry() {
  local raw="${1%/}"
  VALIDATE_ERR=""
  if [[ -z $raw || $raw == -* || $raw == *://* ]]; then
    VALIDATE_ERR="invalid image storage address \"$1\"; pass host/path without https:// (for example ghcr.io/firmc/moreinlaw)"
    return 1
  fi
  if [[ $raw =~ [A-Z] ]]; then
    VALIDATE_ERR="image storage address \"$1\" must be all lowercase (Docker rejects uppercase names)"
    return 1
  fi
  if [[ ! $raw =~ ^[a-z0-9._:/-]+$ ]]; then
    VALIDATE_ERR="invalid image storage address \"$1\"; use lowercase letters, digits, dots, hyphens, slashes or colons"
    return 1
  fi
  local host="${raw%%/*}"
  if [[ $host == *-docker.pkg.dev && $raw != */*/* ]]; then
    VALIDATE_ERR="Google image storage needs host/project/name (for example asia-southeast1-docker.pkg.dev/my-project/moreinlaw)"
    return 1
  elif [[ ( $host == ghcr.io || $host == docker.io || $host == registry.digitalocean.com ) && $raw != */* ]]; then
    VALIDATE_ERR="image storage for $host needs a path (for example $host/firmc/moreinlaw)"
    return 1
  fi
  AR_HOST="$raw"
  return 0
}

login_cmd() {
  case "$1" in
    *-docker.pkg.dev) echo "gcloud auth login && gcloud auth configure-docker $1" ;;
    ghcr.io) echo "docker login $1 (use a classic GitHub token with write:packages)" ;;
    registry.digitalocean.com) echo "docker login $1 (use your DigitalOcean API token as both username and password)" ;;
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

run_docker_login() {
  local host="$1" user="" secret="" token_label="Token or password"
  case "$host" in
    ghcr.io)
      detail "GitHub does not accept your account password here; use a classic personal access token instead."
      detail "Create one at https://github.com/settings/tokens/new with the write:packages scope."
      printf '%*sGitHub username: ' "$RESULT_COL" '' >&2
      IFS= read -r user || { echo >&2; return 1; }
      token_label="Personal access token"
      ;;
    registry.digitalocean.com)
      detail "Sign in with a DigitalOcean API token (read+write):"
      token_label="DigitalOcean API token"
      ;;
    *)
      detail "Sign in to $host:"
      printf '%*sUsername: ' "$RESULT_COL" '' >&2
      IFS= read -r user || { echo >&2; return 1; }
      ;;
  esac
  printf '%*s%s (hidden as you type): ' "$RESULT_COL" '' "$token_label" >&2
  IFS= read -rs secret || { echo >&2; return 1; }
  echo >&2
  user="${user%$'\r'}"
  secret="${secret%$'\r'}"
  [[ $host == registry.digitalocean.com ]] && user="$secret"
  [[ -n $user && -n $secret ]] || return 1
  printf '%s\n' "$secret" | docker login "$host" -u "$user" --password-stdin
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
  local want cur
  ORIGIN_URL=$(git remote get-url origin 2>/dev/null) ||
    stop "no origin remote is configured" "clone your fork of More-In-Philippines" "git remote -v" "$RUN_AGAIN"
  if is_our_repo_url "$ORIGIN_URL"; then
    stop "origin points to MoreInLaw's own repository, not your fork" \
      "fork More-In-Philippines first, then clone your fork" "git remote get-url origin" "$RUN_AGAIN"
  fi
  # Only a nostr:// fork uses the nostr upstream; GitHub, GitLab and self-hosted forks use plain https.
  case "$ORIGIN_URL" in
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
  has_tty || stop "Docker is not installed" "curl -fsSL https://get.docker.com | sudo sh" "docker version" "$RUN_AGAIN"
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

check_google_registry() {
  local host="$1" region rest project name err create_cmd answer create_err
  region="${host%-docker.pkg.dev}"
  rest="${AR_HOST#*/}"
  project="${rest%%/*}"
  name="${rest#*/}"
  name="${name%%/*}"
  detail "Google image storage: region $region, project $project, name $name"
  command -v gcloud >/dev/null ||
    stop "gcloud CLI is not installed" "install Google Cloud CLI: https://cloud.google.com/sdk/docs/install" "command -v gcloud" "$RUN_AGAIN"
  # Check sign-in first: gcloud returns exit 1 for auth, permission, API, and not-found alike.
  gcloud auth print-access-token >/dev/null 2>&1 ||
    stop "not signed in to Google Cloud (or session expired)" "gcloud auth login" "gcloud auth print-access-token >/dev/null" "$RUN_AGAIN"
  if ! err=$(gcloud artifacts repositories describe "$name" --location="$region" --project="$project" --quiet 2>&1); then
    create_cmd="gcloud artifacts repositories create $name --repository-format=docker --location=$region --project=$project"
    if grep -qiE 'SERVICE_DISABLED|not enabled|has not been used in project' <<<"$err"; then
      stop "Google Artifact Registry is not enabled on project $project" \
        "gcloud services enable artifactregistry.googleapis.com --project=$project" "" "$RUN_AGAIN"
    elif grep -qi 'NOT_FOUND' <<<"$err"; then
      has_tty ||
        stop "image storage $name was not found in project $project ($region)" \
          "ask a Google Cloud admin to run: $create_cmd" "" "$RUN_AGAIN"
      detail "image storage $name does not exist yet in project $project ($region)."
      IFS= read -r -p "$(printf '%*s' "$RESULT_COL" '')Create it now? [Y/n] " answer || {
        echo
        stop "image storage $name does not exist yet" "ask a Google Cloud admin to run: $create_cmd" "" "$RUN_AGAIN"
      }
      [[ ${answer:-y} == [Yy]* ]] ||
        stop "image storage $name does not exist yet" "ask a Google Cloud admin to run: $create_cmd" "" "$RUN_AGAIN"
      if ! create_err=$(gcloud artifacts repositories create "$name" --repository-format=docker --location="$region" --project="$project" --quiet 2>&1); then
        detail "$(head -n 1 <<<"$create_err")"
        stop "could not create image storage $name" "ask a Google Cloud admin to run: $create_cmd" "" "$RUN_AGAIN"
      fi
      detail "created image storage $name"
    elif grep -qi 'PERMISSION_DENIED' <<<"$err"; then
      stop "your Google account cannot access image storage $name" \
        "ask a Google Cloud admin for Artifact Registry Writer on project $project" "" "$RUN_AGAIN"
    else
      stop "could not check Google image storage $name" \
        "check region, project and network: $(head -n 1 <<<"$err")" "" "$RUN_AGAIN"
    fi
  fi
  if ! docker_has_host "$host"; then
    detail "configuring Docker for $host:"
    gcloud auth configure-docker "$host" --quiet ||
      stop "could not configure Docker for $host" "gcloud auth configure-docker $host" "" "$RUN_AGAIN"
  fi
  ok "signed in to $host"
}

registry_step() {
  step 6 Registry
  if [[ -z $AR_HOST ]]; then
    has_tty ||
      stop "no image storage address given" "pass it as an argument: webrtc/scripts/fork/setup-fork.sh <registry>" "" "$RUN_AGAIN"
    local owner suggest="" answer
    owner=$(github_owner "$ORIGIN_URL")
    [[ -n $owner ]] && suggest="ghcr.io/${owner}/moreinlaw"
    if [[ -n $suggest ]]; then
      detail "Where should your built images be stored? Press Enter for $suggest."
      IFS= read -r -p "$(printf '%*s' "$RESULT_COL" '')Registry [$suggest]: " answer || {
        echo
        stop "no image storage address given" "run it again and enter your image storage address" "" "$RUN_AGAIN"
      }
      answer="${answer:-$suggest}"
    else
      detail "Where should your built images be stored? (e.g. ghcr.io/firmc/moreinlaw)"
      IFS= read -r -p "$(printf '%*s' "$RESULT_COL" '')Registry: " answer || {
        echo
        stop "no image storage address given" "run it again and enter your image storage address" "" "$RUN_AGAIN"
      }
    fi
    validate_registry "$answer" || stop "$VALIDATE_ERR" "run it again with a valid lowercase address" "" "$RUN_AGAIN"
    RUN_AGAIN="webrtc/scripts/fork/setup-fork.sh $AR_HOST"
  fi

  local host=${AR_HOST%%/*}
  if [[ $host == *-docker.pkg.dev ]]; then
    check_google_registry "$host"
    return 0
  fi
  if ! docker_has_host "$host"; then
    has_tty || stop "not signed in to $host" "$(login_cmd "$host")" "" "$RUN_AGAIN"
    run_docker_login "$host" ||
      stop "sign-in to $host failed" "check your username and token, then run it again" "" "$RUN_AGAIN"
  fi
  ok "signed in to $host"
}

save_step() {
  step 7 Save
  local other_dirty
  other_dirty=$(git status --porcelain -- ':!db/migrations-local')
  if [[ -n $other_dirty ]]; then
    while IFS= read -r line; do detail "$line"; done < <(head -n 5 <<<"$other_dirty")
    stop "there are other uncommitted changes in this Git repository" \
      "commit or clean them first, then run this script again" "git status -s" "$RUN_AGAIN"
  fi
  local need_commit=0
  [[ -n "$(git status --porcelain -- db/migrations-local)" ]] && need_commit=1
  if [[ $need_commit == 1 ]]; then
    local gname gemail
    gname=$(git config --get user.name 2>/dev/null || true)
    gemail=$(git config --get user.email 2>/dev/null || true)
    if [[ -z $gname || -z $gemail ]]; then
      stop "Git does not know your name and email yet" \
        "git config --global user.name \"Your Name\" && git config --global user.email \"you@example.com\"" \
        "git config --get user.name && git config --get user.email" "$RUN_AGAIN"
    fi
    detail "Will commit db/migrations-local/ and push $BRANCH + release tag $BASE to your fork."
  else
    detail "Will push $BRANCH and release tag $BASE to your fork."
  fi
  detail "Press Enter to continue, or Ctrl+C to stop."
  has_tty ||
    stop "needs a terminal to save and push to your Git fork" \
      "run this in a terminal, or commit and run: git push origin $BRANCH refs/tags/$BASE" "" "$RUN_AGAIN"
  local _enter
  IFS= read -r -p "$(printf '%*s' "$RESULT_COL" '')Press Enter: " _enter || {
    echo
    stop "stopped before saving to your Git fork" "run it again when ready" "" "$RUN_AGAIN"
  }
  if [[ $need_commit == 1 ]]; then
    git add db/migrations-local ||
      stop "could not stage db/migrations-local/" "check git status" "git status -s" "$RUN_AGAIN"
    git commit -q -m "chore: firm migrations folder" ||
      stop "could not commit db/migrations-local/" "check git status" "git status -s" "$RUN_AGAIN"
  fi
  # Disable git's interactive prompt so an unauthenticated HTTPS push fails fast into the gh flow.
  local push_log push_err
  push_log=$(mktemp "${TMPDIR:-/tmp}/setup-fork-push.XXXXXXXX.log")
  if ! spin_run "pushing $BRANCH and $BASE to your fork..." "$push_log" \
    env GIT_TERMINAL_PROMPT=0 git push -q origin "$BRANCH" "refs/tags/$BASE"; then
    push_err=$(cat "$push_log" 2>/dev/null || true)
    if [[ $ORIGIN_URL == https://github.com/* ]]; then
      if command -v gh >/dev/null; then
        detail "GitHub needs you to sign in before pushing."
        detail "Press Enter to sign in with GitHub CLI (gh), or Ctrl+C to stop."
        IFS= read -r -p "$(printf '%*s' "$RESULT_COL" '')Press Enter: " _enter || {
          rm -f -- "$push_log"
          echo
          stop "GitHub sign-in cancelled" "gh auth login" "gh auth status" "$RUN_AGAIN"
        }
        gh auth login --hostname github.com --git-protocol https --web || {
          rm -f -- "$push_log"
          stop "GitHub sign-in failed" "run gh auth login, then run this script again" "gh auth status" "$RUN_AGAIN"
        }
        if ! spin_run "pushing $BRANCH and $BASE to GitHub..." "$push_log" \
          env GIT_TERMINAL_PROMPT=0 git push -q origin "$BRANCH" "refs/tags/$BASE"; then
          push_err=$(cat "$push_log" 2>/dev/null || true)
          rm -f -- "$push_log"
          stop "could not push to GitHub: $(head -n 1 <<<"$push_err")" \
            "check your write access on your fork" "git push origin $BRANCH refs/tags/$BASE" "$RUN_AGAIN"
        fi
      else
        rm -f -- "$push_log"
        stop "GitHub refused the push (this PC is not signed in to GitHub)" \
          "install GitHub CLI (https://cli.github.com) and run gh auth login, or switch origin to SSH" \
          "git push origin $BRANCH refs/tags/$BASE" "$RUN_AGAIN"
      fi
    else
      rm -f -- "$push_log"
      stop "could not push $BRANCH and $BASE to your fork: $(head -n 1 <<<"$push_err")" \
        "sign in to your Git host and check push access" "git push origin $BRANCH refs/tags/$BASE" "$RUN_AGAIN"
    fi
  fi
  rm -f -- "$push_log"
  ok "saved and pushed $BRANCH + $BASE"
}

publish_step() {
  step 8 Publish
  has_tty ||
    stop "needs a terminal to ask for your organization's short name" \
      "run in a terminal, or run: AR_HOST=$AR_HOST webrtc/scripts/fork/publish-firm-images.sh $BASE-<firm>.1" "" "$RUN_AGAIN"
  detail "Choose a short label for your version numbers (like $BASE-firmc.1)."
  detail "Your full organization name is set later on the server."
  local firm=""
  while true; do
    IFS= read -r -p "$(printf '%*s' "$RESULT_COL" '')Version label: " firm || {
      echo
      stop "stopped before publishing" "run it again when ready" "" "$RUN_AGAIN"
    }
    firm=$(printf '%s' "$firm" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')
    if [[ $firm =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
      break
    fi
    detail "use only lowercase letters, digits and hyphens (for example firmc)"
  done
  PUBLISHED_TAG="${BASE}-${firm}.1"

  PUB_LOG=$(mktemp "${TMPDIR:-/tmp}/setup-fork-publish.XXXXXXXX.log")
  KEEP_PUB_LOG=0
  local -a plat_env=()
  # ARM build machines (e.g. Apple Silicon Macs) build arm64 images unless told otherwise.
  if [[ $(uname -m) == arm64 || $(uname -m) == aarch64 ]]; then
    plat_env=(DOCKER_DEFAULT_PLATFORM=linux/amd64)
    detail "building Linux server images for $PUBLISHED_TAG (this takes a few minutes)..."
  else
    detail "building and uploading $PUBLISHED_TAG (this takes a few minutes)..."
  fi

  local pub_rc=0 pub_pid last_seen="" phase line start_ts=$SECONDS elapsed mins secs spin_i=0 cols=80
  local -a spin=('◰' '◳' '◲' '◱')
  local pad
  pad=$(printf '%*s' "$RESULT_COL" '')
  set +e
  env "${plat_env[@]}" AR_HOST="$AR_HOST" bash webrtc/scripts/fork/publish-firm-images.sh "$PUBLISHED_TAG" >"$PUB_LOG" 2>&1 &
  pub_pid=$!
  while kill -0 "$pub_pid" 2>/dev/null; do
    phase=$(grep '^==> ' "$PUB_LOG" 2>/dev/null | tail -n 1 || true)
    if [[ -n $phase && $phase != "$last_seen" ]]; then
      if [[ -t 1 && -n $last_seen ]]; then
        printf '\r\033[K%s%s\n' "$pad" "${last_seen#==> }"
      fi
      last_seen="$phase"
      if [[ ! -t 1 ]]; then
        detail "${phase#==> }"
      fi
    fi
    if [[ -t 1 ]]; then
      (( spin_i % 5 == 0 )) && cols=$(term_cols)
      elapsed=$((SECONDS - start_ts))
      mins=$((elapsed / 60))
      secs=$((elapsed % 60))
      local label_text="${last_seen#==> }"
      [[ -n $label_text ]] || label_text="starting build..."
      spin_print "$pad" "${spin[$((spin_i % 4))]}" "$label_text" "$mins" "$secs" "$cols"
      spin_i=$((spin_i + 1))
    fi
    sleep 0.2 2>/dev/null || sleep 1
  done
  if [[ -t 1 ]]; then
    printf '\r\033[K'
    [[ -z $last_seen ]] || detail "${last_seen#==> }"
  fi
  wait "$pub_pid"
  pub_rc=$?
  set -e

  if [[ $pub_rc -ne 0 ]]; then
    KEEP_PUB_LOG=1
    while IFS= read -r line; do detail "$line"; done < <(tail -n 20 "$PUB_LOG")
    detail "full build log saved at: $PUB_LOG"
    stop "building or uploading $PUBLISHED_TAG failed" \
      "fix the error above (see $PUB_LOG for the full output), then run this script again" "" "$RUN_AGAIN"
  fi
  rm -f -- "$PUB_LOG"
  PUB_LOG=""
  ok "published $PUBLISHED_TAG to $AR_HOST"
}

print_done() {
  step_break
  printf '\n%s%sDone.%s On your Linux server, run this one command:\n\n' "$C_BOLD" "$C_GREEN" "$C_RESET"
  if [[ $ORIGIN_URL == nostr://* ]]; then
    label Copy "the server helper from this PC and run it on your server:"
    echo "             scp webrtc/scripts/fork/setup-server.sh <user>@<server>:/tmp/setup-server.sh"
    echo "             ssh -t <user>@<server> 'sudo bash /tmp/setup-server.sh $AR_HOST'"
  else
    # Point at our public More-In-Philippines repo at $BASE so private and renamed forks work too.
    echo "  curl -fsSL https://raw.githubusercontent.com/moreinph/More-In-Philippines/$BASE/webrtc/scripts/fork/setup-server.sh -o /tmp/setup-server.sh && sudo bash /tmp/setup-server.sh $AR_HOST"
  fi
}

[[ $# -le 1 ]] || die "usage: setup-fork.sh [registry]"
AR_HOST=""
if [[ $# -eq 1 ]]; then
  validate_registry "$1" || die "$VALIDATE_ERR"
  RUN_AGAIN="webrtc/scripts/fork/setup-fork.sh $AR_HOST"
else
  RUN_AGAIN="webrtc/scripts/fork/setup-fork.sh"
fi

ui_init
printf '%sMoreInLaw fork setup%s %s%s%s\n\n' "$C_BOLD" "$C_RESET" "$C_DIM" "$PWD" "$C_RESET"
repo_step
upstream_step
releases_step
migrations_step
docker_step
registry_step
save_step
publish_step
print_done
