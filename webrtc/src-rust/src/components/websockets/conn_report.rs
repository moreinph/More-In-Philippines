//! Records who each person in a video call is connected to, and whether sound and picture get
//! through each way. This runs when the user is in a video call, without them doing anything.
//! People report that they cannot see or hear someone, that a person joined but never
//! appeared, or that one tile stays frozen while everyone else is fine.
//!
//! The browser reports its own view of each link; this module adds the server's view of who
//! is in the room. A member the browser never mentions is a pair that was never introduced,
//! which no browser can report on its own.

use serde::Deserialize;

use super::audio_health::{fmt_call_time, short_id, token, Line, LineCtx};

/// 8 links of about 200 bytes each plus the header; anything larger is not from our client.
pub const MAX_REPORT_BYTES: usize = 4 * 1024;
pub const MAX_LINKS: usize = 8;

#[derive(Debug, Deserialize)]
pub struct ConnReport {
    pub trigger: String,
    pub signaling: String,
    #[serde(default)]
    pub turn: Option<String>,
    pub browser: BrowserReport,
    #[serde(default)]
    pub links: Vec<LinkReport>,
}

#[derive(Debug, Deserialize)]
pub struct BrowserReport {
    pub name: String,
    pub major: Option<u16>,
    /// Absent from a browser still on the build before it was sent.
    #[serde(default)]
    pub device: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct LinkReport {
    pub p: String,
    pub state: String,
    pub ice: String,
    pub path: String,
    pub audio: String,
    pub video: String,
    /// Absent from a browser still on the build before these fields existed.
    #[serde(default = "dash")]
    pub vcodec: String,
    #[serde(default = "dash")]
    pub vdec: String,
    #[serde(default)]
    pub vfps: Option<u16>,
    #[serde(default)]
    pub vfreeze: Option<u32>,
    #[serde(default = "dash")]
    pub qlim: String,
    #[serde(default = "dash")]
    pub vplay: String,
    #[serde(default)]
    pub dials: u32,
    #[serde(default)]
    pub drops: u32,
    pub offer: String,
    #[serde(default)]
    pub verdict: Option<String>,
    #[serde(default)]
    pub pair: Option<String>,
    #[serde(default)]
    pub cand: Option<CandReport>,
}

#[derive(Debug, Deserialize)]
pub struct CandReport {
    pub l: CandCounts,
    pub r: CandCounts,
}

#[derive(Debug, Deserialize)]
pub struct CandCounts {
    #[serde(default)]
    pub h: u32,
    #[serde(default)]
    pub s: u32,
    #[serde(default)]
    pub p: u32,
    #[serde(default)]
    pub r: u32,
    #[serde(default)]
    pub m: u32,
}

fn dash() -> String {
    "-".to_string()
}

pub fn parse_conn_report(text: &str) -> Option<ConnReport> {
    if text.len() > MAX_REPORT_BYTES {
        return None;
    }
    let mut report: ConnReport = serde_json::from_str(text).ok()?;
    report.links.truncate(MAX_LINKS);
    Some(report)
}

/// `+` is outside the token pattern, so the flow words are matched against their fixed set.
fn flow(s: &str) -> &'static str {
    match s {
        "send+recv" => "send+recv",
        "send" => "send",
        "recv" => "recv",
        "none" => "none",
        "unknown" => "unknown",
        _ => "?",
    }
}

fn vcodec(s: &str) -> &'static str {
    match s {
        "vp8" => "vp8",
        "vp9" => "vp9",
        "h264" => "h264",
        "av1" => "av1",
        "-" => "-",
        _ => "?",
    }
}

fn vdec(s: &str) -> &'static str {
    match s {
        "ok" => "ok",
        "stuck" => "stuck",
        "-" => "-",
        _ => "?",
    }
}

fn qlim(s: &str) -> &'static str {
    match s {
        "none" => "none",
        "cpu" => "cpu",
        "bandwidth" => "bandwidth",
        "other" => "other",
        "-" => "-",
        _ => "?",
    }
}

fn vplay(s: &str) -> &'static str {
    match s {
        "ok" => "ok",
        "paused" => "paused",
        "blank" => "blank",
        "-" => "-",
        _ => "?",
    }
}

