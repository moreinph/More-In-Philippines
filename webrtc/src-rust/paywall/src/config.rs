//! Loads the payment server's settings when it starts, so clients only see payment options that
//! can work. A wrong or missing setting stops it starting, and every payment page then fails to
//! load. This runs when the server starts or restarts after a deploy, and the symptoms are
//! "payments unavailable" or a Bitcoin option that never appears.
use crate::payments_gate::payments_enabled;
use crate::services::electrum::ElectrumSettings;
use crate::services::onchain_watcher::OnchainSettings;
use crate::services::probono_code::CodeKey;
use electrum_client::bitcoin::Network;
use nostr_sdk::Keys;
use reqwest::Client;
use std::collections::HashMap;
use std::env;
use std::sync::{Arc, Mutex};
use std::time::Instant;

#[derive(Clone)]
pub struct Config {
    pub database_url: String,

    // The platform's XBTPay server. When set, every lawyer's store lives on it: lawyers save
    // only a store ID and key, and their own saved store URL is ignored, so no one can point
    // the paywall at another server.
    pub xbtpay_url: Option<String>,

    // XBTPay key allowed only to create users (XBTPAY_CREATE_USER_KEY), for the Wallet tab's
    // "Create my XBTPay account". None = the button is hidden and the endpoint answers 503.
    pub xbtpay_create_user_key: Option<String>,
    pub xbtpay_invite_delivery: InviteDelivery,

    // Rate limiting (unchanged)
    pub wallet_cooldown: Arc<Mutex<HashMap<String, Instant>>>,
    pub verify_rate_limit: Arc<Mutex<HashMap<i32, Instant>>>,

    // http_client for LNURL fetching (no danger_accept_invalid_certs needed now)
    pub http_client: Client,

    // Ephemeral "zapper" identity used to sign NIP-57 zap requests (kind 9734) when
    // minting an invoice on a wallet that advertises `allowsNostr`. Regenerated on every
    // process boot — verification checks the zap RECEIPT's signer (the wallet's own
    // advertised nostrPubkey, stored per-invoice), never this key, so it doesn't need to
    // be stable across restarts or tied to any real identity.
    pub nostr_zapper_keys: Keys,

    // HMAC key for pro bono codes (PROBONO_CODE_HMAC_KEY). None = issuing answers 503;
    // redeeming stored codes needs no key.
    pub probono_code_key: Option<CodeKey>,

    // On-chain payments to lawyers' static addresses, confirmed through the platform's private
    // Electrum server. None = not configured: the watcher doesn't start and nothing else changes.
    pub onchain: Option<OnchainSettings>,

    // ONCHAIN_PAYMENT_MODE=static: /generate-onchain-payment pays the lawyer's static profile
    // address (confirmed by the watcher above) instead of creating an invoice on their BTCPay
    // store. False (the default, "btcpay") keeps today's behaviour, so deploying this changes
    // nothing until a server opts in. Only ever true when `onchain` is Some.
    pub onchain_static: bool,

    // Platform Lightning node for BOLT12 decode and fetchinvoice (read-only; never pays).
    pub ln_node: Option<LnNodeConfig>,

    // BRIDGE_ENABLED: lawyers' own BTC-to-XBT bridges (services/bridge.rs). Off by default so a
    // deploy changes nothing until a server opts in; off also keeps the bridge watcher stopped.
    pub bridge_enabled: bool,
    pub bridge_poll_seconds: u64,
}

