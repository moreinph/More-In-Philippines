//! Publishes this organization's registration so other MoreInLaw instances can find it, and
//! reads what to publish from this instance's settings. When "Publish registration" fails or
//! the organization never shows up elsewhere, a setting named here is missing or malformed.
//!
//! This runs when a Host presses "republish" on its own instance, and at every start on a
//! Standard setup server. The registration's format and the checks on one read back from a relay
//! are shared by every instance and live in the `moreinlaw-kernel` crate (MoreInLaw-Kernel repo,
//! `src/registration.rs`); change them there, never here.

use nostr_sdk::prelude::*;

pub use moreinlaw_kernel::registration::*;

use super::nostr_keys::host_operator_keys;
use super::org_relays::{host_relays, parse_list, publish_events};
use super::relay_policy::{policy_for, publish_order};
use crate::components::errors::ApiError;

/// Signs this Host's registration with its operator key and publishes it to the shared default
/// relays plus its badge relays.
/// Returns the event so the maintainer instance can also list itself without a relay round trip.
pub async fn publish_host_registration() -> Result<Event, ApiError> {
    let keys = host_operator_keys().ok_or_else(|| {
        ApiError::Internal(
            "Host operator key is not configured (HOST_OPERATOR_NSEC unset or invalid)."
                .to_string(),
        )
    })?;
    let input = input_from_lookup(|k| std::env::var(k).ok())
        .map_err(|e| ApiError::Internal(format!("Host registration is not configured: {e}.")))?;
    let event = build_registration_event(&keys, &input).map_err(ApiError::Internal)?;
    // The registration names at most MAX_RELAYS, but every relay this Host uses should hold it.
    publish_events(&keys, &publish_order(&host_relays()), vec![event.clone()])
        .await
        .map_err(ApiError::Internal)?;
    Ok(event)
}

/// Whether to publish at every start (`HOST_REGISTRATION_ON_START=true`). The Standard setup's
/// installer sets it, because a new site has no admin yet to press "republish"; our own servers
/// leave it unset, so the test server never lists itself.
pub fn publish_on_start<F>(get: F) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    get("HOST_REGISTRATION_ON_START").is_some_and(|v| v.trim().eq_ignore_ascii_case("true"))
}

/// Publishes once at start and logs the outcome on one `[REGISTRATION]` line, which install.sh
/// reads back to tell the Host whether the firm can be found. Never fatal: the site serves either way.
pub async fn publish_registration_at_start() {
    match publish_host_registration().await {
        Ok(event) => tracing::info!("[REGISTRATION] published at startup ({})", event.id),
        // Worded without "published": install.sh treats a line containing it as success.
        Err(e) => tracing::warn!("[REGISTRATION] startup publish failed: {e}"),
    }
}

