#!/usr/bin/env bash
#
# Shows the sound reports a video call writes to the server log, so a cut-out can be traced
# while the call is still running or afterwards. Read-only: it never changes anything on the
# server. Line format and how to read it: webrtc/docs/video/audio-health-logs.md.
#
# Usage:
#   audio-health-logs.sh live   [--room ID] [--server prod|test]          during a call (~1 s behind)
#   audio-health-logs.sh call   ROOM_ID [--since 3h] [--server prod|test] [--from-vm]   after a call
#   audio-health-logs.sh format [--room ID]                               filter stdin (local backend)
#
# Add --raw to any of them to get the server's own lines, names included, unformatted. That form
# is for the local call monitor (scripts/conn-monitor), which needs names to label people; keep it
# off shared screens.
#
# Each server line becomes one short row in local time, with joins and leaves; see the doc for a sample.
# The room ID is the `room` value in the call's address bar. `live` reads the backend
# container directly over IAP, so it works even when the VM's Ops Agent is not shipping logs;
# `call` reads GCP Cloud Logging, which outlives the container's 30 MB of local log files.
#
# Settings (the deploy scripts' names): PROD_VM_NAME (moreinlaw-prod), PROD_VM_ZONE
# (asia-southeast1-b), VM_NAME/VM_ZONE for --server test, GCP_PROJECT (else gcloud's default
# project), BACKEND_CONTAINER (dev6-backend-1).
set -euo pipefail

die() { echo "audio-health-logs: $*" >&2; exit 2; }

# Session-clock lines share the log with the reports, so the 26-minute warning lines up.
PATTERN='\[audio-health\]|\[conn\]|\[chat\]|approaching time limit|time limit reached|\[presence\] (session registered|session unregistered|registration rejected|join refused|reaped stale peer)'
# The request line is the only one that carries a joiner's display name.
RAW_PATTERN="$PATTERN|\\[presence\\] register session request"