/// Connection settings for the platform's BOLT12 Lightning node (decode and fetchinvoice only).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LnNodeConfig {
    pub rest_url: String,
    pub macaroon_hex: String,
    pub tls_cert_pem: Option<Vec<u8>>,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let database_url = env::var("DATABASE_URL").map_err(|_| "DATABASE_URL must be set")?;

        let probono_code_key = CodeKey::from_env()?;

        let xbtpay_url = xbtpay_url(
            |name| env::var(name).ok(),
            &crate::services::btcpay::ssrf_allow_listed_hosts(),
        )?;
        let xbtpay_create_user_key = create_user_key(|name| env::var(name).ok());
        let xbtpay_invite_delivery = invite_delivery(|name| env::var(name).ok())?;
        let onchain = onchain_settings(|name| env::var(name).ok(), payments_enabled())?;
        let onchain_static = onchain_static_mode(
            |name| env::var(name).ok(),
            onchain.is_some(),
            payments_enabled(),
        )?;
        let ln_node = ln_node_settings(|name| env::var(name).ok())?;
        let (bridge_enabled, bridge_poll_seconds) = bridge_settings(|name| env::var(name).ok())?;

        // Standard client — no invalid cert bypass needed with BTCPay
        let http_client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        Ok(Self {
            database_url,
            xbtpay_url,
            xbtpay_create_user_key,
            xbtpay_invite_delivery,
            wallet_cooldown: Arc::new(Mutex::new(HashMap::new())),
            verify_rate_limit: Arc::new(Mutex::new(HashMap::new())),
            http_client,
            nostr_zapper_keys: Keys::generate(),
            probono_code_key,
            onchain,
            onchain_static,
            ln_node,
            bridge_enabled,
            bridge_poll_seconds,
        })
    }

    pub fn print_startup_info(&self, use_https: bool) {
        let protocol = if use_https { "https" } else { "http" };
        println!("🚀 Lightning Paywall running at {protocol}://localhost:8084");
        match &self.xbtpay_url {
            Some(url) => println!("🏪 XBTPay: {url} (lawyers' stores)"),
            None => println!("🏪 XBTPay: not set (lawyers' own BTCPay URLs are used)"),
        }
        match &self.ln_node {
            Some(ln) => tracing::info!("bolt12: on ({})", ln.rest_url),
            None => tracing::info!("bolt12: off (LN_NODE_REST_URL not set)"),
        }
        if self.bridge_enabled {
            tracing::info!("bridge: on (watcher every {} s)", self.bridge_poll_seconds);
        } else {
            tracing::info!("bridge: off (BRIDGE_ENABLED not true)");
        }
        println!(
            "🔑 XBTPay account button: {}",
            match (&self.xbtpay_url, &self.xbtpay_create_user_key) {
                (Some(_), Some(_)) => match self.xbtpay_invite_delivery {
                    InviteDelivery::Email => "on (link by email)",
                    InviteDelivery::Screen => "on (link shown on screen)",
                },
                _ => "off (XBTPAY_URL / XBTPAY_CREATE_USER_KEY not set)",
            }
        );
        match &self.onchain {
            Some(o) => println!(
                "⛓️  On-chain watcher: {} ({}, {} confirmation(s))",
                o.electrum.url, o.electrum.network, o.required_confirmations
            ),
            None => println!("⛓️  On-chain watcher: off (ELECTRUM_URL / ONCHAIN_NETWORK not set)"),
        }
        println!(
            "⛓️  On-chain payments: {}",
            if self.onchain_static {
                "static profile address"
            } else {
                "lawyer's BTCPay store"
            }
        );
        println!();
    }
}

/// XBTPAY_URL, trimmed and without a trailing slash. Plain http is refused unless its host is
/// listed in BTCPAY_SSRF_ALLOW_HOSTS (a LAN test server), since the store's API key travels in
/// every request. A malformed value stops startup instead of failing every payment later.
fn xbtpay_url(
    get: impl Fn(&str) -> Option<String>,
    allow_listed_hosts: &[String],
) -> Result<Option<String>, String> {
    let Some(raw) = get("XBTPAY_URL").map(|v| v.trim().to_string()) else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    let url =
        reqwest::Url::parse(&raw).map_err(|e| format!("XBTPAY_URL is not a URL ({e}): {raw}"))?;
    let host = url.host_str().unwrap_or_default();
    match url.scheme() {
        "https" => {}
        "http" if allow_listed_hosts.iter().any(|h| h == host) => {}
        _ => {
            return Err(format!(
                "XBTPAY_URL must use https:// (or list its host in BTCPAY_SSRF_ALLOW_HOSTS): {raw}"
            ))
        }
    }
    Ok(Some(raw.trim_end_matches('/').to_string()))
}

