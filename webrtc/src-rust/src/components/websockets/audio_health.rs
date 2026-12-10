//! Turns each call participant's minute-by-minute sound report into one plain log line, so
//! "the audio kept cutting out" can be traced to a cause afterwards. This runs during every
//! video call, without anyone in it doing anything; when it goes wrong the reports are
//! missing from the server log or unreadable.
//!
//! The browser sends numbers; this module decides how they read. Formatting lives here, not
//! in the browser, so the log format is defined and tested in one place and no free text a
//! browser sends ever reaches the log: every string is checked against a short pattern.

use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::time::{Duration, Instant};

/// Generous for 8 peers plus a full minute of events (about 3 KB); anything larger is not
/// from our client.
pub const MAX_REPORT_BYTES: usize = 8 * 1024;
pub const MAX_PEERS: usize = 8;
/// The browser caps events at 20 a minute and sends at least once a minute.
pub const MAX_EVENTS: usize = 40;
/// The browser already keeps 10 s between reports; this protects the log from a client that
/// does not.
pub const MIN_REPORT_GAP: Duration = Duration::from_secs(5);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioHealth {
    pub trigger: String,
    #[serde(default)]
    pub period_sec: u32,
    pub nc: bool,
    pub voice_eq: bool,
    pub sharing_screen: bool,
    #[serde(default)]
    pub self_muted: bool,
    pub browser: String,
    #[serde(default)]
    pub peers: Vec<PeerReport>,
    pub mic: Option<MicReport>,
    #[serde(default)]
    pub events: Vec<EventReport>,
    #[serde(default)]
    pub dropped_events: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReport {
    pub p: String,
    #[serde(default)]
    pub dropouts: BTreeMap<String, u32>,
    pub worst_concealed_pct: f64,
    /// Optional, like the two after `playout_synth_ms`: a tab loaded before they existed
    /// leaves them out, and its line says `-` rather than a zero it never measured.
    #[serde(default)]
    pub worst_audible_concealed_pct: Option<f64>,
    pub in_loss_pct: f64,
    pub remote_loss_pct: f64,
    pub rtt_ms: f64,
    #[serde(default)]
    pub playout_synth_ms: f64,
    #[serde(default)]
    pub jitter_ms: Option<f64>,
    #[serde(default)]
    pub late_pct: Option<f64>,
    pub path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MicReport {
    pub cuts: u32,
    pub cut_ms: u64,
    pub speech_ms: u64,
    pub raw_p10_db: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub struct EventReport {
    /// ms since this participant joined, by the browser's clock.
    pub t: u64,
    pub e: String,
    pub p: Option<String>,
    pub d: Option<BTreeMap<String, Value>>,
}

/// Who wrote the line. Everything here comes from the server's own session, never the report.
/// `side` is only whether this account owns the room; `role` is the account's own, so a
/// second lawyer or a guest no longer reads as a plain `client`.
pub struct LineCtx<'a> {
    pub room: &'a str,
    pub side: &'a str,
    pub role: &'a str,
    pub peer: &'a str,
}

/// A formatted line and whether it should be logged as a warning.
#[derive(Debug, PartialEq)]
pub struct Line {
    pub warn: bool,
    pub text: String,
}

pub(crate) fn is_token(s: &str) -> bool {
    (1..=24).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The only event detail keys that reach the log. A pattern alone is not enough: a short
/// token-shaped value under an arbitrary key (`name=…`) could still carry an identity.
const EVENT_KEYS: &[&str] = &["gap_ms", "state", "path", "audio_in", "audio_out"];

/// A browser-supplied word, or `?` when it is not a plain short token.
pub(crate) fn token(s: &str) -> &str {
    if is_token(s) {
        s
    } else {
        "?"
    }
}

pub(crate) fn short_id(s: &str) -> String {
    if s.is_empty()
        || s.contains("npub1")
        || !s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return "?".to_string();
    }
    if s.len() > 8 {
        s[s.len() - 8..].to_string()
    } else {
        s.to_string()
    }
}

/// Rejects oversized or malformed reports, and trims lists to their caps.
pub fn parse_audio_health(text: &str) -> Option<AudioHealth> {
    if text.len() > MAX_REPORT_BYTES {
        return None;
    }
    let mut report: AudioHealth = serde_json::from_str(text).ok()?;
    report.peers.truncate(MAX_PEERS);
    report.events.truncate(MAX_EVENTS);
    Some(report)
}

/// Whether a report arriving now is accepted; records it when it is.
pub fn accept_report(last: &mut Option<Instant>, now: Instant) -> bool {
    if let Some(prev) = *last {
        if now.saturating_duration_since(prev) < MIN_REPORT_GAP {
            return false;
        }
    }
    *last = Some(now);
    true
}

pub fn fmt_call_time(ms: u64) -> String {
    let secs = ms / 1000;
    format!("{}m{:02}s", secs / 60, secs % 60)
}

fn on_off(b: bool) -> &'static str {
    if b {
        "on"
    } else {
        "off"
    }
}

/// A track that ended comes first: the cut meter reads it as silence, not as cuts, so without
/// this a dead microphone reads `mic=ok`.
fn mic_verdict(r: &AudioHealth) -> &'static str {
    if r.events.iter().any(|ev| ev.e == "mic-track-ended") {
        "track-ended"
    } else if r.mic.as_ref().is_some_and(|m| m.cuts > 0) {
        "cut"
    } else if !r.self_muted
        && r.peers
            .iter()
            .any(|p| p.dropouts.contains_key("no-outbound-packets"))
    {
        "no-packets-sent"
    } else {
        "ok"
    }
}

