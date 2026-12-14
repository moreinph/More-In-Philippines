#!/usr/bin/env bash
#
# Offline tests for install.sh. Every outside command it uses (docker, curl, getent, ip, ss, free,
# df, id, uname, systemctl) is a fake on PATH that logs to $T/calls; the server folder is a
# temporary copy of the bundle's layout with a stub deploy-roll.sh. Answers arrive on stdin.
# Nothing reaches a registry, a bucket, DNS or systemd.
#
# Usage:
#   bash webrtc/scripts/standard-setup/tests/install.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETUP="$HERE/.."
ROOT_TMP="${TMPDIR:-/tmp}"
NPUB="npub1$(printf 'q%.0s' {1..58})"
IP=203.0.113.10
PASS=0
FAIL=0

fail() { echo "    $*"; return 1; }
calls() { cat "$T/calls" 2>/dev/null; }
called() { calls | grep -q -- "$1"; }
envv() { (MIL_ROOT="$T/srv" && source "$SETUP/lib.sh" && env_get "$1"); }

# FAKE_DNS_<name with dots as _>: what that name resolves to (default $IP).
# FAKE_CREATE_FAIL: S3 create-bucket fails for every bucket. FAKE_PROBE_FAIL: a bucket whose
# test file cannot be written. FAKE_KEY_ERROR: list-buckets answers with this error.
# FAKE_HOSTS: what the host-account count query prints. FAKE_LISTEN: extra ss output.
# FAKE_TIMER_FAIL: systemctl cannot enable the backup timer.
make_fakes() {
  mkdir -p "$T/bin"
  cat >"$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$T/calls"
args=" $* "
case "$args" in
  " version "* | " compose version "*) echo "Docker version 27.0.0"; exit 0 ;;
esac
if [[ "$args" == *" amazon/aws-cli:"* ]]; then
  [[ "$args" == *" AWS_SECRET_ACCESS_KEY="* ]] && { echo "secret in argv" >>"$T/calls"; }
  work=$(sed -E 's/.* -v ([^ ]+):\/work .*/\1/' <<<"$args")
  case "$args" in
    *" list-buckets "*) [[ -n "${FAKE_KEY_ERROR:-}" ]] && { echo "An error occurred ($FAKE_KEY_ERROR) when calling the ListBuckets operation" >&2; exit 254; }; exit 0 ;;
    *" create-bucket "*) [[ -n "${FAKE_CREATE_FAIL:-}" ]] && { echo "An error occurred (AccessDenied) when calling the CreateBucket operation: Access Denied" >&2; exit 254; }; exit 0 ;;
    *" put-bucket-cors "*) exit 0 ;;
    *" put-object "*)
      [[ -n "${FAKE_PROBE_FAIL:-}" && "$args" == *"--bucket $FAKE_PROBE_FAIL "* ]] && { echo "An error occurred (NoSuchBucket)" >&2; exit 254; }
      exit 0 ;;
    *" get-object "*) out="${args% }"; out="${out##* }"; cp "$work/probe" "$work/${out#/work/}"; exit 0 ;;
    *" delete-object "*) exit 0 ;;
  esac
  exit 0
fi
case "$args" in
  *" ps "*) echo "${FAKE_RUNNING:-}"; exit 0 ;;
  *" pg_isready "*) exit 0 ;;
  *" psql "*"role = 'host'"*) echo "${FAKE_HOSTS:-0}"; exit 0 ;;
  *" logs "*) echo "backend-1 | [REGISTRATION] published at startup"; exit 0 ;;
esac
exit 0
EOF
  cat >"$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >>"$T/calls"
# The Google Cloud upload rule: a signed PUT whose key arrives on stdin (-K -).
if [[ " $* " == *" --aws-sigv4 "* ]]; then
  grep -q 'SECRETKEY' && echo "gcs-cors secret on stdin" >>"$T/calls"
  printf '%s' "${FAKE_GCS_CODE:-200}"
  exit 0
fi
echo "${FAKE_DETECTED_IP-203.0.113.10}"
EOF
  cat >"$T/bin/getent" <<'EOF'
#!/usr/bin/env bash
var="FAKE_DNS_${2//[.-]/_}"
val="${!var-203.0.113.10}"
[[ -n "$val" ]] || exit 2
echo "$val      STREAM $2"
EOF
  printf '#!/usr/bin/env bash\necho "1.1.1.1 via 10.0.0.1 dev ens4 src 10.138.0.2 uid 0"\n' >"$T/bin/ip"
  printf '#!/usr/bin/env bash\nprintf "%%s" "${FAKE_LISTEN:-}"\n' >"$T/bin/ss"
  printf '#!/usr/bin/env bash\necho "Mem: ${FAKE_MEM_MB:-3900} 100 100"\n' >"$T/bin/free"
  printf '#!/usr/bin/env bash\necho "Filesystem 1M-blocks Used Available Capacity Mounted"\necho "/dev/sda1 50000 1000 ${FAKE_DISK_MB:-40000} 3%% /"\n' >"$T/bin/df"
  printf '#!/usr/bin/env bash\necho "${FAKE_UID:-0}"\n' >"$T/bin/id"
  printf '#!/usr/bin/env bash\necho "${FAKE_ARCH:-x86_64}"\n' >"$T/bin/uname"
  cat >"$T/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >>"$T/calls"