/// How a lawyer gets XBTPay's set-password link after "Create my XBTPay account".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InviteDelivery {
    /// XBTPay emails it; the paywall drops its copy. Production.
    Email,
    /// The reply carries it, shown once and never stored. For an XBTPay without email (the demo).
    Screen,
}

fn create_user_key(get: impl Fn(&str) -> Option<String>) -> Option<String> {
    get("XBTPAY_CREATE_USER_KEY")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// A typo must stop startup: falling back to email on a server that has none would leave every
/// new lawyer without a way to set their password.
fn invite_delivery(get: impl Fn(&str) -> Option<String>) -> Result<InviteDelivery, String> {
    let raw = get("XBTPAY_INVITE_DELIVERY").unwrap_or_default();
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "email" => Ok(InviteDelivery::Email),
        "screen" => Ok(InviteDelivery::Screen),
        other => Err(format!(
            "XBTPAY_INVITE_DELIVERY must be email or screen, not {other}"
        )),
    }
}

/// Settings for on-chain payments to static addresses. Both ELECTRUM_URL and ONCHAIN_NETWORK
/// unset means the feature is off (None). Set but incomplete or invalid is a mistake: with
/// payments on it stops startup; with payments off it's logged and the
/// feature stays off, so a typo can't take down the pro bono-only paywall.
fn onchain_settings(
    get: impl Fn(&str) -> Option<String>,
    payments_on: bool,
) -> Result<Option<OnchainSettings>, String> {
    let value = |name: &str| {
        get(name)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };

    let url = value("ELECTRUM_URL");
    let network = value("ONCHAIN_NETWORK");
    if url.is_none() && network.is_none() {
        return Ok(None);
    }

    let parsed = (|| {
        let url = url.ok_or("ELECTRUM_URL must be set when ONCHAIN_NETWORK is")?;
        if !(url.starts_with("ssl://") || url.starts_with("tcp://")) {
            return Err(format!(
                "ELECTRUM_URL must start with ssl:// or tcp://, got {url}"
            ));
        }
        let network = match network
            .ok_or("ONCHAIN_NETWORK must be set when ELECTRUM_URL is")?
            .to_lowercase()
            .as_str()
        {
            "bitcoin" | "mainnet" => Network::Bitcoin,
            "testnet" => Network::Testnet,
            "signet" => Network::Signet,
            "regtest" => Network::Regtest,
            other => {
                return Err(format!(
                    "ONCHAIN_NETWORK must be bitcoin, testnet, signet or regtest, got {other}"
                ))
            }
        };
        let validate_tls = match value("ELECTRUM_TLS_VALIDATE").as_deref() {
            None | Some("true") | Some("1") => true,
            Some("false") | Some("0") => false,
            Some(other) => {
                return Err(format!(
                    "ELECTRUM_TLS_VALIDATE must be true or false, got {other}"
                ))
            }
        };
        let number = |name: &str, default: i64, min: i64| -> Result<i64, String> {
            match value(name) {
                None => Ok(default),
                Some(v) => match v.parse::<i64>() {
                    Ok(n) if n >= min => Ok(n),
                    _ => Err(format!(
                        "{name} must be a whole number of at least {min}, got {v}"
                    )),
                },
            }
        };
        Ok::<_, String>(OnchainSettings {
            electrum: ElectrumSettings {
                url,
                validate_tls,
                network,
                timeout_secs: 10,
            },
            required_confirmations: number("ONCHAIN_REQUIRED_CONFIRMATIONS", 1, 1)?,
            poll_seconds: number("ONCHAIN_POLL_SECONDS", 20, 5)? as u64,
            max_amount_offset_sats: number("ONCHAIN_MAX_AMOUNT_OFFSET_SATS", 999, 1)?,
            expired_amount_hold_hours: number("ONCHAIN_EXPIRED_AMOUNT_HOLD_HOURS", 48, 1)?,
        })
    })();

    match parsed {
        Ok(settings) => Ok(Some(settings)),
        Err(e) if payments_on => Err(e),
        Err(e) => {
            eprintln!("[config] on-chain payments left off: {e}");
            Ok(None)
        }
    }
}

