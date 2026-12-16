#!/usr/bin/env bash
#
# Offline tests for audio-health-logs.sh. gcloud is a fake on PATH that logs every call to
# $T/calls and prints canned log lines, so nothing reaches Google Cloud or a VM.
#
# Usage:
#   bash webrtc/scripts/tests/audio-health-logs.test.sh [name-filter]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../audio-health-logs.sh"
PASS=0
FAIL=0

# Records the failure, so a check that fails before a test's last line still fails the test.
fail() { echo "    $*"; : >"$T/failed"; return 1; }
calls() { cat "$T/calls" 2>/dev/null; }
called() { calls | grep -q -- "$1"; }

SAMPLE=$'2026-11-23T08:00:01Z  INFO [audio-health] t=12m00s room=22 side=client peer=9c1e77ab mic=ok hearing=ok\n2026-11-23T08:00:02Z  WARN [audio-health] t=26m10s room=22 side=lawyer peer=1a2b3c4d mic=cut hearing=ok\n2026-11-23T08:00:03Z  INFO [audio-health] t=1m00s room=220 side=client peer=x mic=ok\n2026-11-23T08:00:04Z  INFO room_id="22" [session] approaching time limit\n2026-11-23T08:00:05Z  INFO [ws] received text message\n2026-11-23T08:00:06Z  INFO [audio-health] SUMMARY room=22 side=lawyer peer=1a2b3c4d'

make_fakes() {
  mkdir -p "$T/bin"
  cat >"$T/bin/gcloud" <<'EOF'
#!/usr/bin/env bash
echo "gcloud $*" >>"$T/calls"
case "$1 $2" in
  "config get-value") echo "${FAKE_DEFAULT_PROJECT:-}" ;;
  "compute ssh") [[ -z "${FAKE_STDERR:-}" ]] || printf '%s\n' "$FAKE_STDERR" >&2; printf '%s\n' "$FAKE_LINES" ;;
  "logging read") [[ -n "${FAKE_EMPTY:-}" ]] || printf '%s\n' "$FAKE_LINES" ;;
esac
exit 0
EOF
  chmod +x "$T/bin/gcloud"
}

run() {
  T="$(mktemp -d)"
  export T PATH="$T/bin:$PATH" FAKE_LINES="$SAMPLE" GCP_PROJECT="proj-test"
  unset PROD_VM_NAME PROD_VM_ZONE VM_NAME VM_ZONE FAKE_EMPTY FAKE_DEFAULT_PROJECT FAKE_STDERR
  make_fakes
}

t_format_keeps_audio_and_session_clock_lines_drops_the_rest() {
  local out; out="$(printf '%s\n' "$SAMPLE" | bash "$SCRIPT" format)"
  [[ "$(wc -l <<<"$out")" -eq 5 ]] || fail "expected 5 lines, got: $out"
  ! grep -q "received text message" <<<"$out" || fail "kept an unrelated line"
}

t_format_room_filter_keeps_only_that_room() {
  local out; out="$(printf '%s\n' "$SAMPLE" | bash "$SCRIPT" format --room 22)"
  ! grep -q "room=220" <<<"$out" || fail "room 220 leaked into room 22"
  grep -q 'time limit approaching' <<<"$out" || fail "dropped the session-clock line"
  [[ "$(wc -l <<<"$out")" -eq 4 ]] || fail "expected 4 lines, got: $out"
}

t_format_colours_warn_and_summary_only_on_a_tty() {
  local out; out="$(printf '%s\n' "$SAMPLE" | bash "$SCRIPT" format)"
  ! grep -q $'\e\[' <<<"$out" || fail "colour codes written to a pipe"
  command -v script >/dev/null || return 0
  out="$(printf '%s\n' "$SAMPLE" | script -qc "bash $SCRIPT format" /dev/null)"
  grep -q $'\e\[31m.*mic CUT' <<<"$out" || fail "WARN line not red on a tty"
  grep -q $'\e\[1m.*SUMMARY' <<<"$out" || fail "SUMMARY line not bold on a tty"
}