fn opt_cap(v: Option<u32>, max: u32) -> String {
    v.map_or_else(|| "-".to_string(), |n| n.min(max).to_string())
}

/// The browser's `classifyVerdict` names. A fixed set rather than `token()`, whose 24-character
/// cap would turn `relay-allocated-still-failed` into `?`.
fn verdict(s: Option<&str>) -> &'static str {
    match s {
        None | Some("-") => "-",
        Some("connected-lan") => "connected-lan",
        Some("connected-stun") => "connected-stun",
        Some("connected-hairpinned") => "connected-hairpinned",
        Some("connected-relay") => "connected-relay",
        Some("relay-allocated-still-failed") => "relay-allocated-still-failed",
        Some("relay-never-allocated") => "relay-never-allocated",
        Some("connecting") => "connecting",
        Some("no-remote-candidates") => "no-remote-candidates",
        Some("mdns-blocked") => "mdns-blocked",
        Some("no-stun-reflexive") => "no-stun-reflexive",
        Some("symmetric-nat-or-hairpin") => "symmetric-nat-or-hairpin",
        Some("unknown") => "unknown",
        Some(_) => "?",
    }
}

fn device(s: Option<&str>) -> &'static str {
    match s {
        Some("phone") => "phone",
        Some("tablet") => "tablet",
        Some("desktop") => "desktop",
        _ => "-",
    }
}

fn turn(s: Option<&str>) -> &'static str {
    match s {
        None | Some("unknown") => "unknown",
        Some("yes") => "yes",
        Some("no") => "no",
        Some(_) => "?",
    }
}

/// `local/remote/protocol`, each part from its fixed set, so no address can ride along.
fn pair(s: Option<&str>) -> String {
    let Some(s) = s else {
        return "-".to_string();
    };
    let ty = |t: &str| matches!(t, "host" | "srflx" | "prflx" | "relay");
    match s.split('/').collect::<Vec<_>>()[..] {
        [l, r, proto] if ty(l) && ty(r) && matches!(proto, "udp" | "tcp") => s.to_string(),
        _ => "?".to_string(),
    }
}

fn cand(c: Option<&CandReport>) -> String {
    let Some(c) = c else {
        return "-".to_string();
    };
    let side = |t: &CandCounts| {
        format!(
            "h{}s{}p{}r{}m{}",
            t.h.min(99),
            t.s.min(99),
            t.p.min(99),
            t.r.min(99),
            t.m.min(99)
        )
    };
    format!("{}/{}", side(&c.l), side(&c.r))
}