/// ONCHAIN_PAYMENT_MODE: unset, "xbtpay" or "btcpay" keeps on-chain payments on the lawyer's
/// store (XBTPay when XBTPAY_URL is set, else their own BTCPay; "btcpay" stays valid because
/// servers already set it); "static" switches them to the lawyer's static profile address. Static needs the
/// Electrum settings, since without the watcher nothing would ever confirm a payment. A bad
/// value or static without Electrum stops startup with payments on, and is logged and ignored
/// (back to btcpay) with payments off, the same rule as onchain_settings.
fn onchain_static_mode(
    get: impl Fn(&str) -> Option<String>,
    onchain_configured: bool,
    payments_on: bool,
) -> Result<bool, String> {
    let mode = get("ONCHAIN_PAYMENT_MODE")
        .map(|v| v.trim().to_lowercase())
        .filter(|v| !v.is_empty());
    let result = match mode.as_deref() {
        None | Some("btcpay") | Some("xbtpay") => Ok(false),
        Some("static") if onchain_configured => Ok(true),
        Some("static") => Err(
            "ONCHAIN_PAYMENT_MODE=static needs ELECTRUM_URL and ONCHAIN_NETWORK set".to_string(),
        ),
        Some(other) => Err(format!(
            "ONCHAIN_PAYMENT_MODE must be xbtpay (or btcpay) or static, got {other}"
        )),
    };
    match result {
        Err(e) if !payments_on => {
            eprintln!("[config] on-chain payments stay on BTCPay: {e}");
            Ok(false)
        }
        other => other,
    }
}

/// Bridge settings (BRIDGE_ENABLED, BRIDGE_POLL_SECONDS). A typo fails startup rather than
/// silently leaving the bridge off (or on).
fn bridge_settings(get: impl Fn(&str) -> Option<String>) -> Result<(bool, u64), String> {
    let enabled = match get("BRIDGE_ENABLED").as_deref().map(str::trim) {
        None | Some("") | Some("false") => false,
        Some("true") => true,
        Some(other) => {
            return Err(format!(
                "BRIDGE_ENABLED must be true or false, not {other:?}"
            ))
        }
    };
    let poll = match get("BRIDGE_POLL_SECONDS").as_deref().map(str::trim) {
        None | Some("") => 3,
        Some(v) => match v.parse::<u64>() {
            Ok(n) if n >= 1 => n,
            _ => {
                return Err(format!(
                    "BRIDGE_POLL_SECONDS must be a whole number of seconds >= 1, not {v:?}"
                ))
            }
        },
    };
    Ok((enabled, poll))
}