PEER_A="22-17-0000-1111-2222-3333-4444b0aa1111"
PEER_B="22-17-0000-1111-2222-3333-44449c1e77ab"
REPORT_EMPTY='2026-11-25T03:04:31.635563Z  INFO [audio-health] t=9m59s room=22 side=lawyer peer=b0aa1111 other=- mic=ok hearing=- | - | mic_cut=- mic_quiet_p10=- | nc=on eq=on share=off muted=off browser=firefox trigger=periodic period=60s'
REPORT_FULL='2026-11-25T03:08:31.000000Z  INFO [audio-health] t=13m59s room=22 side=lawyer peer=b0aa1111 other=9c1e77ab mic=ok hearing=ok | loss=0.0% uplink_loss=0.0% concealed=0.3% rtt=40ms glitch=0ms path=direct | mic_cut=- mic_speech=31s mic_quiet_p10=-58dB | nc=on eq=on share=on muted=off browser=firefox trigger=periodic period=60s'
REPORT_CUT='2026-11-25T03:09:04.000000Z  WARN [audio-health] t=14m32s room=22 side=lawyer peer=b0aa1111 other=- mic=cut hearing=- | - | mic_cut=2350ms/14 mic_speech=31s mic_quiet_p10=-58dB | nc=on eq=on share=off muted=off browser=firefox trigger=dropout period=12s'
EVENT_MUTED='2026-11-25T03:09:04.000000Z  WARN [audio-health] EVENT t=14m32s room=22 side=lawyer peer=b0aa1111 event=mic-track-muted'
EVENT_UNMUTED='2026-11-25T03:09:09.000000Z  INFO [audio-health] EVENT t=14m37s room=22 side=lawyer peer=b0aa1111 event=mic-track-unmuted gap_ms=5100'
JOIN_LAWYER="2026-11-25T03:02:14.000000Z  INFO [presence] session registered peer_id=\"$PEER_A\" room_id=\"22\" user_count=1 is_new_peer=true is_admin=true"
JOIN_CLIENT="2026-11-25T03:07:02.000000Z  INFO [presence] session registered peer_id=\"$PEER_B\" room_id=\"22\" user_count=2 is_new_peer=true is_admin=true"
REPORT_CLIENT='2026-11-25T03:08:32.000000Z  INFO [audio-health] t=1m30s room=22 side=client peer=9c1e77ab other=b0aa1111 mic=ok hearing=ok | loss=0.0% rtt=42ms path=direct | mic_cut=- mic_quiet_p10=- | nc=on eq=on share=off muted=off browser=firefox trigger=periodic period=60s'
LEAVE_CLIENT="2026-11-25T03:10:20.000000Z  INFO [presence] session unregistered peer_id=\"$PEER_B\" room_id=\"22\" display_name=\"Atty Juan Cruz\" user_count=1 was_host=false"
SUMMARY_LINE='2026-11-25T03:10:20.000000Z  INFO [audio-health] SUMMARY room=22 side=client peer=9c1e77ab call=48m12s | reports=48 bad_reports=6 | mic_cut_total=19.4s/97 network_loss=0 glitch_no_loss=0 | warn_events=mic-track-muted:2 dropped_events=0 | worst=t26m(mic) | nc=on'
TIME_WARN='2026-11-25T03:20:00.000000Z  INFO [session] approaching time limit — warning participants room_id="22"'
TIME_END='2026-11-25T03:21:00.000000Z  INFO [session] time limit reached — ending session room_id="22"'
ROOM_FULL="2026-11-25T03:21:00.000000Z  WARN [presence] registration rejected: room full peer_id=\"22-17-aaaa-7b1d8004\" room_id=\"22\""
JOIN_REFUSED="2026-11-25T03:21:01.000000Z  WARN [presence] join refused: socket was never admitted peer_id=\"22-17-aaaa-7b1d8004\" room_id=\"22\" user_id=41"
REAPED="2026-11-25T03:21:02.000000Z  WARN [presence] reaped stale peer with a closed socket peer_id=\"22-17-aaaa-7b1d8004\" room_id=\"22\""
FULL_SAMPLE="$(printf '%s\n' "$JOIN_LAWYER" "$REPORT_EMPTY" "$JOIN_CLIENT" "$REPORT_FULL" "$REPORT_CLIENT" "$REPORT_CUT" "$EVENT_MUTED" "$EVENT_UNMUTED" "$LEAVE_CLIENT" "$SUMMARY_LINE" "$TIME_WARN" "$TIME_END" "$ROOM_FULL" "$JOIN_REFUSED" "$REAPED")"

