//! Keeps this server under every relay's write limit, so no relay bans its address. Each relay
//! gets its own allowance of events a minute, all relays together share one overall allowance,
//! and a relay that answers "rate-limited" or "banned" is left alone until it should have
//! forgiven us. This runs whenever a badge or the roster is published; when it fails, badges stop
//! appearing on one relay for an hour or more.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::relay_policy::policy_for;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    RateLimited,
    Banned,
    /// Not connected, or no answer in time: retried after a short wait, but still counted.
    Unreachable,
    Other,
}

/// Reads a relay's refusal. Relays word it differently (noteguard's sample config says
/// `rate-limit:`, relay.nostr.net "too many events"), so this matches the words, not only the
/// NIP-01 prefix. A ban is checked first: noteguard's ban message also mentions the rate limit.
pub fn classify(message: &str) -> Refusal {
    let m = message.to_ascii_lowercase();
    if m.contains("banned") {
        Refusal::Banned
    } else if m.contains("rate-limit") || m.contains("rate limit") || m.contains("too many events")
    {
        Refusal::RateLimited
    } else if m.contains("not connected") || m.contains("timeout") || m.contains("timed out") {
        Refusal::Unreachable
    } else {
        Refusal::Other
    }
}

const RATE_LIMITED_COOL_DOWN: Duration = Duration::from_secs(60);
/// noteguard's default `ban_duration_secs`.
const BANNED_COOL_DOWN: Duration = Duration::from_secs(3_600);

/// How long a relay is left alone after this refusal; None = not a request to wait.
pub fn cool_down(refusal: Refusal) -> Option<Duration> {
    match refusal {
        Refusal::Banned => Some(BANNED_COOL_DOWN),
        // Without a wait, every badge tried a dead relay first and sat out its timeout.
        Refusal::RateLimited | Refusal::Unreachable => Some(RATE_LIMITED_COOL_DOWN),
        Refusal::Other => None,
    }
}

/// Events a minute from this server to all relays together. Every relay sees the same address,
/// and the per-relay limits add up to 114 a minute, more than this server should ever push at
/// once.
const OVERALL_PER_MINUTE: u32 = 60;

#[derive(Clone, Copy)]
struct Bucket {
    tokens: f64,
    at: Instant,
}

pub struct Pacer {
    started: Instant,
    overall: Bucket,
    buckets: HashMap<String, Bucket>,
    cooling_until: HashMap<String, Instant>,
    definition_sent: HashSet<String>,
}

fn key(url: &str) -> String {
    url.trim().trim_end_matches('/').to_ascii_lowercase()
}

/// `(burst, refill per second)`. Burst plus a minute of refill equals the policy's per-minute
/// number, so no 60-second window ever holds more: noteguard counts a sliding minute, and a
/// bucket holding a full minute that also refills a full minute let twice through. A burst of
/// three lets a badge, the NIP-58 definition and the award leave together; with a burst of one
/// the badge took the only room and the definition never went. Capped at half the limit, because
/// the burst is paid for out of a slow relay's steady rate.
fn shape_for(per_minute: u32) -> (f64, f64) {
    let burst = (per_minute / 2).clamp(1, 3).min(per_minute) as f64;
    (burst, (per_minute as f64 - burst).max(0.0) / 60.0)
}

fn shape(url: &str) -> (f64, f64) {
    shape_for(policy_for(url).per_minute)
}

/// The most events one reservation on this relay can hold.
pub fn burst(url: &str) -> u32 {
    shape(url).0 as u32
}

fn refill(bucket: Bucket, (burst, rate): (f64, f64), now: Instant) -> f64 {
    let elapsed = now.saturating_duration_since(bucket.at).as_secs_f64();
    (bucket.tokens + elapsed * rate).min(burst)
}

fn wait_for(n: f64, tokens: f64, rate: f64) -> Duration {
    Duration::from_secs_f64(((n - tokens) / rate).max(0.0))
}

impl Pacer {
    /// Every relay starts empty, so a backend restarting in a loop sends nothing extra.
    pub fn new(started: Instant) -> Self {
        Self {
            started,
            overall: Bucket {
                tokens: 0.0,
                at: started,
            },
            buckets: HashMap::new(),
            cooling_until: HashMap::new(),
            definition_sent: HashSet::new(),
        }
    }

    fn tokens(&self, url: &str, now: Instant) -> f64 {
        let bucket = self.buckets.get(&key(url)).copied().unwrap_or(Bucket {
            tokens: 0.0,
            at: self.started,
        });
        refill(bucket, shape(url), now)
    }

