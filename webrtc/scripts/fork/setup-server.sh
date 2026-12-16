#!/usr/bin/env bash
#
# Prepares a fresh Linux server for a custom MoreInLaw installation from the organization's own
# image storage, then starts install.sh. Standalone on purpose: downloaded to /tmp/setup-server.sh
# before /opt/moreinlaw exists, so it cannot source lib.sh.
#
#   sudo bash /tmp/setup-server.sh <registry>

set -euo pipefail

MIL_ROOT="${MIL_ROOT:-/opt/moreinlaw}"
STEP_TOTAL=4
RESULT_COL=22
STEP_OPEN=0
IN_STEP=0
STOP_STATUS="Steps already done are kept; the next run skips them."

ui_init() {
  C_BOLD="" C_DIM="" C_GREEN="" C_RED="" C_YELLOW="" C_STOP="" C_RESET=""
  if [[ -t 1 && -t 2 && -z "${NO_COLOR:-}" && "${TERM:-dumb}" != dumb ]]; then
    C_BOLD=$'\e[1m' C_DIM=$'\e[2m' C_GREEN=$'\e[32m' C_RED=$'\e[31m' C_YELLOW=$'\e[33m'
    C_STOP=$'\e[1;97;41m' C_RESET=$'\e[0m'
  fi
}

step_break() {
  [[ $STEP_OPEN == 1 ]] || return 0
  echo
  STEP_OPEN=0
}

step() {
  step_break
  printf '%s%-*s%s' "$C_BOLD" "$RESULT_COL" "[$1/$STEP_TOTAL] $2" "$C_RESET"
  STEP_OPEN=1 IN_STEP=1
}

_result() {
  if [[ $STEP_OPEN == 1 ]]; then
    STEP_OPEN=0
  elif [[ $IN_STEP == 1 ]]; then
    printf '%*s' "$RESULT_COL" ''
  fi
  if [[ -n "$2" ]]; then printf '%s%s%s %s\n' "$1" "$2" "$C_RESET" "$3"; else printf '%s\n' "$3"; fi
}

ok() { _result "$C_GREEN" ✔ "$1"; }
note_warn() { _result "$C_YELLOW" ▲ "$C_YELLOW$1$C_RESET"; }
detail() { _result "" "" "$1"; }
plain() { step_break; printf '%s\n' "$1"; }

stop() {
  _result "$C_RED" ✖ "$1"
  echo
  printf '%s STOPPED %s %s\n' "$C_STOP" "$C_RESET" "$STOP_STATUS"
  printf '  %sFix:%s   %s\n' "$C_BOLD" "$C_RESET" "$2"
  [[ -z "$3" ]] || printf '  %sCheck:%s %s\n' "$C_BOLD" "$C_RESET" "$3"
  printf '  %sThen:%s  %s\n' "$C_BOLD" "$C_RESET" "$4"
  exit 1
}

die() { echo "setup-server: $*" >&2; exit 1; }
has_tty() { [[ -t 0 || -n "${SETUP_SERVER_ASSUME_TTY:-}" ]]; }

docker_config_file() {
  echo "${DOCKER_CONFIG:-/root/.docker}/config.json"
}

docker_has_host() {
  local host="$1" cfg
  cfg=$(docker_config_file)
  [[ -r $cfg ]] || return 1
  case "$host" in
    docker.io|registry-1.docker.io|index.docker.io)
      grep -qF '"https://index.docker.io/v1/"' "$cfg" || grep -qF "\"$host\"" "$cfg"
      ;;
    *)
      grep -qF "\"$host\"" "$cfg" || grep -qF "\"https://$host" "$cfg"
      ;;
  esac
}

is_gcp_vm() {
  if [[ -n "${SETUP_SERVER_IS_GCP:-}" ]]; then
    [[ "$SETUP_SERVER_IS_GCP" == 1 ]]
    return
  fi
  command -v curl >/dev/null 2>&1 &&
    curl -fsS --max-time 2 -H "Metadata-Flavor: Google" \
      http://metadata.google.internal/computeMetadata/v1/instance/id >/dev/null 2>&1
}

