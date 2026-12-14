//! Fetching a calendar link that a user typed in, from a server that sits inside a private network.
//!
//! A backend that fetches whatever URL a lawyer pastes can be pointed at its own network
//! (`https://169.254.169.254/`, an admin panel on `10.x`, `localhost`): server-side request
//! forgery. Three layers stop that here, and all three are needed:
//!
//! 1. [`check_url`] refuses anything but `https://<domain name>[:443]/…`: no IP literals, no
//!    `localhost`-style names, no embedded credentials, no other ports.
//! 2. The client's DNS resolver drops every address that isn't public, so a harmless-looking
//!    name that resolves to `10.0.0.5` can't connect. This also covers every redirect hop.
//! 3. Each redirect target goes through [`check_url`] again, so a 302 to `https://127.0.0.1/`
//!    is not followed.
//!
//! [`sync_public`] runs all three, so a caller that only calls it is covered. The plain
//! [`fetch::client`](crate::fetch::client) has none of them and exists for tests and for
//! dry runs against calendars the operator chose.
//!
//! No error here carries the URL (NFR-1): [`Error::UnsafeUrl`] only says that an address was
//! refused.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::{Client, Url, redirect};

use crate::error::{Error, Result};
use crate::mapping::SourceConfig;
use crate::store::Store;
use crate::sync::{SyncOutcome, sync_source};

const MAX_REDIRECTS: usize = 5;

/// True when `ip` is an address on the public internet: not loopback, private, link-local,
/// shared (carrier-grade NAT), multicast, reserved or documentation space. IPv4 addresses
/// hidden inside an IPv6 one (`::ffff:a.b.c.d`, NAT64, 6to4) are judged as the IPv4 address.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_broadcast()
        || (a == 100 && (b & 0xc0) == 64) // carrier-grade NAT, 100.64.0.0/10
        || (a == 192 && b == 0 && c == 0) // IETF protocol assignments, 192.0.0.0/24
        || (a == 192 && b == 0 && c == 2) // documentation, 192.0.2.0/24
        || (a == 198 && b == 51 && c == 100) // documentation, 198.51.100.0/24
        || (a == 203 && b == 0 && c == 113) // documentation, 203.0.113.0/24
        || (a == 198 && (b & 0xfe) == 18) // benchmarking, 198.18.0.0/15
        || a >= 240) // reserved, 240.0.0.0/4
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    let s = ip.segments();
    // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) carry an IPv4 address that decides where the
    // packet really goes.
    if s[0] == 0x0064 && s[1] == 0xff9b && s[2..6].iter().all(|&x| x == 0) {
        let [h, l] = [s[6], s[7]];
        return is_public_v4(Ipv4Addr::new(
            (h >> 8) as u8,
            h as u8,
            (l >> 8) as u8,
            l as u8,
        ));
    }
    if s[0] == 0x2002 {
        return is_public_v4(Ipv4Addr::new(
            (s[1] >> 8) as u8,
            s[1] as u8,
            (s[2] >> 8) as u8,
            s[2] as u8,
        ));
    }
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (s[0] & 0xfe00) == 0xfc00 // unique local, fc00::/7
        || (s[0] & 0xffc0) == 0xfe80 // link-local, fe80::/10
        || (s[0] & 0xffc0) == 0xfec0 // site-local (deprecated), fec0::/10
        || (s[0] == 0x2001 && s[1] == 0x0db8)) // documentation, 2001:db8::/32
}

/// Accepts only `https://<domain name>[:443]/…` with no embedded credentials. Returns the
/// parsed URL, or [`Error::UnsafeUrl`].
///
/// A name that merely *looks* public can still resolve to a private address; the client built
/// by [`public_client`] checks that at connect time.
pub fn check_url(raw: &str) -> Result<Url> {
    let url = Url::parse(raw.trim()).map_err(|_| Error::UnsafeUrl)?;
    if is_allowed(&url) {
        Ok(url)
    } else {
        Err(Error::UnsafeUrl)
    }
}

fn is_allowed(url: &Url) -> bool {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    // `port()` is `None` for the scheme's default, so any `Some` here is a non-443 port.
    if url.port().is_some() {
        return false;
    }
    // `domain()` is `None` for IP literals, including the odd spellings the URL parser
    // normalises (`2130706433`, `0x7f.0.0.1`). They are refused outright: calendar providers
    // use names, and a literal skips the resolver that enforces the address rules.
    url.domain().is_some_and(is_public_name)
}

fn is_public_name(name: &str) -> bool {
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    // One label (`intranet`, `printer`) resolves through the host's search domains.
    name.contains('.')
        && name != "localhost"
        && !name.ends_with(".localhost")
        && !name.ends_with(".local")
        && !name.ends_with(".internal")
        && !name.ends_with(".lan")
        && !name.ends_with(".home.arpa")
}

/// Resolves names with the system resolver and keeps only public addresses. If none are left
/// the connection fails, so the request never reaches a private host.
struct PublicOnly;

impl Resolve for PublicOnly {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let host = name.as_str().to_owned();
            let public: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .filter(|addr| is_public_ip(addr.ip()))
                .collect();
            if public.is_empty() {
                return Err("address not allowed".into());
            }
            Ok(Box::new(public.into_iter()) as Addrs)
        })
    }
}