/// Settings for the platform's BOLT12 Lightning node. All unset means off (None). Setting the URL
/// or macaroon without the other fails startup loud so a half-configured node never goes unnoticed.
fn ln_node_settings(get: impl Fn(&str) -> Option<String>) -> Result<Option<LnNodeConfig>, String> {
    let value = |name: &str| {
        get(name)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };

    let url = value("LN_NODE_REST_URL");
    let macaroon_path = value("LN_NODE_MACAROON_PATH");
    let tls_cert_path = value("LN_NODE_TLS_CERT_PATH");

    if url.is_none() && macaroon_path.is_none() && tls_cert_path.is_none() {
        return Ok(None);
    }

    let raw_url = url.ok_or_else(|| {
        "LN_NODE_REST_URL must be set when LN_NODE_MACAROON_PATH or LN_NODE_TLS_CERT_PATH is set"
            .to_string()
    })?;
    let macaroon_path = macaroon_path.ok_or_else(|| {
        "LN_NODE_MACAROON_PATH must be set when LN_NODE_REST_URL is set".to_string()
    })?;

    let parsed = reqwest::Url::parse(&raw_url)
        .map_err(|e| format!("LN_NODE_REST_URL is not a URL ({e}): {raw_url}"))?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err(format!(
            "LN_NODE_REST_URL must use https:// or http://, got {raw_url}"
        ));
    }

    let macaroon_bytes = std::fs::read(&macaroon_path)
        .map_err(|e| format!("Failed to read LN_NODE_MACAROON_PATH ({macaroon_path}): {e}"))?;
    if macaroon_bytes.is_empty() {
        return Err(format!("LN_NODE_MACAROON_PATH ({macaroon_path}) is empty"));
    }

    let tls_cert_pem = match tls_cert_path {
        Some(path) => {
            let bytes = std::fs::read(&path)
                .map_err(|e| format!("Failed to read LN_NODE_TLS_CERT_PATH ({path}): {e}"))?;
            if bytes.is_empty() {
                return Err(format!("LN_NODE_TLS_CERT_PATH ({path}) is empty"));
            }
            Some(bytes)
        }
        None => None,
    };

    Ok(Some(LnNodeConfig {
        rest_url: raw_url.trim_end_matches('/').to_string(),
        macaroon_hex: hex::encode(macaroon_bytes),
        tls_cert_pem,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invite_delivery_defaults_to_email() {
        assert_eq!(invite_delivery(env_of(&[])).unwrap(), InviteDelivery::Email);
        assert_eq!(
            invite_delivery(env_of(&[("XBTPAY_INVITE_DELIVERY", " ")])).unwrap(),
            InviteDelivery::Email
        );
    }

    #[test]
    fn invite_delivery_reads_screen() {
        assert_eq!(
            invite_delivery(env_of(&[("XBTPAY_INVITE_DELIVERY", "Screen")])).unwrap(),
            InviteDelivery::Screen
        );
    }

    #[test]
    fn invite_delivery_rejects_typo() {
        assert!(invite_delivery(env_of(&[("XBTPAY_INVITE_DELIVERY", "sreen")])).is_err());
    }

    #[test]
    fn create_user_key_blank_is_none() {
        assert_eq!(create_user_key(env_of(&[])), None);
        assert_eq!(
            create_user_key(env_of(&[("XBTPAY_CREATE_USER_KEY", "  ")])),
            None
        );
        assert_eq!(
            create_user_key(env_of(&[("XBTPAY_CREATE_USER_KEY", " k1 ")])),
            Some("k1".to_string())
        );
    }

    fn env_of(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |name| {
            pairs
                .iter()
                .find(|(n, _)| *n == name)
                .map(|(_, v)| v.to_string())
        }
    }

    #[test]
    fn xbtpay_url_unset_is_none() {
        assert_eq!(xbtpay_url(env_of(&[]), &[]).unwrap(), None);
        assert_eq!(
            xbtpay_url(env_of(&[("XBTPAY_URL", "  ")]), &[]).unwrap(),
            None
        );
    }

    #[test]
    fn xbtpay_url_trims_trailing_slash() {
        let url = xbtpay_url(
            env_of(&[("XBTPAY_URL", " https://xbtpay.example.com/ ")]),
            &[],
        );
        assert_eq!(url.unwrap().as_deref(), Some("https://xbtpay.example.com"));
    }

    #[test]
    fn xbtpay_url_rejects_plain_http() {
        assert!(xbtpay_url(env_of(&[("XBTPAY_URL", "http://xbtpay.example.com")]), &[]).is_err());
    }

    #[test]
    fn xbtpay_url_allows_http_for_an_allow_listed_host() {
        let allow = ["192.168.1.50".to_string()];
        let url = xbtpay_url(
            env_of(&[("XBTPAY_URL", "http://192.168.1.50:23000")]),
            &allow,
        );
        assert_eq!(url.unwrap().as_deref(), Some("http://192.168.1.50:23000"));
    }

    #[test]
    fn xbtpay_url_rejects_something_that_is_not_a_url() {
        assert!(xbtpay_url(env_of(&[("XBTPAY_URL", "xbtpay")]), &[]).is_err());
    }

    // ---------- onchain_settings ----------

    const ONCHAIN_MIN: &[(&str, &str)] = &[
        ("ELECTRUM_URL", "ssl://electrum.example:50002"),
        ("ONCHAIN_NETWORK", "regtest"),
    ];

    #[test]
    fn onchain_is_off_when_neither_setting_is_present() {
        for on in [true, false] {
            assert_eq!(onchain_settings(env_of(&[]), on).unwrap(), None);
        }
    }

    #[test]
    fn onchain_defaults_fill_in_the_rest() {
        let s = onchain_settings(env_of(ONCHAIN_MIN), true)
            .unwrap()
            .unwrap();
        assert_eq!(s.electrum.url, "ssl://electrum.example:50002");
        assert_eq!(s.electrum.network, Network::Regtest);
        assert!(s.electrum.validate_tls);
        assert_eq!(s.required_confirmations, 1);
        assert_eq!(s.poll_seconds, 20);
        assert_eq!(s.max_amount_offset_sats, 999);
        assert_eq!(s.expired_amount_hold_hours, 48);
    }

    #[test]
    fn onchain_reads_every_setting() {
        let pairs: &'static [(&str, &str)] = &[
            ("ELECTRUM_URL", "tcp://electrum.lan:50001"),
            ("ONCHAIN_NETWORK", "Mainnet"),
            ("ELECTRUM_TLS_VALIDATE", "false"),
            ("ONCHAIN_REQUIRED_CONFIRMATIONS", "3"),
            ("ONCHAIN_POLL_SECONDS", "30"),
            ("ONCHAIN_MAX_AMOUNT_OFFSET_SATS", "500"),
            ("ONCHAIN_EXPIRED_AMOUNT_HOLD_HOURS", "12"),
        ];
        let s = onchain_settings(env_of(pairs), true).unwrap().unwrap();
        assert_eq!(s.electrum.network, Network::Bitcoin);
        assert!(!s.electrum.validate_tls);
        assert_eq!(s.required_confirmations, 3);
        assert_eq!(s.poll_seconds, 30);
        assert_eq!(s.max_amount_offset_sats, 500);
        assert_eq!(s.expired_amount_hold_hours, 12);
    }

    #[test]
    fn onchain_half_configured_stops_startup_only_with_payments_on() {
        let pairs: &'static [(&str, &str)] = &[("ELECTRUM_URL", "ssl://electrum.example:50002")];
        let err = onchain_settings(env_of(pairs), true).unwrap_err();
        assert!(err.contains("ONCHAIN_NETWORK"), "{err}");
        assert_eq!(onchain_settings(env_of(pairs), false).unwrap(), None);
    }

    #[test]
    fn onchain_rejects_bad_values() {
        let bad: [&'static [(&str, &str)]; 5] = [
            &[
                ("ELECTRUM_URL", "https://x:50002"),
                ("ONCHAIN_NETWORK", "regtest"),
            ],
            &[
                ("ELECTRUM_URL", "ssl://x:50002"),
                ("ONCHAIN_NETWORK", "dogecoin"),
            ],
            &[
                ("ELECTRUM_URL", "ssl://x:50002"),
                ("ONCHAIN_NETWORK", "regtest"),
                ("ELECTRUM_TLS_VALIDATE", "maybe"),
            ],
            &[
                ("ELECTRUM_URL", "ssl://x:50002"),
                ("ONCHAIN_NETWORK", "regtest"),
                ("ONCHAIN_REQUIRED_CONFIRMATIONS", "0"),
            ],
            &[
                ("ELECTRUM_URL", "ssl://x:50002"),
                ("ONCHAIN_NETWORK", "regtest"),
                ("ONCHAIN_POLL_SECONDS", "1"),
            ],
        ];
        for pairs in bad {
            assert!(onchain_settings(env_of(pairs), true).is_err(), "{pairs:?}");
        }
    }

    #[test]
    fn onchain_blank_values_count_as_missing() {
        let pairs: &'static [(&str, &str)] = &[("ELECTRUM_URL", "  "), ("ONCHAIN_NETWORK", "")];
        assert_eq!(onchain_settings(env_of(pairs), true).unwrap(), None);
    }

    // ---------- onchain_static_mode ----------

    #[test]
    fn mode_defaults_to_btcpay() {
        assert!(!onchain_static_mode(env_of(&[]), true, true).unwrap());
        let pairs: &'static [(&str, &str)] = &[("ONCHAIN_PAYMENT_MODE", "btcpay")];
        assert!(!onchain_static_mode(env_of(pairs), true, true).unwrap());
    }

    #[test]
    fn xbtpay_parses_exactly_like_btcpay() {
        let btcpay: &'static [(&str, &str)] = &[("ONCHAIN_PAYMENT_MODE", "btcpay")];
        let xbtpay: &'static [(&str, &str)] = &[("ONCHAIN_PAYMENT_MODE", " XBTPay ")];
        for (configured, payments_on) in
            [(true, true), (false, true), (true, false), (false, false)]
        {
            assert_eq!(
                onchain_static_mode(env_of(xbtpay), configured, payments_on),
                onchain_static_mode(env_of(btcpay), configured, payments_on)
            );
        }
        assert!(!onchain_static_mode(env_of(xbtpay), true, true).unwrap());
    }

    #[test]
    fn static_mode_needs_the_watcher() {
        let pairs: &'static [(&str, &str)] = &[("ONCHAIN_PAYMENT_MODE", " Static ")];
        assert!(onchain_static_mode(env_of(pairs), true, true).unwrap());
        assert!(onchain_static_mode(env_of(pairs), false, true).is_err());
        // Payments off: logged, and on-chain stays on BTCPay instead of failing startup.
        assert!(!onchain_static_mode(env_of(pairs), false, false).unwrap());
    }

    #[test]
    fn an_unknown_mode_is_refused_with_payments_on() {
        let pairs: &'static [(&str, &str)] = &[("ONCHAIN_PAYMENT_MODE", "lightning")];
        assert!(onchain_static_mode(env_of(pairs), true, true).is_err());
        assert!(!onchain_static_mode(env_of(pairs), true, false).unwrap());
    }

    #[test]
    fn bridge_is_off_by_default_and_strict() {
        assert_eq!(bridge_settings(env_of(&[])).unwrap(), (false, 3));
        assert_eq!(
            bridge_settings(env_of(&[
                ("BRIDGE_ENABLED", "true"),
                ("BRIDGE_POLL_SECONDS", "5")
            ]))
            .unwrap(),
            (true, 5)
        );
        assert!(bridge_settings(env_of(&[("BRIDGE_ENABLED", "yes")])).is_err());
        assert!(bridge_settings(env_of(&[("BRIDGE_POLL_SECONDS", "0")])).is_err());
    }

    #[test]
    fn ln_node_url_without_macaroon_is_an_error() {
        let pairs: &'static [(&str, &str)] = &[("LN_NODE_REST_URL", "https://192.168.1.17:8080")];
        assert!(ln_node_settings(env_of(pairs)).is_err());
    }

    #[test]
    fn ln_node_macaroon_without_url_is_an_error() {
        let pairs: &'static [(&str, &str)] = &[("LN_NODE_MACAROON_PATH", "/tmp/does-not-matter")];
        assert!(ln_node_settings(env_of(pairs)).is_err());
    }

    #[test]
    fn ln_node_unset_is_none() {
        assert_eq!(ln_node_settings(env_of(&[])).unwrap(), None);
        let blank: &'static [(&str, &str)] =
            &[("LN_NODE_REST_URL", "  "), ("LN_NODE_MACAROON_PATH", "")];
        assert_eq!(ln_node_settings(env_of(blank)).unwrap(), None);
    }

    #[test]
    fn ln_node_loads_macaroon_hex_and_trims_url() {
        let dir = std::env::temp_dir();
        let mac_path = dir.join(format!("paywall-test-mac-{}.macaroon", std::process::id()));
        std::fs::write(&mac_path, [0xDEu8, 0xAD, 0xBE, 0xEF]).unwrap();
        let mac_str = mac_path.to_string_lossy().into_owned();

        let cfg = ln_node_settings(|name| match name {
            "LN_NODE_REST_URL" => Some(" https://192.168.1.17:8080/ ".to_string()),
            "LN_NODE_MACAROON_PATH" => Some(mac_str.clone()),
            _ => None,
        })
        .unwrap()
        .unwrap();

        let _ = std::fs::remove_file(&mac_path);
        assert_eq!(cfg.rest_url, "https://192.168.1.17:8080");
        assert_eq!(cfg.macaroon_hex, "deadbeef");
        assert_eq!(cfg.tls_cert_pem, None);
    }
}
