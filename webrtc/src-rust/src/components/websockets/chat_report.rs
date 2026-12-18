//! Records whether each pair in a video call can message each other in the call's chat, and
//! why not. This runs when the user is in a video call, without them doing anything. People
//! report that the chat stays on "Waiting for … to connect" while video works, often only
//! with someone on another device or network.
//!
//! The browser reports each chat line's stage; this module adds the one thing no browser can
//! see about itself: how far its clock is from the server's. A clock minutes off makes the
//! other side drop every invite as stale, and nothing else would show it.

use serde::Deserialize;

use super::audio_health::{fmt_call_time, short_id, token, Line, LineCtx};

/// 4 lines of about 200 bytes each plus the header; anything larger is not from our client.
pub const MAX_REPORT_BYTES: usize = 2 * 1024;
/// A room chat has at most 4 other people (`MAX_LINES` in roomMlsManager.ts).
pub const MAX_LINES: usize = 4;
/// Matches the browser's 60 s handshake timeout: past it, a line not open is stuck.
pub const STUCK_S: u32 = 60;
/// Well inside the 180 s after which an invite is dropped as stale, so the warning comes first.
pub const CLOCK_WARN_S: i64 = 60;

#[derive(Debug, Deserialize)]
pub struct ChatReport {
    pub trigger: String,
    /// The browser's own clock when it sent this, in ms since the epoch.
    #[serde(default, rename = "sentAt")]
    pub sent_at: Option<i64>,
    #[serde(default)]
    pub signer: Option<String>,
    #[serde(default)]
    pub relays: Option<String>,
    #[serde(default)]
    pub lines: Vec<ChatLineReport>,
}

#[derive(Debug, Deserialize)]
pub struct ChatLineReport {
    pub p: String,
    pub stage: String,
    #[serde(default)]
    pub verdict: Option<String>,
    #[serde(default, rename = "forS")]
    pub for_s: Option<u32>,
    #[serde(default)]
    pub err: Option<String>,
    #[serde(default)]
    pub kp: u32,
    #[serde(default)]
    pub welcome: u32,
    #[serde(default)]
    pub stale: bool,
    #[serde(default, rename = "staleInvites")]
    pub stale_invites: u32,
    #[serde(default)]
    pub ghosts: u32,
}

pub fn parse_chat_report(text: &str) -> Option<ChatReport> {
    if text.len() > MAX_REPORT_BYTES {
        return None;
    }
    let mut report: ChatReport = serde_json::from_str(text).ok()?;
    report.lines.truncate(MAX_LINES);
    Some(report)
}

/// `ChatLineStage` in chatDiagnostics.ts.
fn stage(s: &str) -> &'static str {
    match s {
        "engine" => "engine",
        "relays" => "relays",
        "publishing-key-package" => "publishing-key-package",
        "awaiting-invite" => "awaiting-invite",
        "fetching-peer-key-package" => "fetching-peer-key-package",
        "creating-group" => "creating-group",
        "sending-welcome" => "sending-welcome",
        "confirming" => "confirming",
        "open" => "open",
        "failed" => "failed",
        _ => "?",
    }
}

/// `ChatVerdict` in chatDiagnostics.ts. A fixed set: `token()`'s 24-character cap would
/// turn `fetching-peer-key-package`-length names into `?`.
fn verdict(s: Option<&str>) -> &'static str {
    match s {
        None | Some("-") => "-",
        Some("connected") => "connected",
        Some("establishing") => "establishing",
        Some("confirming-peer") => "confirming-peer",
        Some("awaiting-invite") => "awaiting-invite",
        Some("waiting-for-peer") => "waiting-for-peer",
        Some("peer-key-package-stale") => "peer-key-package-stale",
        Some("publishing-identity") => "publishing-identity",
        Some("relays-unreachable") => "relays-unreachable",
        Some("timed-out") => "timed-out",
        Some("failed") => "failed",
        Some("split") => "split",
        Some("unknown") => "unknown",
        Some(_) => "?",
    }
}

fn signer(s: Option<&str>) -> &'static str {
    match s {
        None | Some("-") => "-",
        Some("ok") => "ok",
        Some("refused") => "refused",
        Some("missing") => "missing",
        Some("mismatch") => "mismatch",
        Some(_) => "?",
    }
}

fn relays(s: Option<&str>) -> &'static str {
    match s {
        None | Some("-") => "-",
        Some("ok") => "ok",
        Some("degraded") => "degraded",
        Some(_) => "?",
    }
}

/// The browser's clock minus the server's, in whole seconds: negative means it runs slow.
fn clock_offset_s(sent_at: Option<i64>, server_now_ms: i64) -> Option<i64> {
    let sent = sent_at.filter(|ms| *ms > 0)?;
    Some(((sent - server_now_ms) as f64 / 1000.0).round() as i64)
}