fmt() { printf '%s\n' "$@" | TZ=Asia/Manila bash "$SCRIPT" format; }

t_format_report_line_drops_empty_fields() {
  local out; out="$(fmt "$REPORT_EMPTY")"
  grep -q "mic ok" <<<"$out" || fail "no mic verdict: $out"
  ! grep -qE '=-| - |eq|share|period|hearing' <<<"$out" || fail "kept empty or default fields: $out"
  grep -q "firefox" <<<"$out" || fail "dropped the browser: $out"
}

t_format_report_shows_what_was_heard_and_unusual_settings() {
  local out; out="$(fmt "$REPORT_FULL")"
  grep -q "hears 9c1e77ab ok" <<<"$out" || fail "$out"
  grep -q "rtt 40ms" <<<"$out" && grep -q "concealed 0.3%" <<<"$out" || fail "$out"
  ! grep -q "direct" <<<"$out" || fail "printed the normal path: $out"
  grep -q "relay" <<<"$(fmt "${REPORT_FULL/path=direct/path=relay}")" || fail "hid a relayed call"
  grep -q "share on" <<<"$out" || fail "unusual setting hidden: $out"
  ! grep -qE "glitch|uplink|loss 0.0%" <<<"$out" || fail "kept zero values: $out"
}

t_format_lines_fit_in_100_columns() {
  local out; out="$(fmt "$FULL_SAMPLE")"
  local long="" line
  while IFS= read -r line; do
    (( $(LC_ALL=C.UTF-8 bash -c 'printf %s "${#1}"' _ "$line") > 100 )) && long+="$line"$'\n'
  done <<<"$out"
  [[ -z "$long" ]] || fail "over 100 columns: $long"
}

t_format_shows_local_time() {
  local out; out="$(fmt "$REPORT_EMPTY")"
  [[ "$out" == "11:04:31 "* ]] || fail "expected Manila time 11:04:31 first: $out"
  ! grep -q "2026-11-25T" <<<"$out" || fail "kept the raw timestamp: $out"
}

t_format_join_and_leave_show_role_and_short_peer() {
  local out; out="$(fmt "$JOIN_LAWYER" "$LEAVE_CLIENT")"
  grep -qE "▶ lawyer +b0aa1111 +joined" <<<"$out" || fail "$out"
  grep -qE "◀ client +9c1e77ab +left" <<<"$out" || fail "$out"
}

t_format_report_side_overrides_is_admin() {
  local out; out="$(fmt "$JOIN_CLIENT" "$REPORT_CLIENT" "$LEAVE_CLIENT")"
  grep -qE "▶ lawyer +9c1e77ab" <<<"$out" || fail "join should trust is_admin before any report: $out"
  grep -qE "◀ client +9c1e77ab" <<<"$out" || fail "leave should use the reported side: $out"
}