    fn overall_tokens(&self, now: Instant) -> f64 {
        refill(self.overall, shape_for(OVERALL_PER_MINUTE), now)
    }

    fn cooling(&self, url: &str, now: Instant) -> Option<Duration> {
        self.cooling_until
            .get(&key(url))
            .and_then(|until| until.checked_duration_since(now))
            .filter(|d| !d.is_zero())
    }

    /// Takes one event's allowance from the relay and from the overall cap, or says how long
    /// until both have one. Neither is spent unless both have room, so a relay held back by the
    /// overall cap keeps its own room for when the cap refills.
    pub fn try_take(&mut self, url: &str, now: Instant) -> Result<(), Duration> {
        self.try_take_n(url, 1, now)
    }

    /// Like `try_take`, for `n` events that must leave together: all of them or none.
    pub fn try_take_n(&mut self, url: &str, n: u32, now: Instant) -> Result<(), Duration> {
        if let Some(wait) = self.cooling(url, now) {
            return Err(wait);
        }
        let (_, rate) = shape(url);
        if rate <= 0.0 {
            return Err(BANNED_COOL_DOWN);
        }
        let n = n as f64;
        let (_, overall_rate) = shape_for(OVERALL_PER_MINUTE);
        let tokens = self.tokens(url, now);
        let overall = self.overall_tokens(now);
        if tokens >= n && overall >= n {
            self.buckets.insert(
                key(url),
                Bucket {
                    tokens: tokens - n,
                    at: now,
                },
            );
            self.overall = Bucket {
                tokens: overall - n,
                at: now,
            };
            Ok(())
        } else {
            Err(wait_for(n, tokens, rate).max(wait_for(n, overall, overall_rate)))
        }
    }

    /// Returns room reserved for events that were never sent.
    pub fn give_back(&mut self, url: &str, n: u32, now: Instant) {
        let n = n as f64;
        let tokens = (self.tokens(url, now) + n).min(shape(url).0);
        self.buckets.insert(key(url), Bucket { tokens, at: now });
        self.overall = Bucket {
            tokens: (self.overall_tokens(now) + n).min(shape_for(OVERALL_PER_MINUTE).0),
            at: now,
        };
    }

    pub fn refused(&mut self, url: &str, refusal: Refusal, now: Instant) {
        let Some(cool_down) = cool_down(refusal) else {
            return;
        };
        self.cooling_until.insert(key(url), now + cool_down);
        self.buckets.insert(
            key(url),
            Bucket {
                tokens: 0.0,
                at: now,
            },
        );
    }

    pub fn available(&self, url: &str, now: Instant) -> u32 {
        if self.cooling(url, now).is_some() {
            return 0;
        }
        self.tokens(url, now).min(self.overall_tokens(now)).floor() as u32
    }

    pub fn available_overall(&self, now: Instant) -> u32 {
        self.overall_tokens(now).floor() as u32
    }

    /// The NIP-58 badge definition is the same event for every badge, so each relay needs it once
    /// per process, not once per badge; it is marked only once a relay took it.
    pub fn needs_definition(&self, url: &str) -> bool {
        !self.definition_sent.contains(&key(url))
    }

    pub fn definition_sent(&mut self, url: &str) {
        self.definition_sent.insert(key(url));
    }
}