/// Reads the registration a Host's own environment describes (`HOST_ORG_SLUG`, `HOST_ORG_NAME`,
/// `HOST_ORG_URL`, `HOST_API_URL`, `HOST_BADGE_RELAYS`, `HOST_ORG_GEOHASH`, `HOST_ORG_PICTURE`).
pub fn input_from_lookup<F>(get: F) -> Result<RegistrationInput, String>
where
    F: Fn(&str) -> Option<String>,
{
    let optional = |key: &str| {
        get(key)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let required = |key: &str| optional(key).ok_or_else(|| format!("{key} is not set"));

    let mut input = RegistrationInput {
        slug: required("HOST_ORG_SLUG")?,
        name: required("HOST_ORG_NAME")?,
        portal_url: required("HOST_ORG_URL")?,
        api_url: optional("HOST_API_URL"),
        // Own relays first, then defaults up to MAX_RELAYS, so peers learn the Host's own
        // relays while at least one default is always listed.
        relays: listed_relays(&parse_list(get("HOST_BADGE_RELAYS"))),
        geohash: optional("HOST_ORG_GEOHASH"),
        picture: optional("HOST_ORG_PICTURE"),
    };
    validate_input(&input)?;
    // The kernel's default picture is the full logo; other instances show this as the
    // organization's icon, so this app points them at its square icon instead.
    if input.picture.is_none() {
        let base = effective_api_base(&input.portal_url, input.api_url.as_deref());
        input.picture = Some(format!("{base}/api/host_branding/org_icon"));
    }
    Ok(input)
}

/// Peers read our badges from these, so relays we don't publish to (candidates, and relays that
/// refuse our events) are left out. Own relays
/// are filtered before the kernel fills the slots, so a refusing one never takes a slot.
/// Until the kernel drops its dead defaults, only this app leaves them out.
fn listed_relays(own: &[String]) -> Vec<String> {
    let takes_ours = |r: &String| policy_for(r).tier.is_used();
    let own: Vec<String> = own.iter().filter(|r| takes_ours(r)).cloned().collect();
    registration_relays(&own)
        .into_iter()
        .filter(takes_ours)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::components::services::org_relays::host_relays_from;
    use moreinlaw_kernel::params::{DEFAULT_RELAYS, MAX_RELAYS};

    fn input() -> RegistrationInput {
        RegistrationInput {
            slug: "main-org".into(),
            name: "main-org".into(),
            portal_url: "https://main-org.example".into(),
            api_url: None,
            relays: vec!["wss://relay.damus.io".into(), "wss://nos.lol".into()],
            geohash: Some("wdw4f".into()),
            picture: None,
        }
    }

    #[test]
    fn input_from_lookup_reads_the_host_environment() {
        let env = |k: &str| match k {
            "HOST_ORG_SLUG" => Some("main-org".to_string()),
            "HOST_ORG_NAME" => Some("main-org".to_string()),
            "HOST_ORG_URL" => Some("https://main-org.example".to_string()),
            "HOST_BADGE_RELAYS" => Some(" wss://own.example , wss://nos.lol ,".to_string()),
            "HOST_ORG_GEOHASH" => Some("wdw4f".to_string()),
            _ => None,
        };
        let got = input_from_lookup(env).unwrap();
        let mut want = input();
        want.relays = listed_relays(&["wss://own.example".into(), "wss://nos.lol".into()]);
        want.picture = Some("https://main-org.example/backend/api/host_branding/org_icon".into());
        assert_eq!(got, want);
    }

    #[test]
    fn input_from_lookup_needs_no_relay_setting() {
        let env = |k: &str| match k {
            "HOST_ORG_SLUG" => Some("main-org".to_string()),
            "HOST_ORG_NAME" => Some("main-org".to_string()),
            "HOST_ORG_URL" => Some("https://main-org.example".to_string()),
            _ => None,
        };
        let working: Vec<&str> = DEFAULT_RELAYS
            .iter()
            .copied()
            .filter(|r| !REFUSING.contains(r))
            .collect();
        assert_eq!(input_from_lookup(env).unwrap().relays, working);
    }

    const REFUSING: [&str; 4] = [
        "wss://relay.coinos.io",
        "wss://relay.nostrplebs.com",
        "wss://nostr-pub.wellorder.net",
        "wss://nostr.oxtr.dev",
    ];

    #[test]
    fn registration_leaves_out_relays_that_refuse_us() {
        let env = |k: &str| match k {
            "HOST_ORG_SLUG" => Some("main-org".to_string()),
            "HOST_ORG_NAME" => Some("main-org".to_string()),
            "HOST_ORG_URL" => Some("https://main-org.example".to_string()),
            "HOST_BADGE_RELAYS" => {
                Some("wss://relay.coinos.io,wss://relay.fountain.fm,wss://own.example".to_string())
            }
            _ => None,
        };
        let got = input_from_lookup(env).unwrap();
        assert_eq!(got.relays[0], "wss://own.example");
        assert!(
            !got.relays.iter().any(|r| r == "wss://relay.fountain.fm"),
            "candidates are not listed: {:?}",
            got.relays
        );
        assert!(
            got.relays.iter().all(|r| !REFUSING.contains(&r.as_str())),
            "{:?}",
            got.relays
        );
        assert!(validate_input(&got).is_ok());
    }

    #[test]
    fn registration_is_published_only_to_relays_that_take_it() {
        let targets = publish_order(&host_relays_from(|k: &str| {
            (k == "HOST_BADGE_RELAYS").then(|| "wss://relay.coinos.io".to_string())
        }));
        assert_eq!(targets[0], "wss://relay.snort.social");
        assert!(
            targets.iter().all(|r| !REFUSING.contains(&r.as_str())),
            "{targets:?}"
        );
    }

    #[test]
    fn registration_lists_own_relays_first_with_at_least_one_default_and_at_most_max_relays() {
        let many: String = (1..=12)
            .map(|i| format!("wss://own{i}.example"))
            .collect::<Vec<_>>()
            .join(",");
        let env = |k: &str| match k {
            "HOST_ORG_SLUG" => Some("main-org".to_string()),
            "HOST_ORG_NAME" => Some("main-org".to_string()),
            "HOST_ORG_URL" => Some("https://main-org.example".to_string()),
            "HOST_BADGE_RELAYS" => Some(many.clone()),
            _ => None,
        };
        let got = input_from_lookup(env).unwrap();
        let expected_own: Vec<String> = (1..MAX_RELAYS)
            .map(|i| format!("wss://own{i}.example"))
            .collect();
        assert_eq!(got.relays.len(), MAX_RELAYS);
        assert_eq!(&got.relays[..MAX_RELAYS - 1], expected_own.as_slice());
        assert_eq!(got.relays[MAX_RELAYS - 1], DEFAULT_RELAYS[0]);
        assert!(validate_input(&got).is_ok());
    }

    #[test]
    fn input_from_lookup_keeps_a_configured_picture() {
        let env = |k: &str| match k {
            "HOST_ORG_SLUG" => Some("main-org".to_string()),
            "HOST_ORG_NAME" => Some("main-org".to_string()),
            "HOST_ORG_URL" => Some("https://main-org.example".to_string()),
            "HOST_BADGE_RELAYS" => Some("wss://nos.lol".to_string()),
            "HOST_API_URL" => Some("https://api.main-org.example".to_string()),
            "HOST_ORG_PICTURE" => Some("https://cdn.example/icon.png".to_string()),
            _ => None,
        };
        let got = input_from_lookup(env).unwrap();
        assert_eq!(got.picture.as_deref(), Some("https://cdn.example/icon.png"));
    }

    #[test]
    fn input_from_lookup_names_the_missing_variable() {
        let env = |k: &str| match k {
            "HOST_ORG_SLUG" => Some("main-org".to_string()),
            _ => None,
        };
        let err = input_from_lookup(env).unwrap_err();
        assert!(err.contains("HOST_ORG_NAME"), "got: {err}");
    }

    #[test]
    fn input_from_lookup_treats_blank_optionals_as_unset() {
        let env = |k: &str| match k {
            "HOST_ORG_SLUG" => Some("main-org".to_string()),
            "HOST_ORG_NAME" => Some("main-org".to_string()),
            "HOST_ORG_URL" => Some("https://main-org.example".to_string()),
            "HOST_BADGE_RELAYS" => Some("wss://nos.lol".to_string()),
            "HOST_API_URL" => Some("   ".to_string()),
            "HOST_ORG_GEOHASH" => Some("".to_string()),
            _ => None,
        };
        let got = input_from_lookup(env).unwrap();
        assert_eq!(got.api_url, None);
        assert_eq!(got.geohash, None);
    }

    #[test]
    fn publish_on_start_only_when_switched_on() {
        let with = |v: Option<&'static str>| {
            move |k: &str| {
                (k == "HOST_REGISTRATION_ON_START")
                    .then_some(v)
                    .flatten()
                    .map(String::from)
            }
        };
        assert!(publish_on_start(with(Some("true"))));
        assert!(publish_on_start(with(Some(" TRUE "))));
        assert!(!publish_on_start(with(None)));
        assert!(!publish_on_start(with(Some(""))));
        assert!(!publish_on_start(with(Some("false"))));
        assert!(!publish_on_start(with(Some("1"))));
    }
}