# One short line per report, in local time; display names and full session ids are removed
# from every line first, including lines it does not recognise and passes through.
FORMAT_AWK='function short(s,   out, m, pre, id, len, val) {
  out = ""
  while (match(s, /peer_id(=|":)"[^"]*"/)) {
    m = substr(s, RSTART, RLENGTH)
    pre = m; sub(/"[^"]*"$/, "", pre)
    id = m; sub(/^peer_id(=|":)"/, "", id); sub(/"$/, "", id)
    if (id == "" || index(id, "npub1") > 0 || id !~ /^[A-Za-z0-9-]+$/) val = "?"
    else { len = length(id); val = (len > 8 ? substr(id, len - 7) : id) }
    out = out substr(s, 1, RSTART - 1) pre "\"" val "\""
    s = substr(s, RSTART + RLENGTH)
  }
  return out s
}
function clock(ts,   secs) {
  if (ts !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/) return "        "
  secs = substr(ts, 12, 2) * 3600 + substr(ts, 15, 2) * 60 + substr(ts, 18, 2) + off
  secs = (secs % 86400 + 86400) % 86400
  return sprintf("%02d:%02d:%02d", int(secs / 3600), int(secs % 3600 / 60), secs % 60)
}
function calltime(t) { if (t == "") return "      "; sub(/s$/, "", t); return sprintf("t%5s", t) }
function secs1(ms) { return sprintf("%.1fs", ms / 1000) }
function has(k) { return (k in F) && F[k] != "-" && F[k] != "" }
function nonzero(v) { return v !~ /^0(\.0+)?(%|ms)?$/ }
function out(state, mark, who, text,   line) {
  line = sprintf("%s  %s  %s %s  %s", clock($1), calltime(F["t"]), mark, who, text)
  sub(/ +$/, "", line)
  if (tty && state != "") line = C[state] line "\033[0m"
  print line; fflush()
}
function person(role, peer) { return sprintf("%-6s %-8s", role, peer) }
# side is only "owns the room or not"; a second lawyer or a guest shows as client/lawyer, client/guest.
function who() { return (!has("role") || F["role"] == F["side"]) ? F["side"] : F["side"] "/" F["role"] }
function room() { return sprintf("%-15s", "room " (has("room") ? F["room"] : F["room_id"])) }
BEGIN {
  C["red"] = "\033[31m"; C["yellow"] = "\033[33m"; C["bold"] = "\033[1m"; C["dim"] = "\033[2m"
  off = (substr(tz, 1, 1) == "-" ? -1 : 1) * (substr(tz, 2, 2) * 3600 + substr(tz, 4, 2) * 60)
}
{
  # Names and full session ids never reach the screen, whatever the line looks like.
  gsub(/ ?display_name="[^"]*"/, ""); gsub(/,?"display_name":"[^"]*"/, ""); gsub(/ ?display_name=[^ ]*/, "")
  $0 = short($0)
  if ($0 ~ /^\{/) { print; fflush(); next }

  split("", F)
  for (i = 1; i <= NF; i++) if ($i ~ /^[a-z_0-9]+=/) {
    k = $i; sub(/=.*/, "", k); v = $i; sub(/^[^=]*=/, "", v); gsub(/"/, "", v); F[k] = v
  }
  warn = ($0 ~ / WARN /)
  if (has("peer") && has("side")) side[F["peer"]] = who()

  if ($0 ~ /\[audio-health\] SUMMARY/) {
    c = F["call"]; sub(/s$/, "", c); text = "SUMMARY call " c
    if (has("reports")) text = text "  " F["bad_reports"] "/" F["reports"] " bad"
    if (has("mic_cut_total") && F["mic_cut_total"] !~ /^0(\.0)?s/) text = text "  cut " F["mic_cut_total"]
    if (has("network_loss") && F["network_loss"] != "0") text = text "  network loss " F["network_loss"]
    if (has("late_packets") && F["late_packets"] != "0") text = text "  late " F["late_packets"]
    if (has("glitch_no_loss") && F["glitch_no_loss"] != "0") text = text "  glitch " F["glitch_no_loss"]
    if (has("send_loss") && F["send_loss"] != "0") text = text "  send loss " F["send_loss"]
    if (has("worst")) text = text "  worst " F["worst"]
    if (has("nc") && F["nc"] == "off") text = text "  nc off"
    out("bold", "■", person(who(), F["peer"]), text); next
  }
  if ($0 ~ /\[audio-health\] EVENT/ && has("event")) {
    text = F["event"]
    for (k in F) if (k !~ /^(t|room|side|role|peer|event)$/) text = text "  " (k == "gap_ms" ? "gap " secs1(F[k]) : k " " F[k])
    out(warn ? "red" : "", "!", person(who(), F["peer"]), text); next
  }
  if ($0 ~ /\[audio-health\] / && has("mic")) {
    bad = warn || F["mic"] != "ok" || (has("hearing") && F["hearing"] != "ok") || (has("sending") && F["sending"] != "ok")
    text = "mic " (F["mic"] == "cut" ? "CUT" : F["mic"])
    if (has("mic_cut") && F["mic_cut"] !~ /^0(ms)?\//) { split(F["mic_cut"], mc, "/"); text = text " " secs1(mc[1]) "/" mc[2] }
    if (F["mic"] == "cut" && has("mic_quiet_p10")) text = text "  quiet " F["mic_quiet_p10"]
    if (has("other")) text = text "  hears " F["other"] " " F["hearing"]
    if (has("sending") && F["sending"] != "ok") text = text "  sends " F["sending"]
    net = ""
    if (has("loss") && nonzero(F["loss"])) net = net " loss " F["loss"]
    if (has("uplink_loss") && nonzero(F["uplink_loss"])) net = net " uplink " F["uplink_loss"]
    if (has("concealed") && nonzero(F["concealed"])) net = net " concealed " F["concealed"]
    if (has("concealed_audible") && nonzero(F["concealed_audible"])) net = net " audible " F["concealed_audible"]
    if (has("late") && nonzero(F["late"])) net = net " late " F["late"]
    # Jitter is never quite zero; it only earns the width when it is the reason.
    if (has("jitter") && F["hearing"] == "late-packets") net = net " jitter " F["jitter"]
    if (has("glitch") && nonzero(F["glitch"])) net = net " glitch " F["glitch"]
    if (has("rtt")) net = net " rtt " F["rtt"]
    # direct is the normal path; only a relayed call is worth the width.
    if (F["path"] == "relay") net = net " relay"
    if (net != "") text = text " " net
    set = ""
    if (F["nc"] == "off") set = set " nc off"
    if (F["eq"] == "off") set = set " eq off"
    if (F["share"] == "on") set = set " share on"
    if (F["muted"] == "on") set = set " muted"
    if (set != "") text = text " " set
    if (has("trigger") && F["trigger"] != "periodic") text = text "  (" F["trigger"] ")"
    if (has("browser") && browser[F["peer"]] != F["browser"]) { browser[F["peer"]] = F["browser"]; text = text "  " F["browser"] }
    yellow = F["path"] == "relay" || (has("loss") && nonzero(F["loss"]))
    out(bad ? "red" : (yellow ? "yellow" : "dim"), bad ? "✖" : "·", person(who(), F["peer"]), text); next
  }
  if ($0 ~ /\[presence\] session registered/) {
    p = F["peer_id"]; role = (p in side) ? side[p] : (F["is_admin"] == "true" ? "lawyer" : "client")
    if (F["is_new_peer"] == "false") out("dim", "▶", person(role, p), "reconnected"); else out("bold", "▶", person(role, p), "joined")
    next
  }
  if ($0 ~ /\[presence\] session unregistered/) {
    p = F["peer_id"]; role = (p in side) ? side[p] : (F["was_host"] == "true" ? "lawyer" : (F["was_host"] == "false" ? "client" : "?"))
    out("bold", "◀", person(role, p), "left"); next
  }
  if ($0 ~ /\[presence\] registration rejected: room full/) { out("red", "✖", room(), "room full: " F["peer_id"] " turned away"); next }
  if ($0 ~ /\[presence\] join refused/) { out("red", "✖", room(), "join refused, never admitted: " F["peer_id"]); next }
  if ($0 ~ /\[presence\] reaped stale peer/) { out("red", "✖", room(), "stale peer removed: " F["peer_id"]); next }
  if ($0 ~ /approaching time limit/) { out("yellow", "⏱", room(), "time limit approaching"); next }
  if ($0 ~ /time limit reached/) { out("yellow", "⏱", room(), "time limit reached"); next }
  print; fflush()
}'

# gcloud's IAP tunnel notices, which say nothing about the call. Real errors still pass.
TUNNEL_NOISE='^[[:space:]]*$|^WARNING:[[:space:]]*$|NumPy|increasing_the_tcp_upload_bandwidth|Pseudo-terminal will not be allocated|Permanently added .* to the list of known hosts'

format() {
  local room="${1:-}" raw="${2:-0}" tty=0 awk=(awk) pattern="$PATTERN"
  [[ "$raw" == 1 ]] && pattern="$RAW_PATTERN"
  [[ -t 1 ]] && tty=1
  # mawk buffers a pipe in large blocks, so live lines would arrive in bursts without this.
  awk -W version </dev/null 2>/dev/null | grep -q mawk && awk=(awk -W interactive)
  grep --line-buffered -E "$pattern" | {
    # room=22 (our lines), room_id="22" (compact format), "room_id":"22" (LOG_FORMAT=json).
    if [[ -n "$room" ]]; then grep --line-buffered -E "room(_id)?\"?[=:] ?\"?${room}([^0-9A-Za-z_-]|$)"; else cat; fi
  } | if [[ "$raw" == 1 ]]; then cat; else "${awk[@]}" -v tty="$tty" -v tz="$(date +%z)" "$FORMAT_AWK"; fi
}

target() {
  case "$1" in
    prod) VM="${PROD_VM_NAME:-moreinlaw-prod}"; ZONE="${PROD_VM_ZONE:-asia-southeast1-b}" ;;
    test) VM="${VM_NAME:-autodrafter-video-test}"; ZONE="${VM_ZONE:-us-west1-b}" ;;
    *) die "--server must be prod or test, not '$1'" ;;
  esac
  PROJECT="${GCP_PROJECT:-$(gcloud config get-value project 2>/dev/null || true)}"
  [[ -n "$PROJECT" ]] || die "no GCP project: set GCP_PROJECT or run 'gcloud config set project <id>'"
  CONTAINER="${BACKEND_CONTAINER:-dev6-backend-1}"
}

# Tries plain docker, then passwordless sudo; says which permission is missing if neither works.
remote_logs() {
  local args="$1"
  local cmd="docker logs $args $CONTAINER 2>&1 || sudo -n docker logs $args $CONTAINER 2>&1 || { echo 'audio-health-logs: cannot read $CONTAINER: this account needs the docker group or passwordless sudo on the VM' >&2; exit 3; }"
  gcloud compute ssh "$VM" --project="$PROJECT" --zone="$ZONE" --tunnel-through-iap --quiet -- "$cmd" \
    2> >(tr -d '\r' | grep -v -E "$TUNNEL_NOISE" >&2)
}

cmd="${1:-}"
[[ -n "$cmd" ]] || die "usage: $0 live|call|format (see the header of this script)"
shift

ROOM=""; SERVER="prod"; SINCE="3h"; FROM_VM=0; RAW=0
if [[ "$cmd" == "call" ]]; then
  [[ $# -gt 0 && "$1" != --* ]] || die "call needs a room id: $0 call ROOM_ID"
  ROOM="$1"; shift
fi
while [[ $# -gt 0 ]]; do
  case "$1" in
    --room) ROOM="${2:?--room needs a value}"; shift 2 ;;
    --server) SERVER="${2:?--server needs prod or test}"; shift 2 ;;
    --since) SINCE="${2:?--since needs a duration like 3h}"; shift 2 ;;
    --from-vm) FROM_VM=1; shift ;;
    --raw) RAW=1; shift ;;
    *) die "unknown option '$1'" ;;
  esac
done
[[ -z "$ROOM" || "$ROOM" =~ ^[A-Za-z0-9_-]+$ ]] || die "room id must be letters, digits, - or _"
[[ "$SINCE" =~ ^[0-9]+[smhd]$ ]] || die "--since must look like 30m, 3h or 2d"

case "$cmd" in
  format)
    format "$ROOM" "$RAW"
    ;;
  live)
    target "$SERVER"
    echo "audio-health-logs: following $CONTAINER on $VM${ROOM:+ for room $ROOM} (Ctrl-C to stop)" >&2
    remote_logs "-f --since 2m" | format "$ROOM" "$RAW"
    ;;
  call)
    target "$SERVER"
    if [[ "$FROM_VM" == 1 ]]; then
      remote_logs "--since $SINCE" | format "$ROOM" "$RAW"
      exit 0
    fi
    # Room is filtered locally by format: the session-clock and presence lines spell it room_id.
    filter="resource.type=\"gce_instance\" AND (jsonPayload.message:\"[audio-health]\" OR jsonPayload.message:\"[conn]\" OR jsonPayload.message:\"[chat]\" OR jsonPayload.message:\"time limit\" OR jsonPayload.message:\"[presence]\")"
    out="$(gcloud logging read "$filter" --project="$PROJECT" --freshness="$SINCE" --order=asc \
      --format='value(jsonPayload.message)' 2>&1)" || die "gcloud logging read failed: $out"
    if [[ -z "$out" ]]; then
      echo "audio-health-logs: nothing in Cloud Logging for room $ROOM in the last $SINCE." >&2
      echo "  Is the Ops Agent shipping $VM's logs? Try: $0 call $ROOM --from-vm --since $SINCE" >&2
      exit 1
    fi
    printf '%s\n' "$out" | format "$ROOM" "$RAW"
    ;;
  *)
    die "unknown command '$cmd': use live, call or format"
    ;;
esac