fn hearing_verdict(p: &PeerReport) -> &'static str {
    if p.dropouts.contains_key("network-loss") {
        "network-loss"
    } else if p.dropouts.contains_key("late-packets") {
        "late-packets"
    } else if p.dropouts.contains_key("concealment-no-loss") {
        "glitch-no-loss"
    } else {
        "ok"
    }
}

/// Loss on what this person sent, as the other end reported it. Its own verdict, not part of
/// `hearing`: folded in, a line would say this person heard badly when the other one did.
fn sending_verdict(p: &PeerReport) -> &'static str {
    if p.dropouts.contains_key("send-loss") {
        "network-loss"
    } else {
        "ok"
    }
}

fn pct_or_dash(v: Option<f64>) -> String {
    v.map_or("-".to_string(), |v| format!("{v:.1}%"))
}

/// One line per other participant (one line with `other=-` when alone in the room).
pub fn format_report_lines(r: &AudioHealth, ctx: &LineCtx, t_ms: u64) -> Vec<Line> {
    let mic = mic_verdict(r);
    let (mic_cut, mic_quiet) = match &r.mic {
        Some(m) => (
            format!(
                "{}ms/{} mic_speech={}s",
                m.cut_ms,
                m.cuts,
                (m.speech_ms as f64 / 1000.0).round() as i64
            ),
            m.raw_p10_db
                .map_or("-".to_string(), |db| format!("{}dB", db.round() as i64)),
        ),
        None => ("-".to_string(), "-".to_string()),
    };
    let tail = format!(
        "nc={} eq={} share={} muted={} browser={} trigger={} period={}s",
        on_off(r.nc),
        on_off(r.voice_eq),
        on_off(r.sharing_screen),
        on_off(r.self_muted),
        token(&r.browser),
        token(&r.trigger),
        r.period_sec,
    );
    let head = |other: &str, hearing: &str, sending: &str| {
        format!(
            "[audio-health] t={} room={} side={} role={} peer={} other={} mic={} hearing={} sending={}",
            fmt_call_time(t_ms),
            ctx.room,
            ctx.side,
            ctx.role,
            ctx.peer,
            other,
            mic,
            hearing,
            sending
        )
    };
    let mic_part = format!("mic_cut={mic_cut} mic_quiet_p10={mic_quiet}");

    if r.peers.is_empty() {
        return vec![Line {
            warn: mic != "ok",
            text: format!("{} | - | {mic_part} | {tail}", head("-", "-", "-")),
        }];
    }
    r.peers
        .iter()
        .map(|p| {
            let hearing = hearing_verdict(p);
            let sending = sending_verdict(p);
            Line {
                warn: mic != "ok" || hearing != "ok" || sending != "ok",
                text: format!(
                    "{} | loss={:.1}% uplink_loss={:.1}% concealed={:.1}% concealed_audible={} jitter={} late={} rtt={}ms glitch={}ms path={} | {mic_part} | {tail}",
                    head(&short_id(&p.p), hearing, sending),
                    p.in_loss_pct,
                    p.remote_loss_pct,
                    p.worst_concealed_pct,
                    pct_or_dash(p.worst_audible_concealed_pct),
                    p.jitter_ms
                        .map_or("-".to_string(), |j| format!("{}ms", j.round() as i64)),
                    pct_or_dash(p.late_pct),
                    p.rtt_ms.round() as i64,
                    p.playout_synth_ms.round() as i64,
                    token(&p.path),
                ),
            }
        })
        .collect()
}