/// One line per chat line the browser reported, or one `other=-` line when it has none yet.
pub fn format_chat_lines(
    r: &ChatReport,
    ctx: &LineCtx,
    t_ms: u64,
    server_now_ms: i64,
) -> Vec<Line> {
    let clock = clock_offset_s(r.sent_at, server_now_ms);
    let signer = signer(r.signer.as_deref());
    let head = format!(
        "[chat] t={} room={} side={} role={} peer={} clock={} signer={} relays={} trigger={}",
        fmt_call_time(t_ms),
        ctx.room,
        ctx.side,
        ctx.role,
        ctx.peer,
        clock.map_or("-".to_string(), |s| format!(
            "{}s",
            s.clamp(-999_999, 999_999)
        )),
        signer,
        relays(r.relays.as_deref()),
        token(&r.trigger),
    );
    let head_bad = clock.is_some_and(|s| s.abs() >= CLOCK_WARN_S) || !matches!(signer, "ok" | "-");

    if r.lines.is_empty() {
        return vec![Line {
            warn: head_bad,
            text: format!("{head} | other=-"),
        }];
    }
    r.lines
        .iter()
        .map(|l| {
            let stage = stage(&l.stage);
            let verdict = verdict(l.verdict.as_deref());
            let for_s = l.for_s.map(|s| s.min(99_999));
            Line {
                warn: head_bad
                    || (stage != "open" && for_s.is_some_and(|s| s >= STUCK_S))
                    || matches!(
                        verdict,
                        "failed" | "timed-out" | "relays-unreachable" | "peer-key-package-stale"
                    )
                    || l.stale_invites > 0,
                text: format!(
                    "{head} | other={} stage={stage} verdict={verdict} for={} err={} kp={} welcome={} stale={} stale_invites={} ghosts={}",
                    short_id(&l.p),
                    for_s.map_or("-".to_string(), |s| format!("{s}s")),
                    l.err.as_deref().map_or("-", token),
                    l.kp.min(999),
                    l.welcome.min(999),
                    if l.stale { "yes" } else { "no" },
                    l.stale_invites.min(999),
                    l.ghosts.min(999),
                ),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CTX: LineCtx = LineCtx {
        room: "22",
        side: "lawyer",
        role: "lawyer",
        peer: "57aa1111",
    };
    const NOW: i64 = 1_765_790_000_000;
    const STUCK: &str = r#"{"p":"22-15-c9bb-c9bb2222","stage":"awaiting-invite","verdict":"awaiting-invite","forS":247,"err":"mls-handshake-timeout","kp":3,"welcome":0,"stale":false,"staleInvites":2,"ghosts":0}"#;
    const OPEN: &str = r#"{"p":"22-15-ba11-ba113333","stage":"open","verdict":"connected","forS":12,"kp":1,"welcome":1,"stale":false,"staleInvites":0,"ghosts":0}"#;

    fn report(lines: &[&str], sent_at: i64, signer: &str) -> ChatReport {
        let json = format!(
            r#"{{"type":"chat-report","v":1,"trigger":"change","sentAt":{sent_at},"signer":"{signer}","relays":"ok","lines":[{}]}}"#,
            lines.join(",")
        );
        parse_chat_report(&json).expect("valid report")
    }

    #[test]
    fn parses_a_valid_report_and_prints_every_field() {
        let lines = format_chat_lines(&report(&[STUCK], NOW, "ok"), &CTX, 724_000, NOW);
        assert_eq!(lines.len(), 1);
        assert_eq!(
            lines[0].text,
            "[chat] t=12m04s room=22 side=lawyer role=lawyer peer=57aa1111 clock=0s signer=ok relays=ok trigger=change | other=c9bb2222 stage=awaiting-invite verdict=awaiting-invite for=247s err=mls-handshake-timeout kp=3 welcome=0 stale=no stale_invites=2 ghosts=0"
        );
    }

    #[test]
    fn rejects_oversize_and_wrong_types() {
        let big = format!(
            r#"{{"trigger":"change","pad":"{}"}}"#,
            "x".repeat(MAX_REPORT_BYTES)
        );
        assert!(parse_chat_report(&big).is_none());
        let wrong = r#"{"trigger":"change","lines":[{"p":"a","stage":"open","forS":"12"}]}"#;
        assert!(parse_chat_report(wrong).is_none());
    }

    #[test]
    fn a_full_report_with_real_length_ids_fits() {
        let id = "12345-1733050000000-0f8fad5b-d9cb-469f-a165-70867728950e";
        let line = format!(
            r#"{{"p":"{id}","stage":"fetching-peer-key-package","verdict":"peer-key-package-stale","forS":99999,"err":"mls-handshake-timeout","kp":999,"welcome":999,"stale":true,"staleInvites":999,"ghosts":999}}"#
        );
        let lines = vec![line.as_str(); MAX_LINES];
        let json = format!(
            r#"{{"type":"chat-report","v":1,"trigger":"periodic","sentAt":{NOW},"signer":"missing","relays":"degraded","lines":[{}]}}"#,
            lines.join(",")
        );
        assert!(json.len() < MAX_REPORT_BYTES, "{} bytes", json.len());
        assert!(parse_chat_report(&json).is_some());
    }

    #[test]
    fn caps_lines_at_four() {
        let r = report(&[OPEN, OPEN, OPEN, OPEN, OPEN, OPEN], NOW, "ok");
        assert_eq!(r.lines.len(), MAX_LINES);
    }

    #[test]
    fn clock_offset_is_negative_when_the_browser_runs_slow() {
        let lines = format_chat_lines(&report(&[OPEN], NOW - 243_000, "ok"), &CTX, 0, NOW);
        assert!(lines[0].text.contains(" clock=-243s "));
        assert!(lines[0].warn);
        let ahead = format_chat_lines(&report(&[OPEN], NOW + 59_000, "ok"), &CTX, 0, NOW);
        assert!(ahead[0].text.contains(" clock=59s "));
        assert!(!ahead[0].warn);
    }

    #[test]
    fn warns_on_a_line_stuck_past_a_minute_but_not_before() {
        let young = OPEN.replace(
            r#""stage":"open","verdict":"connected","forS":12"#,
            r#""stage":"awaiting-invite","verdict":"awaiting-invite","forS":59"#,
        );
        let old = young.replace(r#""forS":59"#, r#""forS":60"#);
        assert!(!format_chat_lines(&report(&[&young], NOW, "ok"), &CTX, 0, NOW)[0].warn);
        assert!(format_chat_lines(&report(&[&old], NOW, "ok"), &CTX, 0, NOW)[0].warn);
    }

    #[test]
    fn an_open_line_never_warns_however_long_it_has_been_open() {
        let long_open = OPEN.replace(r#""forS":12"#, r#""forS":3600"#);
        assert!(!format_chat_lines(&report(&[&long_open], NOW, "ok"), &CTX, 0, NOW)[0].warn);
    }

    #[test]
    fn warns_on_bad_verdicts_stale_invites_and_signer() {
        for v in [
            "failed",
            "timed-out",
            "relays-unreachable",
            "peer-key-package-stale",
        ] {
            let l = OPEN.replace(
                r#""stage":"open","verdict":"connected""#,
                &format!(r#""stage":"failed","verdict":"{v}""#),
            );
            assert!(
                format_chat_lines(&report(&[&l], NOW, "ok"), &CTX, 0, NOW)[0].warn,
                "{v}"
            );
        }
        let stale = OPEN.replace(r#""staleInvites":0"#, r#""staleInvites":1"#);
        assert!(format_chat_lines(&report(&[&stale], NOW, "ok"), &CTX, 0, NOW)[0].warn);
        assert!(format_chat_lines(&report(&[OPEN], NOW, "refused"), &CTX, 0, NOW)[0].warn);
        let mismatch = &format_chat_lines(&report(&[OPEN], NOW, "mismatch"), &CTX, 0, NOW)[0];
        assert!(mismatch.warn);
        assert!(mismatch.text.contains(" signer=mismatch "));
        assert!(!format_chat_lines(&report(&[OPEN], NOW, "ok"), &CTX, 0, NOW)[0].warn);
    }

    #[test]
    fn missing_optional_fields_print_dashes() {
        let r = parse_chat_report(
            r#"{"trigger":"periodic","lines":[{"p":"22-15-c9bb-c9bb2222","stage":"engine"}]}"#,
        )
        .unwrap();
        let text = &format_chat_lines(&r, &CTX, 0, NOW)[0].text;
        assert!(text.contains(" clock=- signer=- relays=- "));
        assert!(text
            .contains(" verdict=- for=- err=- kp=0 welcome=0 stale=no stale_invites=0 ghosts=0"));
    }

    #[test]
    fn no_lines_yet_still_logs_the_head() {
        let lines = format_chat_lines(&report(&[], NOW - 300_000, "ok"), &CTX, 0, NOW);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].text.ends_with(" | other=-"));
        assert!(lines[0].warn);
    }

    #[test]
    fn identities_and_free_text_never_reach_the_log() {
        let l = STUCK
            .replace(
                "22-15-c9bb-c9bb2222",
                "npub1qyzzhe7gnjfnwyfthzazfwasl9dd0kmtyrc8vtwq3ye5qx582m0q2jdt9l",
            )
            .replace(
                "mls-handshake-timeout",
                "Error: relay wss://x.example said no",
            );
        let r = parse_chat_report(&format!(
            r#"{{"trigger":"change","signer":"Alice","relays":"wss://r","lines":[{l}]}}"#
        ))
        .unwrap();
        let text = &format_chat_lines(&r, &CTX, 0, NOW)[0].text;
        assert!(!text.contains("npub1"));
        assert!(!text.contains("wss"));
        assert!(!text.contains("Alice"));
        assert!(text.contains(" other=? "));
        assert!(text.contains(" err=? "));
        assert!(text.contains(" signer=? relays=? "));
    }
}