/// One line per link the browser reported, then one `state=unseen` line per room member it
/// did not mention. `members` are the other peers in the room by the server's own roster.
pub fn format_conn_lines(
    r: &ConnReport,
    ctx: &LineCtx,
    t_ms: u64,
    members: &[String],
) -> Vec<Line> {
    let signaling = token(&r.signaling);
    let head = format!(
        "[conn] t={} room={} side={} role={} peer={} browser={}/{} device={} signaling={} turn={} trigger={}",
        fmt_call_time(t_ms),
        ctx.room,
        ctx.side,
        ctx.role,
        ctx.peer,
        token(&r.browser.name),
        r.browser.major.map_or("-".to_string(), |m| m.to_string()),
        device(r.browser.device.as_deref()),
        signaling,
        turn(r.turn.as_deref()),
        token(&r.trigger),
    );
    let signaling_bad = signaling != "open";

    let mut lines: Vec<Line> = r
        .links
        .iter()
        .map(|l| {
            let state = token(&l.state);
            let absent = !members.iter().any(|m| *m == l.p);
            // The browser only sends `stuck`, `blank`, or `paused` once it has held for two ticks.
            let decode = vdec(&l.vdec);
            let play = vplay(&l.vplay);
            Line {
                warn: signaling_bad
                    || state != "connected"
                    || absent
                    || decode == "stuck"
                    || play == "blank"
                    || play == "paused",
                text: format!(
                    "{head} | other={} state={state} ice={} path={} verdict={} pair={} cand={} audio={} video={} vcodec={} vdec={decode} vfps={} vfreeze={} qlim={} vplay={play} dials={} drops={} offer={}{}",
                    short_id(&l.p),
                    token(&l.ice),
                    token(&l.path),
                    verdict(l.verdict.as_deref()),
                    pair(l.pair.as_deref()),
                    cand(l.cand.as_ref()),
                    flow(&l.audio),
                    flow(&l.video),
                    vcodec(&l.vcodec),
                    opt_cap(l.vfps.map(u32::from), 999),
                    opt_cap(l.vfreeze, 9999),
                    qlim(&l.qlim),
                    l.dials,
                    l.drops.min(999),
                    token(&l.offer),
                    if absent { " room=absent" } else { "" },
                ),
            }
        })
        .collect();

    lines.extend(
        members
            .iter()
            .filter(|m| !r.links.iter().any(|l| l.p == **m))
            .map(|m| Line {
                warn: true,
                text: format!("{head} | other={} state=unseen", short_id(m)),
            }),
    );

    if lines.is_empty() {
        lines.push(Line {
            warn: signaling_bad,
            text: format!("{head} | other=-"),
        });
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    const CTX: LineCtx = LineCtx {
        room: "22",
        side: "client",
        role: "guest",
        peer: "22-15-ba",
    };

    const LINK_57: &str = r#"{"p":"22-15-57aa-1111","state":"connected","ice":"connected","path":"direct","audio":"send+recv","video":"send+recv","vcodec":"vp8","vdec":"ok","vfps":24,"vfreeze":0,"qlim":"none","vplay":"ok","dials":1,"drops":0,"offer":"ours"}"#;
    const LINK_C9: &str = r#"{"p":"22-15-c9bb-2222","state":"connected","ice":"connected","path":"relay","audio":"recv","video":"none","dials":0,"offer":"theirs"}"#;

    fn report_with(links: &[&str], signaling: &str) -> ConnReport {
        let json = format!(
            r#"{{"type":"conn-report","v":1,"trigger":"change","signaling":"{signaling}","browser":{{"name":"chrome","major":131}},"links":[{}]}}"#,
            links.join(",")
        );
        parse_conn_report(&json).expect("valid report")
    }

    fn members(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn device_is_printed_and_anything_unknown_is_a_dash() {
        let with = |d: &str| {
            let json = format!(
                r#"{{"trigger":"change","signaling":"open","browser":{{"name":"samsung","major":27{d}}},"links":[]}}"#
            );
            format_conn_lines(&parse_conn_report(&json).unwrap(), &CTX, 0, &[])[0]
                .text
                .clone()
        };
        assert!(with(r#","device":"phone""#).contains(" browser=samsung/27 device=phone "));
        assert!(with(r#","device":"tablet""#).contains(" device=tablet "));
        assert!(with(r#","device":"desktop""#).contains(" device=desktop "));
        assert!(with("").contains(" device=- "));
        assert!(with(r#","device":"SM-G991B""#).contains(" device=- "));
    }

    #[test]
    fn parse_rejects_oversize_and_wrong_types() {
        let big = format!(r#"{{"pad":"{}"}}"#, "x".repeat(MAX_REPORT_BYTES));
        assert!(parse_conn_report(&big).is_none());
        let wrong = r#"{"trigger":"change","signaling":"open","browser":{"name":"chrome","major":"131"},"links":[]}"#;
        assert!(parse_conn_report(wrong).is_none());
    }

    #[test]
    fn caps_links_at_8() {
        let r = report_with(&[LINK_57; 12], "open");
        assert_eq!(r.links.len(), MAX_LINKS);
    }

    #[test]
    fn one_line_per_link_three_person_call() {
        let r = report_with(&[LINK_57, LINK_C9], "open");
        let lines = format_conn_lines(
            &r,
            &CTX,
            12_000,
            &members(&["22-15-57aa-1111", "22-15-c9bb-2222"]),
        );
        assert_eq!(lines.len(), 2);
        assert_eq!(
            lines[0],
            Line {
                warn: false,
                text: "[conn] t=0m12s room=22 side=client role=guest peer=22-15-ba browser=chrome/131 device=- signaling=open turn=unknown trigger=change | other=7aa-1111 state=connected ice=connected path=direct verdict=- pair=- cand=- audio=send+recv video=send+recv vcodec=vp8 vdec=ok vfps=24 vfreeze=0 qlim=none vplay=ok dials=1 drops=0 offer=ours".to_string(),
            }
        );
        assert!(lines[1]
            .text
            .ends_with("| other=9bb-2222 state=connected ice=connected path=relay verdict=- pair=- cand=- audio=recv video=none vcodec=- vdec=- vfps=- vfreeze=- qlim=- vplay=- dials=0 drops=0 offer=theirs"));
    }

    #[test]
    fn member_missing_from_report_logs_unseen_warn() {
        let r = report_with(&[], "connecting");
        let lines = format_conn_lines(&r, &CTX, 360_000, &members(&["22-15-57aa-1111"]));
        assert_eq!(lines.len(), 1);
        assert!(lines[0].warn);
        assert_eq!(
            lines[0].text,
            "[conn] t=6m00s room=22 side=client role=guest peer=22-15-ba browser=chrome/131 device=- signaling=connecting turn=unknown trigger=change | other=7aa-1111 state=unseen"
        );
    }

    #[test]
    fn reported_peer_not_in_room_marks_room_absent() {
        let r = report_with(&[LINK_57], "open");
        let lines = format_conn_lines(&r, &CTX, 0, &[]);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].warn);
        assert!(lines[0].text.ends_with("offer=ours room=absent"));
    }

    #[test]
    fn alone_logs_other_dash() {
        let r = report_with(&[], "open");
        let lines = format_conn_lines(&r, &CTX, 0, &[]);
        assert_eq!(lines.len(), 1);
        assert!(!lines[0].warn);
        assert!(lines[0].text.ends_with("trigger=change | other=-"));
    }

    #[test]
    fn warn_follows_link_state_and_signaling_not_media() {
        let relay_recv_only = report_with(&[LINK_C9], "open");
        let m = members(&["22-15-c9bb-2222"]);
        assert!(!format_conn_lines(&relay_recv_only, &CTX, 0, &m)[0].warn);

        let failed = LINK_C9.replace(r#""state":"connected""#, r#""state":"failed""#);
        let failed = report_with(&[failed.as_str()], "open");
        assert!(format_conn_lines(&failed, &CTX, 0, &m)[0].warn);

        let down = report_with(&[LINK_C9], "down");
        assert!(format_conn_lines(&down, &CTX, 0, &m)[0].warn);
    }

    #[test]
    fn vdec_stuck_line_matches_example_and_warns() {
        let link = r#"{"p":"22-15-ba11-3333","state":"connected","ice":"connected","path":"relay","audio":"send+recv","video":"send+recv","vcodec":"vp8","vdec":"stuck","dials":1,"offer":"ours"}"#;
        let r = report_with(&[link], "open");
        let lines = format_conn_lines(&r, &CTX, 0, &members(&["22-15-ba11-3333"]));
        assert!(lines[0].warn);
        assert!(lines[0].text.ends_with("| other=a11-3333 state=connected ice=connected path=relay verdict=- pair=- cand=- audio=send+recv video=send+recv vcodec=vp8 vdec=stuck vfps=- vfreeze=- qlim=- vplay=- dials=1 drops=0 offer=ours"));
    }

    #[test]
    fn vplay_blank_and_paused_warn_and_qlim_drops_format() {
        let link = LINK_57
            .replace(r#""vplay":"ok""#, r#""vplay":"blank""#)
            .replace(r#""qlim":"none""#, r#""qlim":"bandwidth""#)
            .replace(r#""drops":0"#, r#""drops":2"#);
        let r = report_with(&[link.as_str()], "open");
        let line = &format_conn_lines(&r, &CTX, 0, &members(&["22-15-57aa-1111"]))[0];
        assert!(line.warn);
        assert!(line
            .text
            .contains("vfps=24 vfreeze=0 qlim=bandwidth vplay=blank dials=1 drops=2"));

        let paused = LINK_57.replace(r#""vplay":"ok""#, r#""vplay":"paused""#);
        let r = report_with(&[paused.as_str()], "open");
        assert!(format_conn_lines(&r, &CTX, 0, &members(&["22-15-57aa-1111"]))[0].warn);
    }

    #[test]
    fn vcodec_vdec_default_to_dash_and_never_warn() {
        let r = report_with(&[LINK_C9], "open");
        let line = &format_conn_lines(&r, &CTX, 0, &members(&["22-15-c9bb-2222"]))[0];
        assert!(!line.warn);
        assert!(line.text.contains("vcodec=- vdec=-"));
    }

    #[test]
    fn vcodec_vdec_outside_fixed_set_print_question_mark() {
        let link = LINK_57
            .replace(r#""vcodec":"vp8""#, r#""vcodec":"video/VP8; Juan""#)
            .replace(r#""vdec":"ok""#, r#""vdec":"maybe""#);
        let r = report_with(&[link.as_str()], "open");
        let line = &format_conn_lines(&r, &CTX, 0, &members(&["22-15-57aa-1111"]))[0];
        assert!(line.text.contains("vcodec=? vdec=?"), "{}", line.text);
    }

    #[test]
    fn browser_name_and_major_sanitised() {
        let json = r#"{"trigger":"change","signaling":"open","browser":{"name":"Juan 1.2.3","major":null},"links":[]}"#;
        let r = parse_conn_report(json).unwrap();
        let line = &format_conn_lines(&r, &CTX, 0, &[])[0];
        assert!(line.text.contains("browser=?/-"));
        let huge = r#"{"trigger":"change","signaling":"open","browser":{"name":"chrome","major":99999},"links":[]}"#;
        assert!(parse_conn_report(huge).is_none());
    }

    #[test]
    fn no_npub_ip_or_name_in_lines() {
        let link = LINK_57
            .replace("22-15-57aa-1111", "npub1qyzzhe7gnjfnwyfthzazfw")
            .replace(r#""path":"direct""#, r#""path":"192.168.1.5""#)
            .replace(r#""state":"connected""#, r#""state":"Juan Dela Cruz""#)
            .replace(r#""audio":"send+recv""#, r#""audio":"Juan's AirPods""#);
        let r = report_with(&[link.as_str()], "open");
        for line in format_conn_lines(&r, &CTX, 0, &[]) {
            assert!(!line.text.contains("npub1qyzzhe7"), "{}", line.text);
            assert!(!line.text.contains("192.168"), "{}", line.text);
            assert!(!line.text.contains("Juan"), "{}", line.text);
        }
    }

    const LINK_DIAG: &str = r#"{"p":"22-15-57aa-1111","state":"failed","ice":"failed","path":"unknown","audio":"none","video":"none","dials":2,"offer":"theirs","verdict":"symmetric-nat-or-hairpin","pair":null,"cand":{"l":{"h":1,"s":1,"p":0,"r":0,"m":1},"r":{"h":1,"s":1,"p":0,"r":0,"m":0}}}"#;

    fn diag_report(links: &[&str], turn: &str) -> ConnReport {
        let json = format!(
            r#"{{"type":"conn-report","v":1,"trigger":"change","signaling":"open","turn":"{turn}","browser":{{"name":"chrome","major":131}},"links":[{}]}}"#,
            links.join(",")
        );
        parse_conn_report(&json).expect("valid report")
    }

    #[test]
    fn formats_verdict_pair_cand_and_turn() {
        let r = diag_report(&[LINK_DIAG], "no");
        let line = &format_conn_lines(&r, &CTX, 0, &members(&["22-15-57aa-1111"]))[0];
        assert!(line.warn);
        assert!(
            line.text.contains("signaling=open turn=no trigger=change"),
            "{}",
            line.text
        );
        assert!(
            line.text.contains("path=unknown verdict=symmetric-nat-or-hairpin pair=- cand=h1s1p0r0m1/h1s1p0r0m0 audio=none"),
            "{}",
            line.text
        );

        let lan = LINK_57.replace(
            r#""offer":"ours"}"#,
            r#""offer":"ours","verdict":"connected-lan","pair":"host/host/udp","cand":{"l":{"h":2,"s":0,"p":0,"r":0,"m":2},"r":{"h":1,"s":0,"p":0,"r":0,"m":0}}}"#,
        );
        let r = diag_report(&[lan.as_str()], "yes");
        let line = &format_conn_lines(&r, &CTX, 0, &members(&["22-15-57aa-1111"]))[0];
        assert!(!line.warn);
        assert!(line.text.contains("turn=yes"));
        assert!(
            line.text
                .contains("verdict=connected-lan pair=host/host/udp cand=h2s0p0r0m2/h1s0p0r0m0"),
            "{}",
            line.text
        );
    }

    #[test]
    fn keeps_long_verdict() {
        let link = LINK_DIAG.replace("symmetric-nat-or-hairpin", "relay-allocated-still-failed");
        let r = diag_report(&[link.as_str()], "yes");
        let line = &format_conn_lines(&r, &CTX, 0, &members(&["22-15-57aa-1111"]))[0];
        assert!(
            line.text.contains("verdict=relay-allocated-still-failed"),
            "{}",
            line.text
        );
    }

    #[test]
    fn unknown_verdict_and_pair_become_question_mark() {
        let link = LINK_DIAG
            .replace("symmetric-nat-or-hairpin", "Juan Dela Cruz")
            .replace(r#""pair":null"#, r#""pair":"host/192.168.1.5/udp""#);
        let r = diag_report(&[link.as_str()], "maybe");
        let line = &format_conn_lines(&r, &CTX, 0, &members(&["22-15-57aa-1111"]))[0];
        assert!(line.text.contains("turn=? "), "{}", line.text);
        assert!(line.text.contains("verdict=? pair=? "), "{}", line.text);
        assert!(!line.text.contains("Juan") && !line.text.contains("192.168"));
    }

    #[test]
    fn old_report_without_new_fields_still_parses() {
        let r = report_with(&[LINK_57], "open");
        let line = &format_conn_lines(&r, &CTX, 0, &members(&["22-15-57aa-1111"]))[0];
        assert!(line
            .text
            .contains("signaling=open turn=unknown trigger=change"));
        assert!(line
            .text
            .contains("path=direct verdict=- pair=- cand=- audio="));
    }

    #[test]
    fn cand_counts_capped_at_99() {
        let link = LINK_DIAG.replace(r#""l":{"h":1,"#, r#""l":{"h":4000,"#);
        let r = diag_report(&[link.as_str()], "no");
        let line = &format_conn_lines(&r, &CTX, 0, &members(&["22-15-57aa-1111"]))[0];
        assert!(line.text.contains("cand=h99s1p0r0m1/"), "{}", line.text);
    }

    #[test]
    fn full_8_link_report_with_real_length_ids_fits_max_bytes() {
        // Real ids are `<room>-<epoch ms>-<uuid v4>`.
        let id = "12345-1733050000000-0f8fad5b-d9cb-469f-a165-70867728950e";
        let link = format!(
            r#"{{"p":"{id}","state":"awaiting-answer","ice":"disconnected","path":"unknown","audio":"send+recv","video":"send+recv","vcodec":"h264","vdec":"stuck","vfps":30,"vfreeze":12,"qlim":"bandwidth","vplay":"paused","dials":12,"drops":4,"offer":"theirs","verdict":"relay-allocated-still-failed","pair":"prflx/relay/tcp","cand":{{"l":{{"h":12,"s":12,"p":12,"r":12,"m":12}},"r":{{"h":12,"s":12,"p":12,"r":12,"m":12}}}}}}"#
        );
        let links = vec![link.as_str(); MAX_LINKS];
        let json = format!(
            r#"{{"type":"conn-report","v":1,"trigger":"periodic","signaling":"connecting","turn":"unknown","browser":{{"name":"firefox-ios","major":133}},"links":[{}]}}"#,
            links.join(",")
        );
        assert!(json.len() <= MAX_REPORT_BYTES, "{} bytes", json.len());
        assert_eq!(
            parse_conn_report(&json).expect("parses").links.len(),
            MAX_LINKS
        );
    }
}