/// Mirrors `isWarnEvent` in the browser's audioEventTracker.ts.
pub fn is_warn_event(e: &str, d: Option<&BTreeMap<String, Value>>) -> bool {
    let state = d.and_then(|d| d.get("state")).and_then(Value::as_str);
    match e {
        "mic-track-muted" | "mic-track-ended" | "remote-track-muted" | "dsp-suspended"
        | "dsp-fallback-raw" | "playback-failed" | "playback-stalled" => true,
        "ice-state" => matches!(state, Some("disconnected" | "failed")),
        "cpu-pressure" => matches!(state, Some("serious" | "critical")),
        _ => false,
    }
}

fn event_fields(d: Option<&BTreeMap<String, Value>>) -> String {
    let mut out = String::new();
    for (k, v) in d.into_iter().flatten() {
        if !EVENT_KEYS.contains(&k.as_str()) {
            continue;
        }
        match v {
            Value::Number(n) => {
                let _ = write!(out, " {k}={}", n.as_f64().unwrap_or(0.0).round() as i64);
            }
            Value::String(s) if is_token(s) => {
                let _ = write!(out, " {k}={s}");
            }
            _ => {}
        }
    }
    out
}

/// One line per event. `join_offset_ms` re-bases the browser's offset onto this socket's
/// accepted join, so the event and report lines share one clock.
pub fn format_event_lines(r: &AudioHealth, ctx: &LineCtx) -> Vec<Line> {
    let mut lines: Vec<Line> = r
        .events
        .iter()
        .filter(|ev| is_token(&ev.e))
        .map(|ev| {
            let other =
                ev.p.as_deref()
                    .map(|p| format!(" other={}", short_id(p)))
                    .unwrap_or_default();
            Line {
                warn: is_warn_event(&ev.e, ev.d.as_ref()),
                text: format!(
                    "[audio-health] EVENT t={} room={} side={} role={} peer={} event={}{}{}",
                    fmt_call_time(ev.t),
                    ctx.room,
                    ctx.side,
                    ctx.role,
                    ctx.peer,
                    ev.e,
                    other,
                    event_fields(ev.d.as_ref())
                ),
            }
        })
        .collect();
    if r.dropped_events > 0 {
        lines.push(Line {
            warn: true,
            text: format!(
                "[audio-health] EVENT room={} side={} role={} peer={} event=dropped count={}",
                ctx.room, ctx.side, ctx.role, ctx.peer, r.dropped_events
            ),
        });
    }
    lines
}

/// Running totals for one participant, written out once as the SUMMARY line when they leave.
#[derive(Debug, Default)]
pub struct AudioHealthTotals {
    reports: u32,
    bad_reports: u32,
    mic_cuts: u32,
    mic_cut_ms: u64,
    network_loss: u32,
    late_packets: u32,
    glitch_no_loss: u32,
    send_loss: u32,
    warn_events: BTreeMap<String, u32>,
    dropped_events: u32,
    worst: Option<(u64, u64, &'static str)>,
    nc: bool,
}

impl AudioHealthTotals {
    pub fn add(&mut self, r: &AudioHealth, t_ms: u64) {
        self.reports += 1;
        self.nc = r.nc;
        let mic = mic_verdict(r);
        let (cuts, cut_ms) = r.mic.as_ref().map_or((0, 0), |m| (m.cuts, m.cut_ms));
        self.mic_cuts += cuts;
        self.mic_cut_ms += cut_ms;
        let hearing = |v: &str| r.peers.iter().filter(|p| hearing_verdict(p) == v).count() as u32;
        let net = hearing("network-loss");
        let late = hearing("late-packets");
        let glitch = hearing("glitch-no-loss");
        let send = r
            .peers
            .iter()
            .filter(|p| sending_verdict(p) != "ok")
            .count() as u32;
        self.network_loss += net;
        self.late_packets += late;
        self.glitch_no_loss += glitch;
        self.send_loss += send;
        if mic != "ok" || net + late + glitch + send > 0 {
            self.bad_reports += 1;
        }
        for ev in &r.events {
            if is_token(&ev.e) && is_warn_event(&ev.e, ev.d.as_ref()) {
                *self.warn_events.entry(ev.e.clone()).or_default() += 1;
            }
        }
        self.dropped_events += r.dropped_events;

        // A second of muted speech weighs the same as one report of network loss: both are
        // what a listener notices. A track that ended has no cut time, so it weighs a second.
        let ended = u64::from(mic == "track-ended") * 1000;
        let score = cut_ms + ended + 1000 * u64::from(net + late + glitch + send);
        let reason = if mic != "ok" {
            "mic"
        } else if net > 0 {
            "network-loss"
        } else if late > 0 {
            "late-packets"
        } else if glitch > 0 {
            "glitch-no-loss"
        } else {
            "send-loss"
        };
        if score > 0 && self.worst.is_none_or(|(_, s, _)| score > s) {
            self.worst = Some((t_ms, score, reason));
        }
    }

