//! Which public relays get this server's badges and roster, in what order, and how much each
//! takes: events a minute, event size and tags. Four core relays always go first, then backups;
//! relays not yet verified, or that refuse us, get nothing. This runs whenever a lawyer's badge or
//! the roster is published; when it is wrong, users report a badge that shows in some apps but
//! not others, or a roster that is missing from a relay.

/// Where a relay stands. Within a tier, relays are tried in table order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// Always published to, even when not configured.
    Core,
    Backup,
    /// Took our events once, but not yet trusted: never published to until verified again.
    Candidate,
    Skip(&'static str),
}

impl Tier {
    pub fn is_used(self) -> bool {
        matches!(self, Tier::Core | Tier::Backup)
    }
}

/// What one relay takes. Numbers come from its NIP-11 document and the relay tests recorded in
/// `docs/lawyers/bulk-lawyer-accounts.md`; rates are kept under what was measured, because
/// noteguard relays IP-ban a sender that keeps hitting the limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RelayPolicy {
    pub url: &'static str,
    pub tier: Tier,
    pub per_minute: u32,
    /// The relay's `max_message_length`: the whole `["EVENT", {...}]` frame, not just the event.
    pub max_message_bytes: usize,
    pub max_tags: usize,
}

/// strfry's default `maxNumTags`; primal and relay.nostr.net refused a 2,000-member roster with it.
const STRFRY_TAGS: usize = 2_000;

const fn relay(
    tier: Tier,
    url: &'static str,
    per_minute: u32,
    max_message_bytes: usize,
    max_tags: usize,
) -> RelayPolicy {
    RelayPolicy {
        url,
        tier,
        per_minute,
        max_message_bytes,
        max_tags,
    }
}

const fn core(url: &'static str, per_minute: u32, bytes: usize, tags: usize) -> RelayPolicy {
    relay(Tier::Core, url, per_minute, bytes, tags)
}

const fn backup(url: &'static str, per_minute: u32, bytes: usize, tags: usize) -> RelayPolicy {
    relay(Tier::Backup, url, per_minute, bytes, tags)
}

const fn candidate(url: &'static str, per_minute: u32, bytes: usize, tags: usize) -> RelayPolicy {
    relay(Tier::Candidate, url, per_minute, bytes, tags)
}

const fn skipped(url: &'static str, reason: &'static str) -> RelayPolicy {
    relay(Tier::Skip(reason), url, 0, 0, 0)
}

// Measured from the office address on 2026-12-07 and 2026-12-09 (`bulk-lawyer-accounts.md`).
// Rates sit at or under the fastest pace a relay took without refusing. Core and its order are
// the owner's decision of 2026-12-10; a candidate moves up only after re-verification on several
// days, because fountain.fm's one good day was not enough to trust it.
const POLICIES: &[RelayPolicy] = &[
    // Took 30/min; took 5,000 members on 12-07 but timed out on them on 12-09.
    core("wss://relay.snort.social", 30, 262_144, 100_000),
    // Refuses past 60 events a minute per key; took 30/min.
    core("wss://relay.nostr.net", 30, 262_144, STRFRY_TAGS),
    // noteguard: ~6 notes a minute per IP, then an IP ban after repeated refusals. Took 5,000
    // members; refused 10,001 tags.
    core("wss://relay.damus.io", 5, 1_000_000, 10_000),
    // Not a kernel default, so it is added here. Took 30/min and 1,999 members.
    core("wss://relay.nostrcheck.me", 30, 262_144, STRFRY_TAGS),
    // Timed out after 1-3 events at 6/min on 12-09, though it took 55/min on 12-07: kept below.
    backup("wss://relay.primal.net", 4, 1_000_000, STRFRY_TAGS),
    backup("wss://nos.lol", 5, 131_072, STRFRY_TAGS),
    backup("wss://nostr.mom", 5, 131_072, STRFRY_TAGS),
    // Took a badge on 12-09 (refused on 12-07 as outside its web of trust); refuses past ~64 KB.
    backup("wss://offchain.pub", 5, 65_536, STRFRY_TAGS),
    // Took a 10,000-member roster and 30/min.
    candidate("wss://relay.fountain.fm", 30, 1_000_000, 20_000),
    // Took 5,000 members, timed out on 10,000; rate not measured.
    candidate("wss://relay.ditto.pub", 5, 400_000, 10_000),
    candidate("wss://nostr.bitcoiner.social", 5, 65_536, STRFRY_TAGS),
    candidate("wss://nostr.data.haus", 5, 65_536, STRFRY_TAGS),
    skipped(
        "wss://relay.nostrplebs.com",
        "accepts only its own NIP-05 users",
    ),
    skipped(
        "wss://nostr.oxtr.dev",
        "out of disk space (2026-12-07, 2026-12-09)",
    ),
    skipped(
        "wss://nostr-pub.wellorder.net",
        "down (HTTP 503 on 2026-12-07, connection failed on 2026-12-09)",
    ),
    skipped("wss://relay.coinos.io", "blocks kind 30777"),
];

/// For a relay not in the table, such as one from `HOST_BADGE_RELAYS`: the operator chose it, so
/// it is used, but last, and slow and small enough for any public relay.
const UNKNOWN: RelayPolicy = backup("", 5, 65_536, 1_000);

/// Room for `["EVENT",` and the closing bracket around the event's JSON.
const FRAME_BYTES: usize = 16;

fn normalize(url: &str) -> String {
    url.trim().trim_end_matches('/').to_ascii_lowercase()
}