docker_step() {
  step 1 Docker
  if ! command -v docker >/dev/null 2>&1; then
    command -v curl >/dev/null 2>&1 ||
      stop "Docker is not installed (and curl is missing)" "apt-get update && apt-get install -y curl" "command -v curl" "$RUN_AGAIN"
    detail "Docker is not installed; installing via get.docker.com..."
    curl -fsSL https://get.docker.com | sh ||
      stop "the Docker install failed" "fix the error above, or install Docker by hand (https://docs.docker.com/engine/install/)" "docker version" "$RUN_AGAIN"
  fi
  if ! docker version >/dev/null 2>&1; then
    if command -v systemctl >/dev/null 2>&1; then
      systemctl start docker >/dev/null 2>&1 || true
    fi
    docker version >/dev/null 2>&1 ||
      stop "Docker is not running" "systemctl start docker" "docker version" "$RUN_AGAIN"
  fi
  docker compose version >/dev/null 2>&1 ||
    stop "Docker Compose v2 is missing" "install the docker-compose-plugin package" "docker compose version" "$RUN_AGAIN"
  local ver compose_ver
  ver=$(docker version -f '{{.Server.Version}}' 2>/dev/null) ||
    stop "could not read Docker version" "check Docker is running" "docker version" "$RUN_AGAIN"
  compose_ver=$(docker compose version --short 2>/dev/null) ||
    stop "could not read Docker Compose version" "check Docker Compose v2 is installed" "docker compose version" "$RUN_AGAIN"
  ok "Docker $ver running, Compose $compose_ver"
}

registry_step() {
  step 2 Registry
  local host="${AR_HOST%%/*}"
  ON_GCP_VM=0
  if [[ $host == *-docker.pkg.dev ]]; then
    if is_gcp_vm; then
      ON_GCP_VM=1
      local gcloud_bin=""
      gcloud_bin=$(command -v gcloud 2>/dev/null || true)
      [[ -n $gcloud_bin || ! -x /snap/bin/gcloud ]] || gcloud_bin=/snap/bin/gcloud
      [[ -n $gcloud_bin ]] ||
        stop "gcloud CLI is not installed on this Google VM" \
          "install Google Cloud CLI: https://cloud.google.com/sdk/docs/install" "command -v gcloud" "$RUN_AGAIN"
      # Ubuntu GCP images install gcloud as a snap outside sudo's default secure_path.
      if [[ -x /snap/bin/docker-credential-gcloud ]] && ! command -v docker-credential-gcloud >/dev/null 2>&1; then
        ln -sf /snap/bin/docker-credential-gcloud /usr/local/bin/docker-credential-gcloud ||
          stop "could not link docker-credential-gcloud into /usr/local/bin" \
            "ln -sf /snap/bin/docker-credential-gcloud /usr/local/bin/docker-credential-gcloud" "" "$RUN_AGAIN"
      fi
      "$gcloud_bin" auth configure-docker "$host" --quiet ||
        stop "could not configure Docker for $host" "$gcloud_bin auth configure-docker $host" "" "$RUN_AGAIN"
      ok "configured Google image storage ($host)"
      return 0
    fi
    note_warn "Google Cloud bills network downloads from its image storage to servers outside Google Cloud"
    if ! docker_has_host "$host"; then
      has_tty ||
        stop "not signed in to $host" "docker login -u _json_key --password-stdin $host < key.json" "" "$RUN_AGAIN"
      detail "Enter the path to a read-only Google service-account JSON key file on this server:"
      local keyfile=""
      IFS= read -r -p "$(printf '%*s' "$RESULT_COL" '')Key file path: " keyfile || {
        echo
        stop "no key file given" "run it again and enter the path to your read-only JSON key file" "" "$RUN_AGAIN"
      }
      [[ -n $keyfile && -r $keyfile ]] ||
        stop "cannot read key file \"$keyfile\"" "check the file path and permissions" "ls -l $keyfile" "$RUN_AGAIN"
      docker login -u _json_key --password-stdin "$host" < "$keyfile" ||
        stop "sign-in to $host failed" "check that $keyfile is a valid Google service-account JSON key" "" "$RUN_AGAIN"
      chmod 600 "$(docker_config_file)" 2>/dev/null || true
      detail "sign-in saved; you can now delete $keyfile from this server."
    fi
    ok "signed in to $host"
    return 0
  fi

  if ! docker_has_host "$host"; then
    has_tty || stop "not signed in to $host" "sudo docker login $host" "" "$RUN_AGAIN"
    local user="" secret="" token_label="Token or password"
    case "$host" in
      ghcr.io)
        detail "GitHub does not accept your account password here; use a read-only classic personal access token instead."
        detail "Create one at https://github.com/settings/tokens/new with only the read:packages scope."
        printf '%*sGitHub username: ' "$RESULT_COL" '' >&2
        IFS= read -r user || {
          echo >&2
          stop "sign-in to $host cancelled" "run it again and enter your GitHub username and read:packages token" "" "$RUN_AGAIN"
        }
        token_label="Personal access token"
        ;;
      registry.digitalocean.com)
        detail "Sign in with a read-only DigitalOcean API token:"
        token_label="DigitalOcean API token"
        ;;
      *)
        detail "Sign in to $host with a read-only account or token:"
        printf '%*sUsername: ' "$RESULT_COL" '' >&2
        IFS= read -r user || {
          echo >&2
          stop "sign-in to $host cancelled" "run it again and enter your username and read-only token" "" "$RUN_AGAIN"
        }
        ;;
    esac
    printf '%*s%s (hidden as you type): ' "$RESULT_COL" '' "$token_label" >&2
    IFS= read -rs secret || {
      echo >&2
      stop "sign-in to $host cancelled" "run it again and enter your read-only token" "" "$RUN_AGAIN"
    }
    echo >&2
    user="${user%$'\r'}"
    secret="${secret%$'\r'}"
    [[ $host == registry.digitalocean.com ]] && user="$secret"
    [[ -n $user && -n $secret ]] ||
      stop "username or token was empty" "run it again and enter your credentials" "" "$RUN_AGAIN"
    printf '%s\n' "$secret" | docker login "$host" -u "$user" --password-stdin ||
      stop "sign-in to $host failed" "check your username and read-only token, then run it again" "" "$RUN_AGAIN"
    chmod 600 "$(docker_config_file)" 2>/dev/null || true
  fi
  ok "signed in to $host"
}