    pub fn summary_line(&self, ctx: &LineCtx, call_ms: u64) -> Option<Line> {
        if self.reports == 0 {
            return None;
        }
        let events = if self.warn_events.is_empty() {
            "-".to_string()
        } else {
            self.warn_events
                .iter()
                .map(|(k, v)| format!("{k}:{v}"))
                .collect::<Vec<_>>()
                .join(",")
        };
        let worst = self.worst.map_or("-".to_string(), |(t, _, why)| {
            format!("t{}m({why})", t / 60_000)
        });
        Some(Line {
            warn: self.bad_reports > 0 || !self.warn_events.is_empty(),
            text: format!(
                "[audio-health] SUMMARY room={} side={} role={} peer={} call={} | reports={} bad_reports={} | mic_cut_total={:.1}s/{} network_loss={} late_packets={} glitch_no_loss={} send_loss={} | warn_events={} dropped_events={} | worst={} | nc={}",
                ctx.room,
                ctx.side,
                ctx.role,
                ctx.peer,
                fmt_call_time(call_ms),
                self.reports,
                self.bad_reports,
                self.mic_cut_ms as f64 / 1000.0,
                self.mic_cuts,
                self.network_loss,
                self.late_packets,
                self.glitch_no_loss,
                self.send_loss,
                events,
                self.dropped_events,
                worst,
                on_off(self.nc),
            ),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CTX: LineCtx = LineCtx {
        room: "22",
        side: "lawyer",
        role: "lawyer",
        peer: "1a2b3c4d",
    };

    fn report(json: &str) -> AudioHealth {
        parse_audio_health(json).expect("valid report")
    }

    const HEALTHY: &str = r#"{"type":"audio-health","v":1,"trigger":"periodic","periodSec":60,
        "nc":true,"voiceEq":true,"sharingScreen":false,"selfMuted":false,"browser":"chrome",
        "peers":[{"p":"9c1e77ab","dropouts":{},"worstConcealedPct":0.5,"worstAudibleConcealedPct":0.1,
        "inLossPct":0.2,"remoteLossPct":0,"rttMs":42,"playoutSynthMs":0,"jitterMs":4,"latePct":0,
        "path":"direct"}],
        "mic":{"cuts":0,"cutMs":0,"speechMs":30000,"rawP10Db":-41},"events":[],"droppedEvents":0}"#;

    #[test]
    fn short_id_takes_trailing_chars_so_same_room_peers_do_not_collide() {
        let a = "12345-1733050000000-0f8fad5b-d9cb-469f-a165-70867728950e";
        let b = "12345-1733050000000-9a1b2c3d-1111-2222-3333-444455556666";
        assert_eq!(short_id(a), "7728950e");
        assert_eq!(short_id(b), "55556666");
        assert_ne!(short_id(a), short_id(b));
        assert_eq!(short_id("-"), "-");
        assert_eq!(short_id("abc123"), "abc123");
    }

    #[test]
    fn parse_audio_health_accepts_a_valid_report() {
        let r = report(HEALTHY);
        assert_eq!(r.peers.len(), 1);
        assert!(r.nc);
    }

    #[test]
    fn parse_audio_health_rejects_oversize_payload() {
        let big = format!(r#"{{"pad":"{}"}}"#, "x".repeat(MAX_REPORT_BYTES));
        assert!(parse_audio_health(&big).is_none());
    }

    #[test]
    fn parse_audio_health_rejects_wrong_types() {
        let bad = HEALTHY.replace(r#""nc":true"#, r#""nc":"yes""#);
        assert!(parse_audio_health(&bad).is_none());
    }

    #[test]
    fn parse_audio_health_caps_peers_at_8() {
        let peer = r#"{"p":"x","worstConcealedPct":0,"inLossPct":0,"remoteLossPct":0,"rttMs":0,"path":"direct"}"#;
        let peers = [peer; 12].join(",");
        let json = format!(
            r#"{{"trigger":"periodic","nc":true,"voiceEq":true,"sharingScreen":false,"browser":"chrome","peers":[{peers}],"mic":null}}"#
        );
        assert_eq!(report(&json).peers.len(), MAX_PEERS);
    }

    #[test]
    fn audio_health_rate_limit_drops_reports_under_5s() {
        let start = Instant::now();
        let mut last = None;
        assert!(accept_report(&mut last, start));
        assert!(!accept_report(&mut last, start + Duration::from_secs(4)));
        assert!(accept_report(&mut last, start + Duration::from_secs(5)));
    }

    #[test]
    fn format_line_healthy_is_info_with_ok_verdicts() {
        let lines = format_report_lines(&report(HEALTHY), &CTX, 720_000);
        assert_eq!(
            lines,
            vec![Line {
                warn: false,
                text: "[audio-health] t=12m00s room=22 side=lawyer role=lawyer peer=1a2b3c4d other=9c1e77ab mic=ok hearing=ok sending=ok | loss=0.2% uplink_loss=0.0% concealed=0.5% concealed_audible=0.1% jitter=4ms late=0.0% rtt=42ms glitch=0ms path=direct | mic_cut=0ms/0 mic_speech=30s mic_quiet_p10=-41dB | nc=on eq=on share=off muted=off browser=chrome trigger=periodic period=60s".to_string(),
            }]
        );
    }

    #[test]
    fn format_line_gate_cut_is_warn_and_says_mic_cut() {
        let json = HEALTHY.replace(r#""cuts":0,"cutMs":0"#, r#""cuts":14,"cutMs":2350"#);
        let line = &format_report_lines(&report(&json), &CTX, 1_570_000)[0];
        assert!(line.warn);
        assert!(line.text.contains("t=26m10s"));
        assert!(line.text.contains("mic=cut hearing=ok"));
        assert!(line.text.contains("mic_cut=2350ms/14"));
    }

    #[test]
    fn format_line_network_loss_says_hearing_network_loss() {
        let json = HEALTHY.replace(r#""dropouts":{}"#, r#""dropouts":{"network-loss":3}"#);
        let line = &format_report_lines(&report(&json), &CTX, 0)[0];
        assert!(line.warn);
        assert!(line.text.contains("mic=ok hearing=network-loss sending=ok"));
    }

    #[test]
    fn format_line_late_packets_says_hearing_late_packets() {
        let json = HEALTHY.replace(r#""dropouts":{}"#, r#""dropouts":{"late-packets":2}"#);
        let line = &format_report_lines(&report(&json), &CTX, 0)[0];
        assert!(line.warn);
        assert!(line.text.contains("hearing=late-packets sending=ok"));
    }

    #[test]
    fn format_line_send_loss_reads_sending_not_hearing() {
        let json = HEALTHY.replace(r#""dropouts":{}"#, r#""dropouts":{"send-loss":1}"#);
        let line = &format_report_lines(&report(&json), &CTX, 0)[0];
        assert!(line.warn);
        assert!(line.text.contains("mic=ok hearing=ok sending=network-loss"));
    }

    #[test]
    fn mic_track_ended_reads_track_ended_even_with_cuts() {
        let json = HEALTHY
            .replace(r#""cuts":0,"cutMs":0"#, r#""cuts":2,"cutMs":400"#)
            .replace(
                r#""events":[]"#,
                r#""events":[{"t":5,"e":"mic-track-ended"}]"#,
            );
        let line = &format_report_lines(&report(&json), &CTX, 0)[0];
        assert!(line.warn);
        assert!(line.text.contains("mic=track-ended hearing=ok"));
    }

    #[test]
    fn report_from_a_tab_without_the_new_fields_still_parses_and_shows_dashes() {
        let json = HEALTHY
            .replace(r#""worstAudibleConcealedPct":0.1,"#, "")
            .replace(r#","jitterMs":4,"latePct":0"#, "");
        let line = &format_report_lines(&report(&json), &CTX, 0)[0];
        assert!(line
            .text
            .contains("concealed=0.5% concealed_audible=- jitter=- late=- rtt=42ms"));
    }

    #[test]
    fn alone_in_room_reads_dashes_for_hearing_and_sending() {
        let json = HEALTHY.replace(
            &HEALTHY[HEALTHY.find(r#""peers":["#).unwrap()..HEALTHY.find(r#""mic":"#).unwrap()],
            r#""peers":[],"#,
        );
        let line = &format_report_lines(&report(&json), &CTX, 0)[0];
        assert!(line
            .text
            .contains("other=- mic=ok hearing=- sending=- | - |"));
    }

    #[test]
    fn format_line_uses_server_room_clock_and_server_side() {
        let json = HEALTHY.replace(
            r#""periodSec":60"#,
            r#""periodSec":60,"side":"client","t":999999"#,
        );
        let line = &format_report_lines(&report(&json), &CTX, 61_000)[0];
        assert!(line.text.contains("t=1m01s"));
        assert!(line.text.contains("side=lawyer role=lawyer"));
        assert!(!line.text.contains("999999"));
    }

    #[test]
    fn format_line_has_no_npub_ip_or_name() {
        let json = HEALTHY
            .replace(
                r#""browser":"chrome""#,
                r#""browser":"Juan Dela Cruz 192.168.1.5""#,
            )
            .replace(
                r#""path":"direct""#,
                r#""path":"npub1qyzzhe7gnjfnwyfthzazfw""#,
            )
            .replace(r#""p":"9c1e77ab""#, r#""p":"10.0.0.7 npub1abc""#);
        let ev = r#""events":[{"t":1000,"e":"devices-changed","d":{"label":"Juan's AirPods","audio_in":2,"name":"npub1xyz"}}]"#;
        let json = json.replace(r#""events":[]"#, ev);
        let r = report(&json);
        let all: Vec<String> = format_report_lines(&r, &CTX, 0)
            .into_iter()
            .chain(format_event_lines(&r, &CTX))
            .map(|l| l.text)
            .collect();
        for text in &all {
            assert!(!text.contains("npub1"), "{text}");
            assert!(!text.contains("192.168"), "{text}");
            assert!(!text.contains("Juan"), "{text}");
        }
        assert!(all.iter().any(|t| t.contains("browser=?")));
        assert!(all.iter().any(|t| t.contains("audio_in=2")));
    }

    #[test]
    fn one_line_per_remote_peer_in_a_three_person_call() {
        let peer = r#"{"p":"aaaaaaaa","dropouts":{},"worstConcealedPct":0,"inLossPct":0,"remoteLossPct":0,"rttMs":10,"path":"direct"}"#;
        let json = HEALTHY.replace(
            r#""path":"direct"}]"#,
            &format!(r#""path":"direct"}},{peer}]"#),
        );
        let lines = format_report_lines(&report(&json), &CTX, 0);
        assert_eq!(lines.len(), 2);
        assert!(lines[1].text.contains("other=aaaaaaaa"));
    }

    #[test]
    fn event_line_is_warn_for_mic_track_muted_and_info_for_unmuted() {
        let ev = r#""events":[{"t":1564000,"e":"mic-track-muted"},{"t":1569100,"e":"mic-track-unmuted","d":{"gap_ms":5100}}]"#;
        let r = report(&HEALTHY.replace(r#""events":[]"#, ev));
        let lines = format_event_lines(&r, &CTX);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].warn);
        assert_eq!(
            lines[0].text,
            "[audio-health] EVENT t=26m04s room=22 side=lawyer role=lawyer peer=1a2b3c4d event=mic-track-muted"
        );
        assert!(!lines[1].warn);
        assert!(lines[1]
            .text
            .ends_with("event=mic-track-unmuted gap_ms=5100"));
    }

    #[test]
    fn event_values_outside_the_allowed_pattern_are_dropped() {
        let ev = r#""events":[{"t":0,"e":"ice-state","d":{"state":"FAILED; rm -rf","path":"relay"}},{"t":0,"e":"Bad Event"}]"#;
        let r = report(&HEALTHY.replace(r#""events":[]"#, ev));
        let lines = format_event_lines(&r, &CTX);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].text.ends_with("event=ice-state path=relay"));
    }

    #[test]
    fn dropped_count_is_logged_once() {
        let r = report(&HEALTHY.replace(r#""droppedEvents":0"#, r#""droppedEvents":7"#));
        let lines = format_event_lines(&r, &CTX);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].text.ends_with("event=dropped count=7"));
    }

    #[test]
    fn totals_accumulate_across_reports_and_no_summary_without_reports() {
        let totals = AudioHealthTotals::default();
        assert!(totals.summary_line(&CTX, 60_000).is_none());

        let mut totals = AudioHealthTotals::default();
        totals.add(&report(HEALTHY), 60_000);
        let cut = HEALTHY.replace(r#""cuts":0,"cutMs":0"#, r#""cuts":3,"cutMs":900"#);
        totals.add(&report(&cut), 120_000);
        let line = totals.summary_line(&CTX, 125_000).unwrap();
        assert!(line.text.contains("reports=2 bad_reports=1"));
        assert!(line.text.contains("mic_cut_total=0.9s/3"));
    }

    #[test]
    fn format_summary_line_totals_and_worst_minute() {
        let mut totals = AudioHealthTotals::default();
        let small = HEALTHY.replace(r#""cuts":0,"cutMs":0"#, r#""cuts":1,"cutMs":200"#);
        let big = HEALTHY.replace(r#""cuts":0,"cutMs":0"#, r#""cuts":14,"cutMs":2350"#);
        totals.add(&report(&small), 600_000);
        totals.add(&report(&big), 1_570_000);
        let line = totals.summary_line(&CTX, 2_892_000).unwrap();
        assert!(line.warn);
        assert_eq!(
            line.text,
            "[audio-health] SUMMARY room=22 side=lawyer role=lawyer peer=1a2b3c4d call=48m12s | reports=2 bad_reports=2 | mic_cut_total=2.5s/15 network_loss=0 late_packets=0 glitch_no_loss=0 send_loss=0 | warn_events=- dropped_events=0 | worst=t26m(mic) | nc=on"
        );
    }

    #[test]
    fn summary_counts_late_packets_and_send_loss_apart() {
        let mut totals = AudioHealthTotals::default();
        let late = HEALTHY.replace(r#""dropouts":{}"#, r#""dropouts":{"late-packets":1}"#);
        let send = HEALTHY.replace(r#""dropouts":{}"#, r#""dropouts":{"send-loss":1}"#);
        totals.add(&report(&late), 60_000);
        totals.add(&report(&send), 120_000);
        let line = totals.summary_line(&CTX, 180_000).unwrap();
        assert!(line.text.contains("reports=2 bad_reports=2"));
        assert!(line
            .text
            .contains("network_loss=0 late_packets=1 glitch_no_loss=0 send_loss=1"));
        assert!(line.text.contains("worst=t1m(late-packets)"));
    }

    #[test]
    fn summary_worst_names_a_track_that_ended() {
        let mut totals = AudioHealthTotals::default();
        let ended = HEALTHY.replace(
            r#""events":[]"#,
            r#""events":[{"t":5,"e":"mic-track-ended"}]"#,
        );
        totals.add(&report(&ended), 300_000);
        let line = totals.summary_line(&CTX, 360_000).unwrap();
        assert!(line.text.contains("bad_reports=1"));
        assert!(line.text.contains("worst=t5m(mic)"));
    }

    #[test]
    fn summary_counts_warn_events_by_kind() {
        let ev = r#""events":[{"t":0,"e":"mic-track-muted"},{"t":1,"e":"mic-track-muted"},{"t":2,"e":"tab-hidden"},{"t":3,"e":"dsp-suspended"}]"#;
        let mut totals = AudioHealthTotals::default();
        totals.add(&report(&HEALTHY.replace(r#""events":[]"#, ev)), 0);
        let line = totals.summary_line(&CTX, 60_000).unwrap();
        assert!(line
            .text
            .contains("warn_events=dsp-suspended:1,mic-track-muted:2"));
    }
}