[[ "$1" == enable && -n "${FAKE_TIMER_FAIL:-}" ]] && { echo "Failed to enable unit: Unit file moreinlaw-backup.timer is masked." >&2; exit 1; }
[[ "$1" == enable ]] && echo "Created symlink /etc/systemd/system/timers.target.wants/moreinlaw-backup.timer." >&2
exit 0
EOF
  chmod +x "$T/bin/"*
}

make_server_dir() {
  mkdir -p "$T/srv/scripts/standard-setup/systemd" "$T/systemd"
  cp "$SETUP"/install.sh "$SETUP"/lib.sh "$SETUP"/settings.list "$T/srv/scripts/standard-setup/"
  cp "$SETUP"/systemd/* "$T/srv/scripts/standard-setup/systemd/"
  cp -r "$SETUP"/web "$T/srv/scripts/standard-setup/"
  printf 'echo "deploy-roll $*" >>"$T/calls"\nexit "${FAKE_ROLL_EXIT:-0}"\n' >"$T/srv/scripts/deploy-roll.sh"
  echo v1.2.0 >"$T/srv/VERSION"
  echo registry.example.invalid/p/public >"$T/srv/REGISTRY"
  touch "$T/srv/docker-compose.deploy.yaml"
}

# $1: the admin npub answer (blank for the claim link). FIRM and the IP answer can be overridden.
answers() {
  printf '%s\n' "moreinlaw.firmb.example" "${ENDPOINT:-https://s3.example.invalid}" "auto" "KEYID" "SECRETKEY" \
    "${1-}" "${FIRM:-Firm B Law}" "${IP_ANSWER:-}" "y"
  printf '\n%.0s' {1..5}
}

run_install() {
  OUT=$(PATH="$T/bin:$PATH" T="$T" MIL_SYSTEMD_DIR="$T/systemd" bash "$T/srv/scripts/standard-setup/install.sh" "$@" 2>&1)
  STATUS=$?
}

# A re-run on a server that already has .env.deploy: only "Are they open?" is answered.
rerun() { OUT=$(printf 'y\n\n\n' | env PATH="$T/bin:$PATH" T="$T" MIL_SYSTEMD_DIR="$T/systemd" "$@" bash "$T/srv/scripts/standard-setup/install.sh" 2>&1); STATUS=$?; }

install_with() { local a="$1"; shift; OUT=$(answers "$a" | PATH="$T/bin:$PATH" T="$T" MIL_SYSTEMD_DIR="$T/systemd" bash "$T/srv/scripts/standard-setup/install.sh" "$@" 2>&1); STATUS=$?; }

# The installer colours only a real terminal, so these runs go through script(1) for a pty. The
# answers come from a file: a pty would echo them back into the output.
have_pty() { command -v script >/dev/null || { echo "    skip: script(1) is not installed"; return 1; }; }
tty_install_with() {
  local a="$1"; shift
  answers "$a" >"$T/answers"
  OUT=$(env -u NO_COLOR SHELL=/bin/bash TERM=xterm PATH="$T/bin:$PATH" T="$T" MIL_SYSTEMD_DIR="$T/systemd" "$@" \
    script -qec "bash '$T/srv/scripts/standard-setup/install.sh' <'$T/answers'" /dev/null </dev/null | tr -d '\r')
  STATUS=${PIPESTATUS[0]}
}

ESC=$'\e'

# Every stop ends the same way, so the Host always finds what to do in the last lines. Check is
# left out where there is nothing to check.
assert_stop_tail() {
  local last=()
  grep -q ' STOPPED ' <<<"$OUT" || fail "no STOPPED line: $OUT" || return 1
  mapfile -t last < <(grep -v '^[[:space:]]*$' <<<"$OUT" | tail -n 3)
  [[ "${last[2]:-}" == "  Then: "* ]] || fail "does not end with Then: $OUT" || return 1
  [[ ("${last[0]}" == "  Fix: "* && "${last[1]}" == "  Check: "*) || "${last[1]}" == "  Fix: "* ]] ||
    fail "no Fix (and Check) before Then: $OUT"
}

test_a_full_install_with_an_admin_npub_reaches_done() {
  install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -q '^Done\.' <<<"$OUT" || fail "no Done: $OUT" || return 1
  [[ "$(stat -c %a "$T/srv/.env.deploy")" == 600 ]] || fail "env mode $(stat -c %a "$T/srv/.env.deploy")" || return 1
  [[ "$(envv BOOTSTRAP_SUPER_ADMIN_NPUB)" == "$NPUB" ]] || fail "npub not saved" || return 1
  ! envv ADMIN_CLAIM_CODE_SHA256 >/dev/null || fail "claim code written although an npub was given" || return 1
  [[ "$(envv AR_HOST)" == registry.example.invalid/p/public ]] || fail "AR_HOST $(envv AR_HOST)" || return 1
  [[ "$(envv TURN_PUBLIC_IP)" == "$IP" && "$(envv TURN_INTERNAL_IP)" == 10.138.0.2 ]] || fail "relay IPs wrong" || return 1
  [[ "$(envv HOST_ORG_URL)" == https://moreinlaw.firmb.example && "$(envv HOST_ORG_SLUG)" == firm-b-law ]] ||
    fail "org settings wrong" || return 1
  [[ "$(envv HOST_REGISTRATION_ON_START)" == true ]] || fail "startup registration not turned on" || return 1
  called '^deploy-roll v1.2.0 v1.2.0$' || fail "deploy-roll not called with the bundle's version: $(calls)" || return 1
  called '^systemctl enable --now moreinlaw-backup.timer$' || fail "backup timer not enabled" || return 1
  grep -q "$T/srv/scripts/standard-setup/backup.sh" "$T/systemd/moreinlaw-backup.service" ||
    fail "backup unit does not point at this server's folder" || return 1
  ! called 'secret in argv' || fail "the storage secret was passed on a command line"
}

test_every_generated_secret_is_64_hex_and_no_secret_is_printed() {
  install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  local key v
  for key in $(MIL_ROOT="$T/srv" bash -c "source '$SETUP/lib.sh'; settings_of_kind generate"); do
    v=$(envv "$key")
    [[ "$v" =~ ^[0-9a-f]{64}$ ]] || fail "$key is not 64 hex: $v" || return 1
    ! grep -qF "$v" <<<"$OUT" || fail "$key was printed" || return 1
  done
  ! grep -q SECRETKEY <<<"$OUT" || fail "the storage secret was printed"
}

test_the_cors_rule_goes_on_the_four_app_buckets_only() {
  install_with "$NPUB"
  [[ $(calls | grep -c 'put-bucket-cors') -eq 4 ]] || fail "expected 4 CORS calls: $(calls | grep cors)" || return 1
  ! calls | grep 'put-bucket-cors' | grep -q -- '-backups ' || fail "CORS set on the backup bucket"
}

# Google Cloud refuses S3's form of the upload rule, so it gets its own; a Host there never pauses.
test_on_google_cloud_the_upload_rule_is_set_without_a_pause() {
  ENDPOINT=https://storage.googleapis.com install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  ! grep -q 'Press Enter' <<<"$OUT" || fail "paused on Google Cloud" || return 1
  [[ $(calls | grep -c -- '--aws-sigv4') -eq 4 ]] || fail "expected 4 signed rule requests: $(calls | grep curl)" || return 1
  calls | grep -- '--aws-sigv4' | grep -q -- "-messaging?cors" || fail "chat bucket rule not sent" || return 1
  ! called 'put-bucket-cors' || fail "also tried the S3 form" || return 1
  [[ $(calls | grep -c 'gcs-cors secret on stdin') -eq 4 ]] || fail "the key did not go on stdin" || return 1
  ! calls | grep -- '--aws-sigv4' | grep -q SECRETKEY || fail "the secret was on curl's command line"
}

# Without a location Google Cloud makes the bucket in its US multi-region, whatever the region.
test_google_cloud_buckets_are_made_in_the_chosen_region() {
  ENDPOINT=https://storage.googleapis.com REGION_ANSWER=asia-southeast1 answers_install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  [[ $(calls | grep -c 'create-bucket .*LocationConstraint=asia-southeast1') -eq 5 ]] ||
    fail "buckets not placed in asia-southeast1: $(calls | grep create-bucket)"
}

test_a_refused_google_cloud_rule_still_falls_back_to_the_pause() {
  ENDPOINT=https://storage.googleapis.com FAKE_GCS_CODE=403 install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success after the pause, got $STATUS: $OUT" || return 1
  grep -q 'Press Enter' <<<"$OUT" || fail "no pause after a refused rule" || return 1
  grep -q 'HTTP 403' <<<"$OUT" || fail "did not say why: $OUT"
}

test_no_admin_npub_gives_a_one_time_claim_link() {
  install_with ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  local link code hash expires now
  link=$(grep -oE 'https://moreinlaw\.firmb\.example/claim-admin\?code=[0-9A-Z-]+' <<<"$OUT" | head -n 1)
  [[ -n "$link" ]] || fail "no claim link printed: $OUT" || return 1
  code=${link#*code=}
  [[ "$code" =~ ^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$ ]] || fail "code format: $code" || return 1
  hash=$(printf '%s' "${code//-/}" | sha256sum | cut -d' ' -f1)
  [[ "$(envv ADMIN_CLAIM_CODE_SHA256)" == "$hash" ]] || fail "stored hash does not match the printed code" || return 1
  ! grep -qF "$code" "$T/srv/.env.deploy" || fail "the code itself was stored" || return 1
  expires=$(envv ADMIN_CLAIM_EXPIRES_AT) now=$(date +%s)
  ((expires > now + 86000 && expires <= now + 86400)) || fail "expiry is not 24 h away: $expires vs $now"
}

test_a_domain_pointing_elsewhere_stops_before_anything_is_written() {
  FAKE_DNS_moreinlaw_firmb_example=198.51.100.7 install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "installed with the domain pointing elsewhere" || return 1
  grep -q '198.51.100.7' <<<"$OUT" || fail "did not say where the domain points: $OUT" || return 1
  [[ ! -e "$T/srv/.env.deploy" ]] || fail "wrote .env.deploy" || return 1
  ! called 'amazon/aws-cli' || fail "touched storage" || return 1
  assert_stop_tail
}

test_a_missing_turn_record_is_named() {
  FAKE_DNS_turn_moreinlaw_firmb_example="" install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "installed without turn.<domain>" || return 1
  grep -q 'turn.moreinlaw.firmb.example' <<<"$OUT" || fail "did not name the turn record: $OUT" || return 1
  assert_stop_tail
}

test_the_host_can_correct_the_detected_public_ip() {
  FAKE_DETECTED_IP=10.9.9.9 FAKE_DNS_moreinlaw_firmb_example=198.51.100.7 FAKE_DNS_turn_moreinlaw_firmb_example=198.51.100.7 \
    IP_ANSWER=198.51.100.7 install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  [[ "$(envv TURN_PUBLIC_IP)" == 198.51.100.7 ]] || fail "TURN_PUBLIC_IP is $(envv TURN_PUBLIC_IP)"
}

test_a_bad_npub_is_asked_again() {
  OUT=$( { printf '%s\n' "moreinlaw.firmb.example" "https://s3.example.invalid" "auto" "KEYID" "SECRETKEY" \
    "npub1short" "$NPUB" "Firm B Law" "" "y"; printf '\n%.0s' {1..5}; } |
    PATH="$T/bin:$PATH" T="$T" MIL_SYSTEMD_DIR="$T/systemd" bash "$T/srv/scripts/standard-setup/install.sh" 2>&1)
  STATUS=$?
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -qi 'not an npub' <<<"$OUT" || fail "no complaint about the bad npub" || return 1
  [[ "$(envv BOOTSTRAP_SUPER_ADMIN_NPUB)" == "$NPUB" ]] || fail "the second answer was not saved"
}

test_a_refused_storage_key_stops_before_anything_is_written() {
  FAKE_KEY_ERROR=InvalidAccessKeyId install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "installed with a refused key" || return 1
  grep -q InvalidAccessKeyId <<<"$OUT" || fail "did not say why: $OUT" || return 1
  [[ ! -e "$T/srv/.env.deploy" ]] || fail "wrote .env.deploy" || return 1
  assert_stop_tail
}

test_bucket_creation_refused_pauses_for_the_host_then_goes_on() {
  FAKE_CREATE_FAIL=1 install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success after the pause, got $STATUS: $OUT" || return 1
  grep -q 'Press Enter' <<<"$OUT" || fail "no pause: $OUT" || return 1
  grep -q "$(envv BACKUP_BUCKET)" <<<"$OUT" || fail "bucket names not listed for the Host" || return 1
  grep -q 'AllowedOrigins' <<<"$OUT" || fail "upload rule not printed" || return 1
  grep -q '^  1\. Create these 5 buckets, private:' <<<"$OUT" || fail "the pause is not numbered steps: $OUT"
}

# A first install names the buckets (they are random); the re-run then finds one broken.
test_a_bucket_that_fails_its_test_file_is_named_and_nothing_starts() {
  install_with "$NPUB"
  local bucket
  bucket=$(envv STORAGE_IDENTITY_BUCKET)
  : >"$T/calls"
  rerun FAKE_PROBE_FAIL="$bucket"
  [[ $STATUS -ne 0 ]] || fail "went on with a broken bucket" || return 1
  grep -q "$bucket" <<<"$OUT" || fail "did not name $bucket: $OUT" || return 1
  ! called '^deploy-roll' || fail "started the app" || return 1
  assert_stop_tail
}

# Its own containers now hold 80 and 443, which must not stop a re-run.
test_a_second_run_reuses_the_settings_and_asks_nothing() {
  install_with "$NPUB"
  local jwt
  jwt=$(envv JWT_SECRET)
  rerun FAKE_LISTEN="tcp LISTEN 0 4096 *:443 *:*"
  [[ $STATUS -eq 0 ]] || fail "re-run failed, $STATUS: $OUT" || return 1
  [[ "$(envv JWT_SECRET)" == "$jwt" ]] || fail "a secret changed on re-run" || return 1
  ! grep -q "Site domain" <<<"$OUT" || fail "asked the questions again"
}

test_refuses_without_root_before_anything() {
  FAKE_UID=1000 install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "ran without root" || return 1
  grep -qi root <<<"$OUT" || fail "$OUT" || return 1
  [[ ! -e "$T/srv/.env.deploy" ]] || fail "wrote .env.deploy" || return 1
  ! grep -q '^  Check: ' <<<"$OUT" || fail "a Check with nothing to check: $OUT" || return 1
  assert_stop_tail
}

test_refuses_an_arm_server() {
  FAKE_ARCH=aarch64 install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "ran on ARM" || return 1
  grep -q x86_64 <<<"$OUT" || fail "$OUT" || return 1
  assert_stop_tail
}

test_refuses_a_port_already_taken_on_a_fresh_server() {
  FAKE_LISTEN="tcp LISTEN 0 511 0.0.0.0:80 0.0.0.0:*" install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "installed over a taken port 80" || return 1
  grep -q 'port 80' <<<"$OUT" || fail "$OUT" || return 1
  assert_stop_tail
}

test_a_firm_name_with_quotes_and_dollars_survives() {
  FIRM="O'Brien & \$mith Law" install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  [[ "$(envv HOST_ORG_NAME)" == "O'Brien & \$mith Law" ]] || fail "name became $(envv HOST_ORG_NAME)" || return 1
  [[ "$(envv HOST_ORG_SLUG)" == o-brien-mith-law ]] || fail "slug $(envv HOST_ORG_SLUG)"
}

test_a_failed_start_says_where_to_look() {
  FAKE_ROLL_EXIT=1 install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "reported success after a failed start" || return 1
  grep -q '80 and 443' <<<"$OUT" || fail "no hint about the web ports: $OUT" || return 1
  grep -qi 'private registry' <<<"$OUT" && grep -q 'sudo docker login' <<<"$OUT" ||
    fail "no hint about private registry sign-in as root: $OUT" || return 1
  assert_stop_tail
}

test_a_new_claim_link_is_refused_once_an_admin_exists() {
  install_with ""
  FAKE_HOSTS=1 run_install --new-claim-link
  [[ $STATUS -ne 0 ]] || fail "made a claim link with an admin present" || return 1
  grep -qi 'admin already' <<<"$OUT" || fail "$OUT" || return 1
  assert_stop_tail
}

test_a_new_claim_link_replaces_the_old_and_restarts_the_backend() {
  install_with ""
  local old
  old=$(envv ADMIN_CLAIM_CODE_SHA256)
  echo v1.2.0 >"$T/srv/.deployed-tag"
  : >"$T/calls"
  run_install --new-claim-link
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  [[ "$(envv ADMIN_CLAIM_CODE_SHA256)" != "$old" ]] || fail "hash unchanged" || return 1
  grep -q 'claim-admin?code=' <<<"$OUT" || fail "no link printed" || return 1
  called 'up -d --no-deps backend' || fail "backend not restarted: $(calls)"
}

test_a_full_install_shows_steps_one_to_nine_in_order() {
  install_with ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  local seen
  seen=$(grep -oE '^\[[0-9]+/9\]' <<<"$OUT" | tr '\n' ' ')
  [[ "$seen" == "[1/9] [2/9] [3/9] [4/9] [5/9] [6/9] [7/9] [8/9] [9/9] " ]] || fail "steps were: $seen" || return 1
  (($(grep -n '^Done\.' <<<"$OUT" | cut -d: -f1) > $(grep -n '^\[9/9\]' <<<"$OUT" | cut -d: -f1))) ||
    fail "Done. is not after step 9: $OUT" || return 1
  grep -q '^\[4/9\] DNS .*✔ moreinlaw.firmb.example and turn.moreinlaw.firmb.example point at 203.0.113.10' <<<"$OUT" ||
    fail "the DNS result is not on its step line: $OUT"
}

test_a_fresh_install_shows_only_the_public_ip_and_backups_on_their_step_line() {
  install_with ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -qE '✔ 203\.0\.113\.10$' <<<"$OUT" || fail "step 3 result is not just the IP: $OUT" || return 1
  grep -qE '^\[8/9\] Backups +✔ nightly to .*-backups$' <<<"$OUT" || fail "step 8 result is not on its line: $OUT" || return 1
  ! grep -q 'Created symlink' <<<"$OUT" || fail "systemd's own message was shown"
}

test_a_backup_timer_that_cannot_start_stops_with_its_error() {
  FAKE_TIMER_FAIL=1 install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "went on without backups" || return 1
  grep -q 'Unit file moreinlaw-backup.timer is masked' <<<"$OUT" || fail "systemd's error not shown: $OUT" || return 1
  grep -q '✖ nightly backups could not be turned on' <<<"$OUT" || fail "no stop line: $OUT" || return 1
  assert_stop_tail
}

test_a_rerun_says_the_answers_were_reused() {
  install_with "$NPUB"
  rerun
  [[ $STATUS -eq 0 ]] || fail "re-run failed, $STATUS: $OUT" || return 1
  grep -qE '^\[2/9\] Setup details .*✔ reused from .*\.env\.deploy' <<<"$OUT" || fail "step 2 does not say reused: $OUT" || return 1
  grep -qE '^\[3/9\] Public IP .*✔ 203\.0\.113\.10 \(saved\)' <<<"$OUT" || fail "step 3 does not say saved: $OUT"
}

test_output_is_plain_when_not_a_terminal() {
  install_with ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  ! grep -qF "$ESC" <<<"$OUT" || fail "colour codes in output that is not a terminal"
}

test_a_terminal_gets_colour() {
  have_pty || return 0
  tty_install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -qF "$ESC[32m✔" <<<"$OUT" || fail "no green mark on a terminal: $OUT"
}

test_no_color_gives_plain_text_on_a_terminal() {
  have_pty || return 0
  tty_install_with "$NPUB" NO_COLOR=1
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -q '✔' <<<"$OUT" || fail "no marks at all: $OUT" || return 1
  ! grep -qF "$ESC" <<<"$OUT" || fail "colour codes despite NO_COLOR"
}

# Colour codes travel along when a Host copies a line, and a pasted link would then be broken.
test_the_claim_link_is_never_coloured() {
  have_pty || return 0
  tty_install_with ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  local line
  line=$(grep 'claim-admin?code=' <<<"$OUT" | head -n 1)
  [[ -n "$line" ]] || fail "no claim link: $OUT" || return 1
  ! grep -qF "$ESC" <<<"$line" || fail "the claim link line is coloured: $line"
}

test_a_stop_before_settings_says_nothing_changed() {
  FAKE_DNS_moreinlaw_firmb_example=198.51.100.7 install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "installed with the domain pointing elsewhere" || return 1
  grep -q 'STOPPED  Nothing was changed on this server\.' <<<"$OUT" || fail "no 'nothing was changed': $OUT"
}

test_a_stop_after_settings_says_they_are_kept() {
  install_with "$NPUB"
  rerun FAKE_PROBE_FAIL="$(envv STORAGE_MEDIA_BUCKET)"
  [[ $STATUS -ne 0 ]] || fail "went on with a broken bucket" || return 1
  grep -q 'STOPPED  Your settings are saved' <<<"$OUT" || fail "does not say the settings are kept: $OUT"
}

# The setup page's run: answers from a file, the page's feed on fd 3 into $T/events, and stdin
# carrying what the page sends (FEED, "go" by default).
answers_file() {
  printf '%s\n' "DOMAIN=${DOMAIN_ANSWER:-moreinlaw.firmb.example}" "ENDPOINT=${ENDPOINT:-https://s3.example.invalid}" \
    "REGION=${REGION_ANSWER:-auto}" "KEY_ID=KEYID" "KEY_SECRET=SECRETKEY" "NPUB=${1-}" "FIRM=${FIRM:-Firm B Law}" \
    "PUBLIC_IP=${IP_ANSWER:-$IP}" "PORTS_CONFIRMED=${PORTS:-yes}" >"$T/answers.env"
}

answers_install_with() {
  answers_file "$1"
  shift
  OUT=$(PATH="$T/bin:$PATH" T="$T" MIL_SYSTEMD_DIR="$T/systemd" bash "$T/srv/scripts/standard-setup/install.sh" \
    --answers "$T/answers.env" "$@" </dev/null 2>&1)
  STATUS=$?
}

web_install_with() {
  answers_file "$1"
  OUT=$(printf '%b' "${FEED-go\n}" | PATH="$T/bin:$PATH" T="$T" MIL_SYSTEMD_DIR="$T/systemd" MIL_WEB=1 MIL_EVENT_FD=3 \
    bash "$T/srv/scripts/standard-setup/install.sh" --answers "$T/answers.env" 2>&1 3>"$T/events")
  STATUS=$?
}

field() { awk -F'\t' -v k="$1" -v n="$2" '$1 == k { print $n; exit }' "$T/events"; }

test_an_answers_file_installs_without_asking() {
  answers_install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -q '^Done\.' <<<"$OUT" || fail "no Done: $OUT" || return 1
  ! grep -qE 'Site domain|Are they open|Public IP \(' <<<"$OUT" || fail "asked a question: $OUT" || return 1
  [[ "$(envv TURN_PUBLIC_IP)" == "$IP" && "$(envv BOOTSTRAP_SUPER_ADMIN_NPUB)" == "$NPUB" ]] || fail "answers not saved" || return 1
  ! called '^curl.*ipify' || fail "looked the public IP up although it was answered"
}

test_a_wrong_answer_stops_and_names_it() {
  DOMAIN_ANSWER="not a domain" answers_install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "installed with a wrong domain" || return 1
  grep -q 'DOMAIN.*is not a domain name' <<<"$OUT" || fail "did not name the answer: $OUT" || return 1
  [[ ! -e "$T/srv/.env.deploy" ]] || fail "wrote .env.deploy" || return 1
  assert_stop_tail
}

test_answers_without_the_ports_confirmed_stop() {
  PORTS=no answers_install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "installed with the ports unconfirmed" || return 1
  grep -q 'ports not confirmed open' <<<"$OUT" || fail "$OUT" || return 1
  ! called 'amazon/aws-cli' || fail "touched storage" || return 1
  assert_stop_tail
}

test_the_setup_page_gets_every_step_on_its_feed() {
  web_install_with ""
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -qx $'step\t1\tServer' "$T/events" || fail "no step 1: $(cat "$T/events")" || return 1
  grep -qx $'ok\tmoreinlaw.firmb.example and turn.moreinlaw.firmb.example point at 203.0.113.10' "$T/events" ||
    fail "no DNS result: $(cat "$T/events")" || return 1
  grep -qx $'handover\thttps://moreinlaw.firmb.example' "$T/events" || fail "no handover: $(cat "$T/events")" || return 1
  local link
  link=$(grep -oE 'https://moreinlaw\.firmb\.example/claim-admin\?code=[0-9A-Z-]+' <<<"$OUT" | head -n 1)
  [[ -n "$link" && "$(field claim 2)" == "$link" ]] || fail "the page's claim link is not the printed one: $(field claim 2) vs $link" || return 1
  [[ "$(field settings 2)" == "$T/srv/.env.deploy" ]] || fail "settings event: $(field settings 2)" || return 1
  grep -q '^\[1/9\] Server' <<<"$OUT" || fail "the terminal lost its steps: $OUT"
}

test_nothing_starts_until_the_setup_page_says_go() {
  FEED="" web_install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "went on without go" || return 1
  ! called '^deploy-roll' || fail "started the app" || return 1
  [[ -f "$T/srv/.env.deploy" ]] || fail "settings not kept" || return 1
  [[ "$(field admin 2)" == "$NPUB" ]] || fail "the admin's npub was not sent: $(cat "$T/events")" || return 1
  [[ "$(field stop 2)" == "the setup page closed before Start" ]] || fail "no stop event: $(cat "$T/events")"
}

test_a_stop_reaches_the_setup_page_with_its_fix() {
  FAKE_DNS_moreinlaw_firmb_example=198.51.100.7 web_install_with "$NPUB"
  [[ $STATUS -ne 0 ]] || fail "installed with the domain pointing elsewhere" || return 1
  [[ "$(field stop 2)" == *198.51.100.7* ]] || fail "what: $(field stop 2)" || return 1
  [[ "$(field stop 3)" == "change its A record"* ]] || fail "fix: $(field stop 3)" || return 1
  [[ "$(field stop 4)" == "getent ahostsv4 moreinlaw.firmb.example" ]] || fail "check: $(field stop 4)" || return 1
  [[ "$(field stop 5)" == "Try again on this page" ]] || fail "then: $(field stop 5)" || return 1
  [[ "$(field stop 6)" == "Nothing was changed on this server." ]] || fail "status: $(field stop 6)"
}

test_buckets_made_by_hand_wait_for_the_setup_page() {
  FAKE_CREATE_FAIL=1 FEED='ready\ngo\n' web_install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  [[ "$(field buckets 2)" == *"$(envv BACKUP_BUCKET)"* ]] || fail "bucket names not sent: $(cat "$T/events")" || return 1
  [[ "$(field buckets 3)" == *AllowedOrigins* ]] || fail "upload rule not sent: $(cat "$T/events")"
}

# The setup page holds 80 and 443 itself while it runs the install.
test_the_setup_page_run_leaves_the_port_check_to_the_page() {
  FAKE_LISTEN="tcp LISTEN 0 511 0.0.0.0:443 0.0.0.0:*" web_install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "the page's own port stopped it: $OUT"
}

test_web_is_refused_while_moreinlaw_runs() {
  install_with "$NPUB"
  FAKE_RUNNING=web run_install --web
  [[ $STATUS -ne 0 ]] || fail "opened the setup page over a running MoreInLaw" || return 1
  grep -q 'already running' <<<"$OUT" || fail "$OUT" || return 1
  assert_stop_tail
}

test_web_checks_the_server_then_opens_the_setup_page() {
  printf '#!/usr/bin/env bash\necho "python $*" >>"$T/calls"\n' >"$T/bin/fakepy"
  chmod +x "$T/bin/fakepy"
  MIL_PYTHON="$T/bin/fakepy" run_install --web
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  called "^python $T/srv/scripts/standard-setup/web/setup_web.py --summary root, x86_64" || fail "page not started: $(calls)" || return 1
  called '--ip 203.0.113.10' || fail "detected IP not passed: $(calls)" || return 1
  ! called 'amazon/aws-cli' || fail "went past the server checks"
}

test_web_without_python_asks_in_the_terminal() {
  MIL_PYTHON=/nonexistent/python3 install_with "$NPUB" --web
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -q 'python3 is not installed' <<<"$OUT" || fail "did not say why: $OUT" || return 1
  grep -q '^Done\.' <<<"$OUT" || fail "no Done: $OUT"
}

# A pty, so the installer sees a person at a keyboard; what it reads still comes from $1.
# ARGS are passed to install.sh.
tty_run() {
  local input="$1"
  shift
  OUT=$(printf '%s' "$input" | env -u NO_COLOR SHELL=/bin/bash TERM=dumb PATH="$T/bin:$PATH" T="$T" MIL_SYSTEMD_DIR="$T/systemd" "$@" \
    script -qec "bash '$T/srv/scripts/standard-setup/install.sh' ${ARGS:-}" /dev/null | tr -d '\r')
  STATUS=$?
}

fake_python() {
  printf '#!/usr/bin/env bash\necho "python $*" >>"$T/calls"\n' >"$T/bin/fakepy"
  chmod +x "$T/bin/fakepy"
}

test_a_first_run_at_a_keyboard_offers_the_browser_by_default() {
  have_pty || return 0
  fake_python
  tty_run $'\n' MIL_PYTHON="$T/bin/fakepy"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -q 'How do you want to set up MoreInLaw?' <<<"$OUT" || fail "no choice offered: $OUT" || return 1
  called "^python $T/srv/scripts/standard-setup/web/setup_web.py" || fail "Enter did not open the setup page: $(calls)"
}

test_choosing_the_terminal_asks_the_questions_here() {
  have_pty || return 0
  fake_python
  tty_run "2"$'\n'"$(answers "$NPUB")"$'\n\n\n\n\n' MIL_PYTHON="$T/bin/fakepy"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  grep -q '^Done\.' <<<"$OUT" || fail "no Done: $OUT" || return 1
  ! called '^python' || fail "opened the setup page although 2 was chosen"
}

test_a_wrong_choice_is_asked_again() {
  have_pty || return 0
  fake_python
  tty_run $'3\n1\n' MIL_PYTHON="$T/bin/fakepy"
  grep -q 'Type 1 for the browser or 2 for the terminal' <<<"$OUT" || fail "no complaint about 3: $OUT" || return 1
  called '^python' || fail "the second answer did not open the setup page: $(calls)"
}

test_piped_answers_are_never_offered_the_choice() {
  install_with "$NPUB"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  ! grep -q 'How do you want' <<<"$OUT" || fail "offered the choice to a pipe: $OUT"
}

test_a_rerun_at_a_keyboard_is_not_offered_the_choice() {
  have_pty || return 0
  install_with "$NPUB"
  fake_python
  tty_run $'y\n\n\n' MIL_PYTHON="$T/bin/fakepy"
  [[ $STATUS -eq 0 ]] || fail "re-run failed, $STATUS: $OUT" || return 1
  ! grep -q 'How do you want' <<<"$OUT" || fail "offered the choice on a re-run: $OUT"
}

test_the_terminal_flag_skips_the_choice() {
  have_pty || return 0
  fake_python
  ARGS=--terminal tty_run "$(answers "$NPUB")"$'\n\n\n\n\n' MIL_PYTHON="$T/bin/fakepy"
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  ! grep -q 'How do you want' <<<"$OUT" || fail "offered the choice despite --terminal: $OUT" || return 1
  grep -q '^Done\.' <<<"$OUT" || fail "no Done: $OUT"
}

test_without_python_a_keyboard_run_says_why_and_asks_here() {
  have_pty || return 0
  tty_run "$(answers "$NPUB")"$'\n\n\n\n\n' MIL_PYTHON=/nonexistent/python3
  [[ $STATUS -eq 0 ]] || fail "expected success, got $STATUS: $OUT" || return 1
  ! grep -q 'How do you want' <<<"$OUT" || fail "offered a browser it cannot start: $OUT" || return 1
  grep -q 'python3 is not installed' <<<"$OUT" || fail "did not say why: $OUT"
}

run_test() {
  local name="$1"
  [[ -z "${FILTER:-}" || "$name" == *"$FILTER"* ]] || return 0
  T="$(mktemp -d "$ROOT_TMP/install-test.XXXXXXXX")"
  export T
  make_fakes
  make_server_dir
  if "$name"; then
    echo "ok   $name"
    PASS=$((PASS + 1))
  else
    echo "FAIL $name"
    FAIL=$((FAIL + 1))
  fi
  rm -rf -- "$T"
}

FILTER="${1:-}"
for name in $(declare -F | awk '{print $3}' | grep '^test_'); do run_test "$name"; done
echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