/// Table position, or past the end for a relay not in the table.
fn lookup(url: &str) -> (usize, RelayPolicy) {
    let key = normalize(url);
    POLICIES
        .iter()
        .enumerate()
        .find(|(_, p)| p.url == key)
        .map(|(i, p)| (i, *p))
        .unwrap_or((POLICIES.len(), UNKNOWN))
}

pub fn policy_for(url: &str) -> RelayPolicy {
    lookup(url).1
}

/// The relays to publish to, in the order to try them: core relays first (added when not
/// configured), then backups, then relays not in the table; candidates and skipped relays left
/// out. Configured URLs stay as spelled, because readers match them exactly.
pub fn publish_order(relays: &[String]) -> Vec<String> {
    let configured: Vec<String> = relays.iter().map(|r| normalize(r)).collect();
    let missing_core = POLICIES
        .iter()
        .filter(|p| p.tier == Tier::Core && !configured.contains(&p.url.to_string()))
        .map(|p| p.url.to_string());
    let mut kept: Vec<(bool, usize, usize, String)> = relays
        .iter()
        .cloned()
        .chain(missing_core)
        .enumerate()
        .filter_map(|(i, url)| {
            let (row, p) = lookup(&url);
            p.tier
                .is_used()
                .then_some((p.tier != Tier::Core, row, i, url))
        })
        .collect();
    kept.sort_by_key(|(not_core, row, i, _)| (*not_core, *row, *i));
    kept.into_iter().map(|(_, _, _, url)| url).collect()
}

pub fn fits(policy: &RelayPolicy, event_bytes: usize, tags: usize) -> bool {
    event_bytes + FRAME_BYTES <= policy.max_message_bytes && tags <= policy.max_tags
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    const CORE: [&str; 4] = [
        "wss://relay.snort.social",
        "wss://relay.nostr.net",
        "wss://relay.damus.io",
        "wss://relay.nostrcheck.me",
    ];

    fn with_core(rest: &[&str]) -> Vec<String> {
        s(&CORE).into_iter().chain(s(rest)).collect()
    }

    #[test]
    fn core_relays_come_first_in_handover_order() {
        let mut defaults: Vec<String> = s(moreinlaw_kernel::params::DEFAULT_RELAYS);
        defaults.reverse();
        assert_eq!(
            publish_order(&defaults),
            with_core(&[
                "wss://relay.primal.net",
                "wss://nos.lol",
                "wss://nostr.mom",
                "wss://offchain.pub",
            ])
        );
    }

    #[test]
    fn core_relays_are_added_when_not_configured() {
        assert_eq!(
            publish_order(&s(&["wss://own.example"])),
            with_core(&["wss://own.example"])
        );
    }

    #[test]
    fn configured_spelling_of_a_core_relay_is_kept() {
        let order = publish_order(&s(&["wss://relay.damus.io/"]));
        assert_eq!(
            order,
            s(&[
                "wss://relay.snort.social",
                "wss://relay.nostr.net",
                "wss://relay.damus.io/",
                "wss://relay.nostrcheck.me",
            ])
        );
    }

    #[test]
    fn candidates_are_never_published_to() {
        let order = publish_order(&s(&[
            "wss://relay.fountain.fm",
            "wss://relay.ditto.pub",
            "wss://nostr.bitcoiner.social",
            "wss://nostr.data.haus",
        ]));
        assert_eq!(order, with_core(&[]));
    }

    #[test]
    fn unknown_relay_goes_after_listed_backups() {
        let order = publish_order(&s(&[
            "wss://own.example",
            "wss://nos.lol",
            "wss://offchain.pub",
        ]));
        assert_eq!(
            order,
            with_core(&["wss://nos.lol", "wss://offchain.pub", "wss://own.example"])
        );
    }

    #[test]
    fn skipped_relays_are_left_out() {
        let order = publish_order(&s(&[
            "wss://relay.coinos.io",
            "wss://own.example",
            "wss://nostr.oxtr.dev/",
            "wss://other.example",
        ]));
        assert_eq!(
            order,
            with_core(&["wss://own.example", "wss://other.example"])
        );
    }

    #[test]
    fn unknown_relay_gets_conservative_default() {
        let p = policy_for("wss://own.example");
        assert_eq!(p.tier, Tier::Backup);
        assert!(p.per_minute <= 6);
        assert!(p.max_message_bytes <= 65_536);
    }

    #[test]
    fn policy_lookup_ignores_trailing_slash() {
        assert_eq!(policy_for("wss://Relay.Snort.Social/").tier, Tier::Core);
    }

    #[test]
    fn roster_fits_by_bytes_and_tags() {
        // About 72 bytes per `p` tag, measured on real rosters.
        let roster = |members: usize| (members * 72 + 200, members + 1);
        let snort = policy_for("wss://relay.snort.social");
        let primal = policy_for("wss://relay.primal.net");
        let damus = policy_for("wss://relay.damus.io");
        let (b, t) = roster(5_000);
        assert!(!fits(&snort, b, t), "timed out on 2026-12-09");
        assert!(!fits(&primal, b, t));
        assert!(fits(&damus, b, t));
        let (b, t) = roster(1_999);
        assert!(fits(&primal, b, t));
        assert!(fits(&snort, b, t));
        let (b, t) = roster(10_000);
        assert!(!fits(&damus, b, t));
        assert!(fits(&policy_for("wss://relay.fountain.fm"), b, t));
    }
}