t_format_never_prints_display_name() {
  local odd="2026-11-25T03:10:21Z  INFO [presence] session unregistered with a new shape peer_id=\"$PEER_B\" display_name=\"Atty Juan Cruz\" room_id=\"22\""
  local json="{\"level\":\"INFO\",\"fields\":{\"message\":\"[presence] session unregistered\",\"peer_id\":\"$PEER_B\",\"display_name\":\"Atty Juan Cruz\",\"room_id\":\"22\"}}"
  local out; out="$(fmt "$LEAVE_CLIENT" "$odd" "$json")"
  [[ "$(wc -l <<<"$out")" -eq 3 ]] || fail "expected 3 lines: $out"
  ! grep -q "Juan" <<<"$out" || fail "printed a name: $out"
  ! grep -q "$PEER_B" <<<"$out" || fail "printed a full session id: $out"
}

t_format_refusals_are_errors() {
  local out; out="$(fmt "$ROOM_FULL" "$JOIN_REFUSED" "$REAPED")"
  [[ "$(grep -c "✖.*7b1d8004" <<<"$out")" -eq 3 ]] || fail "$out"
  grep -q "room full" <<<"$out" && grep -q "never admitted" <<<"$out" && grep -q "stale" <<<"$out" || fail "$out"
  ! grep -q "user_id\|41" <<<"$out" || fail "printed the user id: $out"
}

t_format_time_limit_lines() {
  local out; out="$(fmt "$TIME_WARN" "$TIME_END")"
  grep -qE "⏱ room 22 +time limit approaching" <<<"$out" || fail "$out"
  grep -qE "⏱ room 22 +time limit reached" <<<"$out" || fail "$out"
}

t_format_events_and_summary() {
  local out; out="$(fmt "$EVENT_MUTED" "$EVENT_UNMUTED" "$SUMMARY_LINE")"
  grep -qE "! lawyer +b0aa1111 +mic-track-muted" <<<"$out" || fail "$out"
  grep -q "mic-track-unmuted  gap 5.1s" <<<"$out" || fail "$out"
  grep -qE "■ client +9c1e77ab +SUMMARY call 48m12" <<<"$out" || fail "$out"
  grep -q "worst t26m(mic)" <<<"$out" || fail "$out"
}

t_format_reregistration_says_reconnected_and_zero_cut_is_hidden() {
  local again="${JOIN_LAWYER/is_new_peer=true/is_new_peer=false}"
  local zero="${REPORT_EMPTY/mic_cut=-/mic_cut=0ms\/0}"
  local out; out="$(fmt "$JOIN_LAWYER" "$again" "$zero")"
  [[ "$(grep -c "joined" <<<"$out")" -eq 1 ]] || fail "$out"
  grep -qE "▶ lawyer +b0aa1111 +reconnected" <<<"$out" || fail "$out"
  ! grep -q "0.0s/0" <<<"$out" || fail "printed an empty cut: $out"
}

t_format_unknown_line_passes_through() {
  local odd='2026-11-25T03:00:00Z  INFO [audio-health] something new room=22 shape=unexpected'
  local out; out="$(fmt "$odd")"
  [[ "$out" == "$odd" ]] || fail "changed an unknown line: $out"
}

t_live_hides_tunnel_notices_keeps_errors() {
  local err
  err="$(FAKE_STDERR=$'WARNING: \n\nTo increase the performance of the tunnel, consider installing NumPy. For instructions,\nplease see https://cloud.google.com/iap/docs/using-tcp-forwarding#increasing_the_tcp_upload_bandwidth\n\nPseudo-terminal will not be allocated because stdin is not a terminal.\r\nWarning: Permanently added \'compute.1\' (ED25519) to the list of known hosts.\r\nERROR: boom' \
    bash "$SCRIPT" live 2>&1 >/dev/null)"
  grep -q "ERROR: boom" <<<"$err" || fail "hid a real error: $err"
  ! grep -qE "NumPy|Pseudo-terminal|Permanently added|^WARNING" <<<"$err" || fail "kept tunnel chatter: $err"
}

t_call_query_includes_presence() {
  bash "$SCRIPT" call 22 >/dev/null 2>&1
  called 'logging read .*\[presence\]' || fail "$(calls)"
}