/// A client for links users typed in: https only, public addresses only, redirects re-checked,
/// 30 s timeout. It ignores proxy settings in the environment, because a proxy would resolve
/// the name itself and skip the address check.
pub fn public_client() -> Client {
    let policy = redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS || !is_allowed(attempt.url()) {
            attempt.stop()
        } else {
            attempt.follow()
        }
    });
    Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(policy)
        .https_only(true)
        .no_proxy()
        .dns_resolver(Arc::new(PublicOnly))
        .user_agent(concat!(
            env!("CARGO_PKG_NAME"),
            "/",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .expect("static client settings are valid")
}

/// [`sync_source`] for a link a user typed in: checks the URL, then syncs with the shared
/// [`public_client`]. This is the entry point a server should use.
pub async fn sync_public<S: Store>(config: &SourceConfig, store: &S) -> Result<SyncOutcome> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    check_url(config.url.expose())?;
    sync_source(CLIENT.get_or_init(public_client), config, store).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn private_and_special_addresses_are_refused() {
        for blocked in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.254",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "192.0.0.8",
            "192.0.2.1",
            "198.18.0.1",
            "203.0.113.9",
            "240.0.0.1",
            "::1",
            "::",
            "fe80::1",
            "fc00::1",
            "fd12:3456::1",
            "fec0::1",
            "ff02::1",
            "2001:db8::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::7f00:1",
            "64:ff9b::a9fe:a9fe",
            "2002:7f00:1::1",
            "2002:0a00:1::1",
        ] {
            assert!(!is_public_ip(ip(blocked)), "{blocked} must be refused");
        }
    }

    #[test]
    fn public_addresses_are_allowed() {
        for ok in [
            "8.8.8.8",
            "142.250.4.100",
            "100.63.255.255",
            "172.32.0.1",
            "2607:f8b0:4004:c07::65",
            "::ffff:8.8.8.8",
            "64:ff9b::808:808",
        ] {
            assert!(is_public_ip(ip(ok)), "{ok} must be allowed");
        }
    }

    #[test]
    fn a_normal_calendar_link_passes() {
        for ok in [
            "https://calendar.google.com/calendar/ical/abc%40group.calendar.google.com/private-0123/basic.ics",
            "https://outlook.office365.com/owa/calendar/x/y/calendar.ics",
            "  https://cal.example.com:443/feed.ics  ",
            "HTTPS://Cal.Example.COM/feed.ics?token=1",
        ] {
            assert!(check_url(ok).is_ok(), "{ok} must pass");
        }
    }

    #[test]
    fn unsafe_links_are_refused() {
        for bad in [
            "",
            "not a url",
            "http://calendar.google.com/x.ics",
            "ftp://calendar.example.com/x.ics",
            "file:///etc/passwd",
            "https://127.0.0.1/x.ics",
            "https://169.254.169.254/latest/meta-data/",
            "https://[::1]/x.ics",
            "https://[::ffff:10.0.0.1]/x.ics",
            "https://8.8.8.8/x.ics",
            "https://localhost/x.ics",
            "https://admin.localhost/x.ics",
            "https://intranet/x.ics",
            "https://printer.local/x.ics",
            "https://db.internal/x.ics",
            "https://cal.example.com:8443/x.ics",
            "https://user:pass@cal.example.com/x.ics",
            "https://user@cal.example.com/x.ics",
            "https://2130706433/x.ics", // 127.0.0.1 as one decimal number
            "https://0x7f.0.0.1/x.ics",
        ] {
            assert_eq!(
                check_url(bad),
                Err(Error::UnsafeUrl),
                "{bad:?} must be refused"
            );
        }
    }

    #[test]
    fn the_error_never_contains_the_link() {
        let msg = check_url("https://user:secret@127.0.0.1/private.ics")
            .unwrap_err()
            .to_string();
        assert!(!msg.contains("secret") && !msg.contains("127.0.0.1") && !msg.contains("private"));
    }

    #[test]
    fn redirects_are_judged_like_the_first_request() {
        let ok = Url::parse("https://cal.example.com/next.ics").unwrap();
        let to_metadata = Url::parse("https://169.254.169.254/").unwrap();
        let to_http = Url::parse("http://cal.example.com/next.ics").unwrap();
        assert!(is_allowed(&ok));
        assert!(!is_allowed(&to_metadata));
        assert!(!is_allowed(&to_http));
    }

    /// Needs internet: `cargo test -p calendar-sync -- --ignored real_public`. The hardened client
    /// (custom resolver, https only, no proxy) has to work for a genuine calendar, not only refuse
    /// bad ones.
    #[tokio::test]
    #[ignore = "needs internet"]
    async fn real_public_calendar_syncs_through_the_hardened_client() {
        use crate::mapping::{SourceKind, SourceUrl};
        use crate::store::MemoryStore;

        let url = "https://www.officeholidays.com/ics/philippines";
        let response = public_client().get(url).send().await.unwrap();
        let status = response.status();
        assert!(status.is_success(), "got {status}");
        assert!(!response.bytes().await.unwrap().is_empty());

        let config = SourceConfig::new(
            "holidays",
            SourceKind::Ics,
            SourceUrl::new(url),
            1,
            "Asia/Manila",
        )
        .unwrap();
        let store = MemoryStore::new();
        sync_public(&config, &store).await.unwrap();
        // The same calendar again changes nothing, whether the server answers 304 or resends it.
        match sync_public(&config, &store).await.unwrap() {
            SyncOutcome::NotModified => {}
            SyncOutcome::Updated { changes } => assert!(changes.is_empty()),
        }
    }

    #[tokio::test]
    async fn a_name_that_resolves_to_loopback_cannot_connect() {
        // `localhost` has a dot-less name that check_url already refuses, so go straight to
        // the client: the resolver alone must stop it, without any network access.
        let err = public_client()
            .get("https://localhost/x.ics")
            .send()
            .await
            .unwrap_err();
        assert!(err.is_connect() || err.is_request(), "got: {err}");
    }
}