bundle_step() {
  step 3 "Setup bundle"
  if [[ -f "$MIL_ROOT/.env.deploy" ]]; then
    stop "MoreInLaw is already installed in $MIL_ROOT" \
      "to update an existing server, run: sudo $MIL_ROOT/scripts/standard-setup/update.sh" \
      "ls $MIL_ROOT/.env.deploy" "sudo $MIL_ROOT/scripts/standard-setup/update.sh"
  fi
  mkdir -p "$MIL_ROOT" ||
    stop "could not create $MIL_ROOT" "check disk space and permissions" "df -h $(dirname "$MIL_ROOT")" "$RUN_AGAIN"
  if ! docker pull -q "$AR_HOST/setup:latest" >/dev/null; then
    if [[ ${ON_GCP_VM:-0} == 1 ]]; then
      stop "could not download $AR_HOST/setup:latest" \
        "grant this VM's service account Artifact Registry Reader and allow Cloud Platform access scope" \
        "docker pull $AR_HOST/setup:latest" "$RUN_AGAIN"
    fi
    stop "could not download $AR_HOST/setup:latest" \
      "check that $AR_HOST/setup:latest exists and your read-only token has access" \
      "docker pull $AR_HOST/setup:latest" "$RUN_AGAIN"
  fi
  docker run --rm "$AR_HOST/setup:latest" | tar xz -C "$MIL_ROOT" ||
    stop "could not unpack $AR_HOST/setup:latest into $MIL_ROOT" "check disk space and run again" "df -h $MIL_ROOT" "$RUN_AGAIN"
  [[ -f "$MIL_ROOT/VERSION" && -x "$MIL_ROOT/scripts/standard-setup/install.sh" ]] ||
    stop "unpacked bundle in $MIL_ROOT is incomplete" "re-publish with publish-firm-images.sh and try again" "ls $MIL_ROOT" "$RUN_AGAIN"
  ok "unpacked $(cat "$MIL_ROOT/VERSION") into $MIL_ROOT"
}

installer_step() {
  step 4 Installer
  ok "starting install.sh"
  plain ""
  # Remove our temporary copy once we hand off, never touching a copy inside a repo.
  [[ "$0" == /tmp/setup-server.sh ]] && rm -f -- /tmp/setup-server.sh
  if [[ -n "${SETUP_SERVER_NO_EXEC:-}" ]]; then
    return 0
  fi
  exec "$MIL_ROOT/scripts/standard-setup/install.sh"
}

[[ $# -eq 1 ]] || die "usage: sudo bash setup-server.sh <registry>"
AR_HOST="${1%/}"
[[ -n $AR_HOST && $AR_HOST != -* && $AR_HOST != *://* && ! $AR_HOST =~ [A-Z] && $AR_HOST =~ ^[a-z0-9._:/-]+$ ]] ||
  die "invalid image storage address \"$1\"; pass lowercase host/path without https://"
HOST_PART="${AR_HOST%%/*}"
if [[ $HOST_PART == *-docker.pkg.dev && $AR_HOST != */*/* ]]; then
  die "Google image storage needs host/project/name (for example asia-southeast1-docker.pkg.dev/my-project/moreinlaw)"
elif [[ ( $HOST_PART == ghcr.io || $HOST_PART == docker.io || $HOST_PART == registry.digitalocean.com ) && $AR_HOST != */* ]]; then
  die "image storage for $HOST_PART needs a path (for example $HOST_PART/firmc/moreinlaw)"
fi

RUN_AGAIN="sudo bash $0 $AR_HOST"
ui_init
[[ "$(id -u)" == 0 || -n "${SETUP_SERVER_ALLOW_NONROOT:-}" ]] ||
  stop "must be run as root" "put sudo in front" "" "$RUN_AGAIN"

printf '%sMoreInLaw custom server setup%s %s%s%s\n\n' "$C_BOLD" "$C_RESET" "$C_DIM" "$AR_HOST" "$C_RESET"
docker_step
registry_step
bundle_step
installer_step