t_live_defaults_to_moreinlaw_prod_asia_southeast1_b_over_iap() {
  bash "$SCRIPT" live >/dev/null 2>&1
  called "gcloud compute ssh moreinlaw-prod --project=proj-test --zone=asia-southeast1-b --tunnel-through-iap" || fail "$(calls)"
  called "docker logs -f --since 2m dev6-backend-1" || fail "$(calls)"
}

t_live_honours_PROD_VM_NAME_and_PROD_VM_ZONE() {
  PROD_VM_NAME=other-vm PROD_VM_ZONE=europe-west1-b bash "$SCRIPT" live >/dev/null 2>&1
  called "compute ssh other-vm .*--zone=europe-west1-b" || fail "$(calls)"
}

t_live_server_test_uses_VM_NAME_and_VM_ZONE() {
  VM_NAME=test-vm VM_ZONE=us-west1-b bash "$SCRIPT" live --server test >/dev/null 2>&1
  called "compute ssh test-vm .*--zone=us-west1-b" || fail "$(calls)"
  ! called "moreinlaw-prod" || fail "reached production: $(calls)"
}

t_call_reads_cloud_logging_for_the_room_oldest_first() {
  local out; out="$(bash "$SCRIPT" call 22 --since 2h 2>&1)"
  called "gcloud logging read .*\[audio-health\]" || fail "$(calls)"
  called "--freshness=2h" || fail "$(calls)"
  called "--order=asc" || fail "$(calls)"
  grep -q "mic CUT" <<<"$out" || fail "no lines shown: $out"
  ! grep -q "room=220" <<<"$out" || fail "other room shown"
}

t_call_with_no_results_says_so_and_names_from_vm() {
  local out code
  out="$(FAKE_EMPTY=1 bash "$SCRIPT" call 22 2>&1)"; code=$?
  [[ $code -eq 1 ]] || fail "exit $code"
  grep -q -- "--from-vm" <<<"$out" || fail "did not suggest --from-vm: $out"
}

t_fails_clearly_without_any_project() {
  local out code
  out="$(GCP_PROJECT= bash "$SCRIPT" live 2>&1)"; code=$?
  [[ $code -eq 2 ]] || fail "exit $code"
  grep -q "no GCP project" <<<"$out" || fail "$out"
  ! called "compute ssh" || fail "tried to connect anyway"
}

t_rejects_a_room_id_with_shell_characters() {
  local code
  bash "$SCRIPT" call '22;rm' >/dev/null 2>&1; code=$?
  [[ $code -eq 2 ]] || fail "exit $code"
  ! called "logging read" || fail "ran a query with it"
}

REGISTER_REQ="2026-11-25T03:07:01.000000Z  INFO [presence] register session request peer_id=\"$PEER_B\" room_id=\"22\" display_name=\"Atty Juan Cruz\""
CONN_LINE='2026-11-25T03:08:40.000000Z  WARN [conn] t=1m38s room=22 side=client peer=9c1e77ab browser=chrome/131 signaling=open turn=yes trigger=change | other=b0aa1111 state=connecting ice=checking path=- verdict=connecting pair=- cand=h1s1p0r1m0/- audio=none video=none vcodec=- vdec=- dials=1 offer=ours'
OTHER_ROOM_CONN='2026-11-25T03:08:41.000000Z  INFO [conn] t=0m05s room=220 side=client peer=x browser=chrome/131 signaling=open turn=yes trigger=change | other=-'
CHAT_LINE='2026-11-25T03:08:43.000000Z  WARN [chat] t=1m41s room=22 side=lawyer role=lawyer peer=b0aa1111 clock=-243s signer=ok relays=ok trigger=change | other=9c1e77ab stage=awaiting-invite verdict=awaiting-invite for=247s err=- kp=3 welcome=0 stale=no stale_invites=2 ghosts=0'

t_raw_keeps_display_name_and_full_peer_id() {
  local out; out="$(printf '%s\n' "$REGISTER_REQ" "$LEAVE_CLIENT" | bash "$SCRIPT" format --raw)"
  [[ "$out" == "$(printf '%s\n' "$REGISTER_REQ" "$LEAVE_CLIENT")" ]] || fail "lines changed: $out"
}