pub fn pacer() -> &'static Mutex<Pacer> {
    static PACER: OnceLock<Mutex<Pacer>> = OnceLock::new();
    PACER.get_or_init(|| Mutex::new(Pacer::new(Instant::now())))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAMUS: &str = "wss://relay.damus.io";

    #[test]
    fn never_more_than_per_minute_in_any_minute() {
        // noteguard counts notes per minute per IP; a bucket that holds a full minute and refills
        // at the same rate allows twice that in one window, which is what earns a ban.
        for relay in [
            "wss://relay.damus.io",
            "wss://relay.snort.social",
            "wss://relay.primal.net",
        ] {
            let t0 = Instant::now();
            let mut p = Pacer::new(t0);
            let mut sent: Vec<Instant> = Vec::new();
            for step in 0..6_000 {
                let now = t0 + Duration::from_millis(step * 100);
                if p.try_take(relay, now).is_ok() {
                    sent.push(now);
                }
            }
            let limit = policy_for(relay).per_minute as usize;
            for (i, start) in sent.iter().enumerate() {
                let in_window = sent[i..]
                    .iter()
                    .take_while(|t| t.duration_since(*start) < Duration::from_secs(60))
                    .count();
                assert!(in_window <= limit, "{relay}: {in_window} in a minute");
            }
            // The burst is paid for out of the steady rate: damus sends 4 a minute, snort 28.
            assert!(
                sent.len() >= (limit - 2) * 9,
                "{relay}: still sends at close to its rate"
            );
        }
    }

    #[test]
    fn badge_definition_and_award_fit_in_one_reservation() {
        // With a burst of one, the badge took the only room and the NIP-58 definition never went.
        assert_eq!(burst("wss://relay.snort.social"), 3);
        assert_eq!(burst(DAMUS), 2);
        assert_eq!(burst("wss://relay.primal.net"), 2);
        assert_eq!(burst("wss://unknown.example"), 2);
    }

    #[test]
    fn a_refused_badge_gives_back_its_nip58_share() {
        // Without this, a badge refused by its first relay spent the whole overall burst and
        // could not try the next relay in the same run.
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        let snort = "wss://relay.snort.social";
        let full = t0 + Duration::from_secs(60);
        assert!(p.try_take_n(snort, 3, full).is_ok());
        assert_eq!(p.available_overall(full), 0);
        p.give_back(snort, 2, full);
        assert_eq!(p.available_overall(full), 2);
        assert!(p.try_take_n(DAMUS, 2, full).is_ok());
    }

    #[test]
    fn try_take_n_spends_nothing_without_room_for_all() {
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        let snort = "wss://relay.snort.social";
        let full = t0 + Duration::from_secs(60);
        assert!(p.try_take(snort, full).is_ok());
        assert!(p.try_take_n(snort, 3, full).is_err());
        assert_eq!(
            p.available(snort, full),
            2,
            "a refused reservation spends nothing"
        );
        assert!(p.try_take_n(snort, 2, full).is_ok());
        assert_eq!(p.available(snort, full), 0);
    }

    #[test]
    fn reserving_a_full_burst_never_exceeds_per_minute() {
        for relay in [DAMUS, "wss://relay.snort.social", "wss://relay.primal.net"] {
            let t0 = Instant::now();
            let mut p = Pacer::new(t0);
            let mut sent: Vec<Instant> = Vec::new();
            for step in 0..6_000 {
                let now = t0 + Duration::from_millis(step * 100);
                let n = if step % 3 == 0 { burst(relay) } else { 1 };
                if p.try_take_n(relay, n, now).is_ok() {
                    sent.extend(std::iter::repeat_n(now, n as usize));
                }
            }
            let limit = policy_for(relay).per_minute as usize;
            assert!(max_in_any_minute(&sent) <= limit, "{relay}");
        }
    }

    fn max_in_any_minute(sent: &[Instant]) -> usize {
        (0..sent.len())
            .map(|i| {
                sent[i..]
                    .iter()
                    .take_while(|t| t.duration_since(sent[i]) < Duration::from_secs(60))
                    .count()
            })
            .max()
            .unwrap_or(0)
    }

    #[test]
    fn never_more_than_overall_per_minute_across_relays() {
        let relays = crate::components::services::relay_policy::publish_order(&[]);
        let relays: Vec<String> = relays
            .into_iter()
            .chain(
                [
                    "wss://relay.primal.net",
                    "wss://nos.lol",
                    "wss://nostr.mom",
                    "wss://offchain.pub",
                ]
                .map(String::from),
            )
            .collect();
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        let mut all: Vec<Instant> = Vec::new();
        let mut each: HashMap<&str, Vec<Instant>> = HashMap::new();
        for step in 0..6_000 {
            let now = t0 + Duration::from_millis(step * 100);
            for relay in &relays {
                if p.try_take(relay, now).is_ok() {
                    all.push(now);
                    each.entry(relay).or_default().push(now);
                }
            }
        }
        assert!(max_in_any_minute(&all) <= OVERALL_PER_MINUTE as usize);
        assert!(
            all.len() >= (OVERALL_PER_MINUTE as usize - 2) * 9,
            "{}",
            all.len()
        );
        for (relay, sent) in each {
            assert!(max_in_any_minute(&sent) <= policy_for(relay).per_minute as usize);
        }
    }

    #[test]
    fn overall_cap_does_not_spend_a_relays_token_when_full() {
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        let snort = "wss://relay.snort.social";
        let later = t0 + Duration::from_secs(10);
        p.overall = Bucket {
            tokens: 0.0,
            at: later,
        };
        assert!(p.try_take(snort, later).is_err());
        assert!(
            p.buckets.get(&key(snort)).is_none(),
            "snort's room untouched"
        );
        assert_eq!(p.available(snort, later), 0);
        let refilled = later + Duration::from_secs(2);
        assert!(p.try_take(snort, refilled).is_ok());
    }

    #[test]
    fn wait_is_the_longer_of_relay_and_overall() {
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        // At start every bucket is empty: damus (5/min) waits longer than the overall cap.
        let damus_wait = p.try_take(DAMUS, t0).unwrap_err();
        assert!(damus_wait > Duration::from_secs(10), "{damus_wait:?}");
        // snort has room but the overall bucket is empty: the overall wait wins.
        let later = t0 + Duration::from_secs(10);
        p.overall = Bucket {
            tokens: 0.0,
            at: later,
        };
        let snort_wait = p.try_take("wss://relay.snort.social", later).unwrap_err();
        let overall_wait = Duration::from_secs_f64(1.0 / shape_for(OVERALL_PER_MINUTE).1);
        assert!(
            snort_wait.abs_diff(overall_wait) < Duration::from_millis(1),
            "{snort_wait:?} vs {overall_wait:?}"
        );
    }

    #[test]
    fn a_restart_starts_with_nothing_to_send() {
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        assert_eq!(p.available(DAMUS, t0), 0);
        assert!(p.try_take(DAMUS, t0).is_err());
        let first = Duration::from_secs_f64(1.0 / shape(DAMUS).1);
        assert!(p
            .try_take(DAMUS, t0 + first - Duration::from_millis(100))
            .is_err());
        assert!(p
            .try_take(DAMUS, t0 + first + Duration::from_millis(1))
            .is_ok());
    }

    #[test]
    fn rate_limited_cools_down_60s() {
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        p.refused("wss://relay.snort.social/", Refusal::RateLimited, t0);
        let wait = p.try_take("wss://relay.snort.social", t0).unwrap_err();
        assert_eq!(wait, Duration::from_secs(60));
        assert_eq!(
            p.available("wss://relay.snort.social", t0 + Duration::from_secs(59)),
            0
        );
        assert!(p
            .try_take("wss://relay.snort.social", t0 + Duration::from_secs(61))
            .is_ok());
    }

    #[test]
    fn banned_cools_down_an_hour() {
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        p.refused(DAMUS, Refusal::Banned, t0);
        assert_eq!(
            p.try_take(DAMUS, t0).unwrap_err(),
            Duration::from_secs(3_600)
        );
        assert!(p.try_take(DAMUS, t0 + Duration::from_secs(1_800)).is_err());
        assert!(p.try_take(DAMUS, t0 + Duration::from_secs(3_601)).is_ok());
    }

    #[test]
    fn other_refusal_leaves_the_relay_open() {
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        p.refused(DAMUS, Refusal::Other, t0 + Duration::from_secs(20));
        assert!(p.try_take(DAMUS, t0 + Duration::from_secs(20)).is_ok());
    }

    #[test]
    fn unreachable_relay_cools_down_60s() {
        let t0 = Instant::now();
        let mut p = Pacer::new(t0);
        assert_eq!(classify("relay not connected"), Refusal::Unreachable);
        assert_eq!(classify("publish timed out"), Refusal::Unreachable);
        assert_eq!(
            classify("recv message response timeout"),
            Refusal::Unreachable
        );
        p.refused("wss://nos.lol", Refusal::Unreachable, t0);
        assert_eq!(
            p.try_take("wss://nos.lol", t0).unwrap_err(),
            Duration::from_secs(60)
        );
    }

    #[test]
    fn classify_reads_nip01_prefixes() {
        assert_eq!(
            classify("rate-limited: you note too much"),
            Refusal::RateLimited
        );
        assert_eq!(
            classify("rate-limit: you note too much"),
            Refusal::RateLimited
        );
        // noteguard's ban message also mentions rate limits; the ban must win.
        assert_eq!(
            classify("banned: too many rate-limit violations, try again later"),
            Refusal::Banned
        );
        assert_eq!(classify("blocked: not in our web of trust"), Refusal::Other);
        assert_eq!(
            classify("too many events from this key (60/60s)"),
            Refusal::RateLimited
        );
        assert_eq!(classify("invalid: too many tags"), Refusal::Other);
    }

    #[test]
    fn definition_sent_once_per_relay() {
        let mut p = Pacer::new(Instant::now());
        assert!(p.needs_definition("wss://relay.snort.social"));
        assert!(
            p.needs_definition("wss://relay.snort.social"),
            "not sent until marked"
        );
        p.definition_sent("wss://relay.snort.social/");
        assert!(!p.needs_definition("wss://relay.snort.social"));
        assert!(p.needs_definition(DAMUS));
    }
}
