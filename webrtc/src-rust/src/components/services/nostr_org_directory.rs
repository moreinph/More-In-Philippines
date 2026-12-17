//! The maintainer-signed kind-30778 "org directory" entry: the public statement "this npub is a
//! legitimate MoreInLaw Host, and here is where to reach it". The phone app lists organizations
//! from these and ignores any entry the maintainer key did not sign, so an organization that
//! was approved but never appears in the app is usually an entry that failed to publish here.
//!
//! This completes the two-tier signing model in `webrtc/docs/badges/lawyer-badge-architecture.md`:
//! per-lawyer badges (kind 30777) are signed by each Host, and this entry is signed by the
//! maintainer, only for a registry row the maintainer approved. A verifier chains from the
//! directory entry (maintainer pubkey, `d` = the organization's slug) through its `p` tag to the
//! Host's operator key and on to that Host's lawyer badges.
//!
//! Only the maintainer instance signs these. Other Hosts do not hold the maintainer key; they
//! apply with a kind-30779 registration (`host_registration.rs`).

//! The entry's wire format lives in the kernel (`moreinlaw_kernel::directory`); this adapts a
//! registry row to it.

use moreinlaw_kernel::directory::{self, DirectoryOrg};
use nostr_sdk::prelude::*;

pub use moreinlaw_kernel::directory::EntryStatus;

use crate::components::structs::host_organizations::HostOrganization;

fn entry(org: &HostOrganization) -> DirectoryOrg<'_> {
    DirectoryOrg {
        slug: &org.slug,
        name: &org.name,
        portal_url: &org.portal_url,
        api_url: org.api_url.as_deref(),
        operator_npub: &org.operator_npub,
        geohash: org.geohash.as_deref(),
    }
}

/// The entry for one organization, stamped now.
pub fn build_directory_event(
    maintainer: &Keys,
    org: &HostOrganization,
    status: EntryStatus,
) -> Result<Event, String> {
    directory::build_directory_event(maintainer, &entry(org), status)
}

/// The deletion and the newer status-tagged entry that take an organization off the list.
pub fn build_withdrawal(
    maintainer: &Keys,
    org: &HostOrganization,
    status: EntryStatus,
) -> Result<(Event, Event), String> {
    directory::build_withdrawal(maintainer, &entry(org), status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    #[test]
    fn a_registry_row_maps_onto_every_entry_field() {
        let (maintainer, operator) = (Keys::generate(), Keys::generate());
        let now = Utc::now();
        let org = HostOrganization {
            id: 1,
            slug: "main-org".into(),
            name: "Main Org".into(),
            portal_url: "https://main-org.example".into(),
            api_url: Some("https://api.main-org.example".into()),
            operator_npub: operator.public_key().to_bech32().unwrap(),
            relays: vec!["wss://nos.lol".into()],
            geohash: Some("wdw4f".into()),
            status: "active".into(),
            url_verified_at: Some(now),
            registration_created_at: now,
            directory_event_id: None,
            directory_published_at: None,
            created_at: now,
            updated_at: now,
        };
        let ev = build_directory_event(&maintainer, &org, EntryStatus::Listed).unwrap();
        let tags: Vec<Vec<String>> = ev.tags.iter().map(|t| t.as_slice().to_vec()).collect();
        for want in [
            vec!["d", "main-org"],
            vec!["name", "Main Org"],
            vec!["url", "https://main-org.example"],
            vec!["api", "https://api.main-org.example"],
            vec!["g", "wdw4f"],
        ] {
            assert!(tags.iter().any(|t| *t == want), "missing {want:?}");
        }
        assert!(tags
            .iter()
            .any(|t| *t == vec!["p".to_string(), operator.public_key().to_hex()]));
        assert!(build_withdrawal(&maintainer, &org, EntryStatus::Removed).is_ok());
    }
}