t_raw_includes_register_request_and_conn_only_plain_drops_request() {
  local raw plain
  raw="$(printf '%s\n' "$REGISTER_REQ" "$CONN_LINE" "2026-11-25T03:08:42Z  INFO [ws] received text message" | bash "$SCRIPT" format --raw)"
  [[ "$(wc -l <<<"$raw")" -eq 2 ]] || fail "expected the request and the conn line: $raw"
  grep -q "register session request" <<<"$raw" || fail "dropped the request: $raw"
  plain="$(printf '%s\n' "$REGISTER_REQ" | bash "$SCRIPT" format)"
  [[ -z "$plain" ]] || fail "plain output now shows the request line: $plain"
}

t_raw_room_filter_keeps_only_that_room() {
  local out; out="$(printf '%s\n' "$CONN_LINE" "$OTHER_ROOM_CONN" "$REGISTER_REQ" | bash "$SCRIPT" format --raw --room 22)"
  ! grep -q "room=220" <<<"$out" || fail "room 220 leaked: $out"
  [[ "$(wc -l <<<"$out")" -eq 2 ]] || fail "expected 2 lines: $out"
}

t_raw_live_passes_lines_through_unformatted() {
  local out; out="$(FAKE_LINES="$(printf '%s\n' "$REGISTER_REQ" "$CONN_LINE")" bash "$SCRIPT" live --raw 2>/dev/null)"
  grep -qF "$REGISTER_REQ" <<<"$out" || fail "request line changed or missing: $out"
  grep -qF "$CONN_LINE" <<<"$out" || fail "conn line changed or missing: $out"
}

t_raw_call_passes_lines_through_unformatted() {
  local out; out="$(FAKE_LINES="$(printf '%s\n' "$REGISTER_REQ" "$CONN_LINE" "$OTHER_ROOM_CONN")" bash "$SCRIPT" call 22 --raw 2>/dev/null)"
  grep -qF "$REGISTER_REQ" <<<"$out" || fail "name or timestamp lost: $out"
  grep -qF "$CONN_LINE" <<<"$out" || fail "conn line changed: $out"
  ! grep -q "room=220" <<<"$out" || fail "other room shown: $out"
  called "logging read .*\[presence\]" || fail "query changed: $(calls)"
  called "--format=value(jsonPayload.message)" || fail "asked gcloud for another format: $(calls)"
}

t_raw_live_and_call_keep_chat_lines() {
  local out; out="$(FAKE_LINES="$(printf '%s\n' "$CHAT_LINE" "$CONN_LINE")" bash "$SCRIPT" live --raw 2>/dev/null)"
  grep -qF "$CHAT_LINE" <<<"$out" || fail "chat line changed or missing: $out"
  out="$(FAKE_LINES="$(printf '%s\n' "$CHAT_LINE")" bash "$SCRIPT" call 22 --raw 2>/dev/null)"
  grep -qF "$CHAT_LINE" <<<"$out" || fail "chat line dropped from the call: $out"
  called 'jsonPayload.message:\"\[chat\]\"' || fail "query does not ask for chat lines: $(calls)"
}

t_default_output_still_strips_names() {
  local out; out="$(fmt "$REGISTER_REQ" "$LEAVE_CLIENT")"
  ! grep -q "Juan" <<<"$out" || fail "printed a name: $out"
}

for t in $(declare -F | awk '{print $3}' | grep '^t_' | grep -- "${1:-}"); do
  run
  if out="$($t 2>&1)" && [[ ! -e "$T/failed" ]]; then
    PASS=$((PASS + 1)); echo "ok   ${t#t_}"
  else
    FAIL=$((FAIL + 1)); echo "FAIL ${t#t_}"; echo "$out"
  fi
  rm -rf "$T"
done
echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
