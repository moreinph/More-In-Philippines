//! Where organizations meet on Nostr: the relays every server reads registrations and directory
//! entries from, and publishing signed events to them. Every server always uses the shared
//! default relays, and an organization's own relays are only ever added on top.
//!
//! This runs when the user applies to the directory, when federation publishes this
//! organization's lists, and when the directory page loads. Users would report an organization
//! that never appears to others.

use futures::StreamExt;
use nostr_sdk::prelude::*;

/// nostr-sdk 0.44 answers Ok even when every relay refused the event; 0.33 answered an error,
/// and every caller here treats a refusal as a failed send, so the refusal stays an error.
pub fn sent(result: Result<Output<EventId>, nostr_sdk::client::Error>) -> Result<EventId, String> {
    let out = result.map_err(|e| e.to_string())?;
    if out.success.is_empty() {
        let reasons: Vec<String> = out.failed.into_values().collect();
        return Err(format!("event not published: {}", reasons.join("; ")));
    }
    Ok(out.val)
}

/// Every matching event from every relay, oldest first and not capped at the filter's limit, as
/// nostr-sdk 0.33's `get_events_of` returned them (0.44's `fetch_events` caps and sorts newest first).
pub async fn fetch_all(
    client: &Client,
    filter: Filter,
    timeout: std::time::Duration,
) -> Result<Vec<Event>, nostr_sdk::client::Error> {
    let mut events: Vec<Event> = client.stream_events(filter, timeout).await?.collect().await;
    events.sort_by(|a, b| (a.created_at, a.id).cmp(&(b.created_at, b.id)));
    Ok(events)
}

/// The maintainer-signed "this is a genuine MoreInLaw organization" entry. Proprietary,
/// addressable (30000-39999); see `webrtc/docs/nostr/nostr-nips-and-kinds.md`.
pub use moreinlaw_kernel::params::ORG_DIRECTORY_KIND;

pub(super) fn parse_list(raw: Option<String>) -> Vec<String> {
    raw.unwrap_or_default()
        .split(',')
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty())
        .collect()
}

/// Relays this Host publishes its badges, roster and registration to: the kernel's defaults
/// plus `HOST_BADGE_RELAYS`.
pub fn host_relays_from<F>(get: F) -> Vec<String>
where
    F: Fn(&str) -> Option<String>,
{
    moreinlaw_kernel::registration::with_default_relays(&parse_list(get("HOST_BADGE_RELAYS")))
}

pub fn host_relays() -> Vec<String> {
    host_relays_from(|k| std::env::var(k).ok())
}

/// Relays the maintainer reads registrations from and publishes entries to: the kernel's
/// defaults plus `REGISTRY_RELAYS`, or plus the Host badge relays when that is not set.
pub fn registry_relays_from<F>(get: F) -> Vec<String>
where
    F: Fn(&str) -> Option<String>,
{
    let registry = parse_list(get("REGISTRY_RELAYS"));
    let extra = if registry.is_empty() {
        parse_list(get("HOST_BADGE_RELAYS"))
    } else {
        registry
    };
    moreinlaw_kernel::registration::with_default_relays(&extra)
}

pub fn registry_relays() -> Vec<String> {
    registry_relays_from(|k| std::env::var(k).ok())
}

/// Publishes already-signed events to the registry relays. Fails only when a relay could not be
/// reached at all or the send itself failed, so callers keep the row's directory columns
/// unchanged on failure and the maintainer can press "republish".
pub async fn publish_events(
    keys: &Keys,
    relays: &[String],
    events: Vec<Event>,
) -> Result<(), String> {
    if relays.is_empty() {
        return Err(
            "REGISTRY_RELAYS or HOST_BADGE_RELAYS is not configured — nowhere to publish."
                .to_string(),
        );
    }
    let client = Client::new(keys.clone());
    for relay in relays {
        if let Err(e) = client.add_relay(relay).await {
            tracing::warn!(relay = %relay, error = %e, "[HOST_ORG_DIRECTORY] failed to add relay");
        }
    }
    client.connect().await;
    let mut result = Ok(());
    for event in events {
        if let Err(e) = sent(client.send_event(&event).await) {
            tracing::error!(error = %e, "[HOST_ORG_DIRECTORY] failed to publish to relays");
            result = Err("Failed to publish to the registry relays.".to_string());
            break;
        }
    }
    client.disconnect().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use moreinlaw_kernel::params::DEFAULT_RELAYS;

    fn defaults_then(extra: &[&str]) -> Vec<String> {
        DEFAULT_RELAYS
            .iter()
            .chain(extra)
            .map(|r| r.to_string())
            .collect()
    }

    #[test]
    fn host_relays_are_the_defaults_when_unset() {
        assert_eq!(host_relays_from(|_| None), defaults_then(&[]));
        let blank = |k: &str| (k == "HOST_BADGE_RELAYS").then(|| " , ".to_string());
        assert_eq!(host_relays_from(blank), defaults_then(&[]));
    }

    #[test]
    fn host_relays_add_configured_relays_after_the_defaults() {
        let env = |k: &str| {
            (k == "HOST_BADGE_RELAYS").then(|| "wss://own.example, wss://nos.lol".to_string())
        };
        assert_eq!(host_relays_from(env), defaults_then(&["wss://own.example"]));
    }

    #[test]
    fn registry_relays_add_registry_or_badge_relays_to_the_defaults() {
        let both = |k: &str| match k {
            "REGISTRY_RELAYS" => Some("wss://a.example, wss://b.example".to_string()),
            "HOST_BADGE_RELAYS" => Some("wss://badge.example".to_string()),
            _ => None,
        };
        assert_eq!(
            registry_relays_from(both),
            defaults_then(&["wss://a.example", "wss://b.example"])
        );
        let only_badge =
            |k: &str| (k == "HOST_BADGE_RELAYS").then(|| "wss://badge.example,".to_string());
        assert_eq!(
            registry_relays_from(only_badge),
            defaults_then(&["wss://badge.example"])
        );
        let blank_registry = |k: &str| match k {
            "REGISTRY_RELAYS" => Some("  ".to_string()),
            "HOST_BADGE_RELAYS" => Some("wss://badge.example".to_string()),
            _ => None,
        };
        assert_eq!(
            registry_relays_from(blank_registry),
            defaults_then(&["wss://badge.example"])
        );
        assert_eq!(registry_relays_from(|_| None), defaults_then(&[]));
    }
}
