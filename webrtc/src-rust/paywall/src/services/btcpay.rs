//! Creates the Bitcoin invoice a client pays and reads back whether it was paid. If it fails, the
//! client sees "payment unavailable" or a payment stuck at waiting. This runs when a client opens
//! or waits on the Bitcoin payment screen, and when a lawyer saves a store in the "Wallet" tab.

use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Pool, Postgres, Row};
use std::net::IpAddr;
use std::time::Duration;

// ==================== BTCPay API Response Types ====================

/*#[derive(Deserialize, Debug)]
pub struct BtcPayLightningInvoice {
    pub id: String,
    #[serde(rename = "BOLT11")]
    pub bolt11: String,
    #[serde(rename = "paymentHash")]
    pub payment_hash: String,
    pub status: String,
    pub amount: String,
}*/

/// Explicit escape hatch for local dev/CI, where BTCPay (or a mock) only exists at a
/// private address (a docker-compose service, `localhost`, a LAN IP). Comma-separated
/// hostnames/IPs read fresh from `BTCPAY_SSRF_ALLOW_HOSTS` on every call — this must
/// only ever be set in `.env`/`.env.test`/dev compose files, NEVER in production config,
/// since any host listed here bypasses SSRF protection entirely for that exact host.
pub(crate) fn ssrf_allow_listed_hosts() -> Vec<String> {
    std::env::var("BTCPAY_SSRF_ALLOW_HOSTS")
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Rejects anything that isn't a plain `http`/`https` URL pointing at a public host —
/// call this before every outbound request built from caller-supplied input (the probe
/// endpoints, and the LNURL raw-URL/callback paths below) so they can't be used as an
/// internal port/host scanner. Resolves hostnames rather than just checking the literal
/// string, since a hostname that resolves to a private address is a DNS-rebinding vector.
/// Best-effort — covers the common private/loopback/link-local ranges and the cloud
/// metadata address, not an exhaustive IP-range audit.
pub async fn validate_public_http_url(url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("URL scheme must be http or https".to_string());
    }

    let host = parsed.host_str().ok_or("URL has no host".to_string())?;

    let allow_listed = ssrf_allow_listed_hosts();
    if allow_listed.iter().any(|h| h.eq_ignore_ascii_case(host)) {
        tracing::warn!(
            "SSRF check bypassed for allow-listed host '{}' (BTCPAY_SSRF_ALLOW_HOSTS) — \
             this must never be set in production",
            host
        );
        return Ok(());
    }

    let port = parsed.port_or_known_default().unwrap_or(443);

    let ips: Vec<IpAddr> = if let Ok(ip) = host.parse::<IpAddr>() {
        vec![ip]
    } else {
        tokio::net::lookup_host((host, port))
            .await
            .map_err(|e| format!("Could not resolve host '{}': {}", host, e))?
            .map(|addr| addr.ip())
            .collect::<Vec<IpAddr>>()
    };

    if ips.is_empty() {
        return Err(format!("Could not resolve host '{}'", host));
    }

    if ips.iter().any(|ip| is_disallowed_ip(*ip)) {
        return Err("URL resolves to a private, loopback, or link-local address".to_string());
    }
    Ok(())
}

fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
        }
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.is_unspecified()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // fc00::/7 (unique local)
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 (link-local)
        }
    }
}

#[derive(Deserialize, Debug)]
pub struct BtcPayLightningStatus {
    pub id: String,
    pub status: String, // "Unpaid", "Paid", "Expired"
    #[serde(rename = "BOLT11")]
    pub bolt11: Option<String>,
    #[serde(rename = "amountReceived")]
    pub amount_received: Option<String>,
}

#[derive(Deserialize, Debug)]
pub struct BtcPayInvoice {
    pub id: String,
    pub status: String, // "New", "Processing", "Expired", "Invalid", "Settled"
    pub amount: String,
    #[serde(default)]
    pub currency: String,
    #[serde(rename = "checkoutLink")]
    pub checkout_link: Option<String>,
}

#[derive(Deserialize, Debug)]
pub struct BtcPayPaymentMethod {
    pub destination: String,
    #[serde(rename = "paymentMethodId")]
    pub payment_method_id: String,
    pub activated: bool,
    #[serde(rename = "totalPaid")]
    pub total_paid: String,
    pub due: String,
    pub payments: Vec<BtcPayPayment>,
}

#[derive(Deserialize, Debug)]
pub struct BtcPayPayment {
    pub id: String,
    pub value: String,
    pub status: String,
    // FIX: removed `destination` — was never read (dead_code warning)
}

// ==================== BTCPay Client ====================

pub struct BtcPayClient {
    pub http_client: Client,
    pub base_url: String,
    pub api_key: String,
    pub store_id: String,
    pub asset: StoreAsset,
}

/// Which chain a store's on-chain invoices are for. XBTPay stores take `XBT-CHAIN` priced in
/// whole sats; `Btc` is a pre-fork BTCPay store. There is deliberately no fallback from one to
/// the other: an XBTPay store asked for `BTC-CHAIN` must fail, not bill on the wrong chain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoreAsset {
    Xbt,
    Btc,
}

/// Why an XBTPay store or key was refused, with the error `code` the API returns for it.
#[derive(Debug, PartialEq, Eq)]
pub enum PermissionProblem {
    TooPowerful(Vec<String>),
    Missing(Vec<String>),
}

impl PermissionProblem {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TooPowerful(_) => "XBTPAY_KEY_TOO_POWERFUL",
            Self::Missing(_) => "XBTPAY_KEY_MISSING_PERMISSION",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::TooPowerful(extra) => format!(
                "This API key can do more than MoreInLaw needs. Create a key with only \
                 Create invoice, View invoices and View store settings. Remove: {}",
                extra.join(", ")
            ),
            Self::Missing(missing) => format!(
                "This API key is missing a permission MoreInLaw needs: {}",
                missing.join(", ")
            ),
        }
    }
}

/// Only these three, unscoped or scoped to the lawyer's own store. An allowlist rather than a
/// list of things to refuse, so permissions this code has never heard of are refused too.
const XBTPAY_KEY_PERMISSIONS: [&str; 3] = [
    "btcpay.store.cancreateinvoice",
    "btcpay.store.canviewinvoices",
    "btcpay.store.canviewstoresettings",
];

pub(crate) fn permissions_problem(granted: &[String], store_id: &str) -> Option<PermissionProblem> {
    let allowed = |p: &str| match p.split_once(':') {
        Some((base, scope)) => scope == store_id && XBTPAY_KEY_PERMISSIONS.contains(&base),
        None => XBTPAY_KEY_PERMISSIONS.contains(&p),
    };
    let extra: Vec<String> = granted.iter().filter(|p| !allowed(p)).cloned().collect();
    if !extra.is_empty() {
        return Some(PermissionProblem::TooPowerful(extra));
    }
    let missing: Vec<String> = XBTPAY_KEY_PERMISSIONS
        .iter()
        .filter(|need| !granted.iter().any(|p| p.split(':').next() == Some(**need)))
        .map(|need| need.to_string())
        .collect();
    (!missing.is_empty()).then_some(PermissionProblem::Missing(missing))
}

/// Which XBT payment methods a lawyer's store has switched on.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct StoreMethods {
    pub onchain: bool,
    pub lightning: bool,
}

/// BTCPay 2.x lists a store's methods by `paymentMethodId`; older builds by `cryptoCode`, which
/// can't tell Lightning from on-chain, so it only ever counts as on-chain.
pub(crate) fn store_methods(methods: &serde_json::Value) -> StoreMethods {
    let mut found = StoreMethods::default();
    for m in methods.as_array().into_iter().flatten() {
        if !m["enabled"].as_bool().unwrap_or(false) {
            continue;
        }
        match m["paymentMethodId"].as_str() {
            Some("XBT-CHAIN") => found.onchain = true,
            Some(id) if is_xbt_lightning_method(id) => found.lightning = true,
            Some(_) => {}
            None => found.onchain |= m["cryptoCode"].as_str() == Some("XBT"),
        }
    }
    found
}

/// Legacy `BTC-CHAIN`/`BTC` stay readable so invoices created before XBTPay still resolve.
pub(crate) fn is_onchain_method(id: &str) -> bool {
    matches!(id, "XBT-CHAIN" | "BTC-CHAIN" | "BTC")
}

pub(crate) fn is_xbt_lightning_method(id: &str) -> bool {
    id == "XBT-LN"
}

/// The on-chain address a client pays one invoice to. Lightning goes through the lawyer's own
/// BOLT12 offer instead, so an `XBT-LN` destination is never shown.
pub(crate) fn pick_address(methods: &[BtcPayPaymentMethod]) -> Option<String> {
    methods
        .iter()
        .find(|m| is_onchain_method(&m.payment_method_id) && !m.destination.trim().is_empty())
        .map(|m| m.destination.clone())
}

/// A store is payable only with on-chain on: Lightning moved to the lawyer's own BOLT12 offer.
pub(crate) fn require_onchain(found: StoreMethods) -> Result<StoreMethods, StoreCheckError> {
    if found.onchain {
        Ok(found)
    } else {
        Err(StoreCheckError {
            code: "XBTPAY_NO_PAYMENT_METHOD",
            message: "This store doesn't take on-chain XBT payments yet. In XBTPay, turn on \
                      on-chain under Integrations, then XBTPay."
                .to_string(),
        })
    }
}

/// The payment an invoice has received and the way it came: "onchain" or "lightning".
pub(crate) fn pick_payment(
    methods: &[BtcPayPaymentMethod],
) -> Option<(&'static str, &BtcPayPaymentMethod)> {
    let first = |wanted: fn(&str) -> bool| {
        methods
            .iter()
            .find(|m| wanted(&m.payment_method_id) && !m.payments.is_empty())
    };
    first(is_onchain_method)
        .map(|p| ("onchain", p))
        .or_else(|| first(is_xbt_lightning_method).map(|p| ("lightning", p)))
}

/// What is recorded as the payment's `txid`. An on-chain payment id is `<txid>-<output>`; a
/// Lightning one is the payment hash, kept whole.
pub(crate) fn payment_reference(via: &str, payment_id: &str) -> String {
    if via == "lightning" {
        return payment_id.to_string();
    }
    payment_id
        .split('-')
        .next()
        .unwrap_or(payment_id)
        .to_string()
}

/// XBTSATS takes a whole number of sats, so no float conversion can round the amount.
pub(crate) fn invoice_body(
    asset: StoreAsset,
    amount_sats: i32,
    redirect_url: Option<&str>,
) -> serde_json::Value {
    let (offered, amount, currency) = match asset {
        // XBT-LN is never offered, even on a store that has it on: Lightning is paid to the
        // lawyer's own BOLT12 offer, and a second Lightning route would confuse the client.
        StoreAsset::Xbt => (vec!["XBT-CHAIN"], amount_sats.to_string(), "XBTSATS"),
        StoreAsset::Btc => (
            vec!["BTC-CHAIN"],
            format!("{:.8}", amount_sats as f64 / 100_000_000.0),
            "BTC",
        ),
    };
    let mut checkout = json!({
        "paymentMethods": offered,
        "expirationMinutes": 1440,
        "redirectAutomatically": true
    });
    if let Some(r) = redirect_url {
        checkout["redirectURL"] = json!(r);
    }
    json!({ "amount": amount, "currency": currency, "checkout": checkout })
}

/// A refused XBTPay check, carrying the `code` the probe and payment endpoints return.
#[derive(Debug)]
pub struct StoreCheckError {
    pub code: &'static str,
    pub message: String,
}

/// An on-chain invoice on a lawyer's XBTPay store.
#[derive(Debug)]
pub struct XbtInvoice {
    pub invoice_id: String,
    pub checkout_link: String,
    pub address: Option<String>,
}

/// What a client sees when the lawyer's XBTPay can't be reached (sweep X7).
pub const XBTPAY_UNREACHABLE_MESSAGE: &str =
    "XBTPay can't be reached right now. Try again in a few minutes, or choose another way to pay.";

impl BtcPayClient {
    pub fn new(base_url: String, api_key: String, store_id: String) -> Self {
        let http_client = Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| Client::new());

        Self {
            http_client,
            base_url,
            api_key,
            store_id,
            asset: StoreAsset::Btc,
        }
    }

    pub fn with_asset(mut self, asset: StoreAsset) -> Self {
        self.asset = asset;
        self
    }

    /// Refuses a key that can do anything beyond creating and reading this store's invoices,
    /// so a leaked key can't change the store, see its wallet or move money.
    pub async fn check_key_permissions(&self) -> Result<(), StoreCheckError> {
        let url = format!("{}/api/v1/api-keys/current", self.base_url);
        let body: serde_json::Value =
            self.get_json(&url)
                .await
                .map_err(|message| StoreCheckError {
                    code: "XBTPAY_UNREACHABLE",
                    message,
                })?;
        let granted: Vec<String> = body["permissions"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|p| p.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        match permissions_problem(&granted, &self.store_id) {
            None => Ok(()),
            Some(problem) => Err(StoreCheckError {
                code: problem.code(),
                message: problem.message(),
            }),
        }
    }

    /// The XBT methods the store has on, refused when on-chain is off: such a store can't be paid.
    pub async fn store_payment_methods(&self) -> Result<StoreMethods, StoreCheckError> {
        let url = format!(
            "{}/api/v1/stores/{}/payment-methods",
            self.base_url, self.store_id
        );
        let methods = self
            .get_json(&url)
            .await
            .map_err(|message| StoreCheckError {
                code: "XBTPAY_UNREACHABLE",
                message,
            })?;
        require_onchain(store_methods(&methods))
    }

    /// One on-chain invoice. The store's methods are read fresh each time, so a store whose
    /// on-chain was switched off since saving is refused instead of invoiced.
    pub async fn create_xbt_invoice(
        &self,
        amount_sats: i32,
        redirect_url: Option<&str>,
    ) -> Result<XbtInvoice, StoreCheckError> {
        let upstream = |message: &str| StoreCheckError {
            code: "UPSTREAM_ERROR",
            message: message.to_string(),
        };
        self.store_payment_methods().await?;

        let url = format!("{}/api/v1/stores/{}/invoices", self.base_url, self.store_id);
        let response = self
            .http_client
            .post(&url)
            .header("Authorization", self.auth_header())
            .json(&invoice_body(StoreAsset::Xbt, amount_sats, redirect_url))
            .send()
            .await
            .map_err(|e| {
                tracing::error!(error = %e, "XBTPay invoice request failed");
                upstream("XBTPay could not be reached to create the payment.")
            })?;
        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            tracing::error!(%status, %body, "XBTPay invoice creation failed");
            return Err(upstream("XBTPay was unable to create the payment."));
        }
        let invoice: BtcPayInvoice = response.json().await.map_err(|e| {
            tracing::error!(error = %e, "XBTPay invoice answer unreadable");
            upstream("XBTPay sent an unreadable answer.")
        })?;

        // The invoice's destinations are filled in just after creation, not with it.
        tokio::time::sleep(Duration::from_millis(500)).await;

        let pm_url = format!(
            "{}/api/v1/stores/{}/invoices/{}/payment-methods",
            self.base_url, self.store_id, invoice.id
        );
        let listed: Vec<BtcPayPaymentMethod> =
            serde_json::from_value(self.get_json(&pm_url).await.map_err(|e| upstream(&e))?)
                .map_err(|e| {
                    tracing::error!(error = %e, "XBTPay payment methods unreadable");
                    upstream("XBTPay sent an unreadable answer.")
                })?;
        let address = pick_address(&listed);
        if address.is_none() {
            tracing::error!(invoice_id = %invoice.id, "XBTPay invoice has no on-chain address");
            return Err(upstream("XBTPay created the payment without an address."));
        }

        Ok(XbtInvoice {
            invoice_id: invoice.id,
            checkout_link: invoice.checkout_link.unwrap_or_default(),
            address,
        })
    }

    async fn get_json(&self, url: &str) -> Result<serde_json::Value, String> {
        let response = self
            .http_client
            .get(url)
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| {
                // The error names the request URL, store id included: log it, never send it (X7).
                tracing::warn!(error = %e, "store server unreachable");
                XBTPAY_UNREACHABLE_MESSAGE.to_string()
            })?;
        let status = response.status();
        if !status.is_success() {
            tracing::warn!(%status, %url, "store server refused a read");
            return Err(format!("The store server answered HTTP {status}."));
        }
        response
            .json()
            .await
            .map_err(|e| format!("The store server sent an unreadable answer: {e}"))
    }

    fn auth_header(&self) -> String {
        format!("token {}", self.api_key)
    }

    /// Lightweight credential/connectivity check for the Wallet settings probe: GET the
    /// store via the Greenfield API. Success means the URL, store ID, and API key line up.
    /// Returns a user-facing reason on failure (never leaks the key).
    pub async fn test_connection(&self) -> Result<(), String> {
        let url = format!("{}/api/v1/stores/{}", self.base_url, self.store_id);
        let response = self
            .http_client
            .get(&url)
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| format!("Could not reach BTCPay at {}: {}", self.base_url, e))?;

        match response.status().as_u16() {
            200..=299 => Ok(()),
            401 | 403 => Err(
                "BTCPay rejected the API key (check the key and its store permissions)."
                    .to_string(),
            ),
            404 => Err(
                "Store not found on this BTCPay instance (check the store ID and URL).".to_string(),
            ),
            other => Err(format!("BTCPay returned HTTP {}.", other)),
        }
    }

    // ==================== Lightning Methods ====================

    /// Fetch the BOLT11 for a created invoice, for inline QR display.
    /// For the Lightning payment method BTCPay returns the bolt11 in `destination`.
    pub async fn fetch_invoice_bolt11(&self, invoice_id: &str) -> Result<String, String> {
        let url = format!(
            "{}/api/v1/stores/{}/invoices/{}/payment-methods",
            self.base_url, self.store_id, invoice_id
        );
        let response = self
            .http_client
            .get(&url)
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| format!("Failed to get payment methods: {}", e))?;
        if !response.status().is_success() {
            return Err(format!(
                "BTCPay payment methods error {}",
                response.status()
            ));
        }
        let methods: Vec<BtcPayPaymentMethod> = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse payment methods: {}", e))?;
        methods
            .into_iter()
            .find(|m| m.payment_method_id == "BTC-LN" || m.payment_method_id == "BTC_LightningLike")
            .map(|m| m.destination)
            .ok_or_else(|| "No Lightning payment method found".to_string())
    }

    pub async fn create_lightning_invoice(
        &self,
        amount_sats: i32,
        description: &str,
        expiry_seconds: u32,
        redirect_url: Option<&str>,
    ) -> Result<(String, String, String), String> {
        let url = format!("{}/api/v1/stores/{}/invoices", self.base_url, self.store_id);

        let amount_btc = amount_sats as f64 / 100_000_000.0; //BTCPay redirect uses internal lightning API that needs BTC instead of milisats (bare Lightning uses milisats)

        let mut checkout = json!({
            // "BTC-LN" is the modern Lightning payment-method id; older BTCPay builds
            // use "BTC_LightningLike". Verify against the target instance.
            "paymentMethods": ["BTC-LN"],
            "expirationMinutes": (expiry_seconds / 60).max(1),
            "redirectAutomatically": true
        });
        if let Some(r) = redirect_url {
            checkout["redirectURL"] = json!(r);
        }

        let response = self
            .http_client
            .post(&url)
            .header("Authorization", self.auth_header())
            .header("Content-Type", "application/json")
            .json(&json!({
                "amount": format!("{:.8}", amount_btc),
                "currency": "BTC",
                "metadata": {"description": description },
                "expiry": expiry_seconds,
                "checkout": checkout
            }))
            .send()
            .await
            .map_err(|e| format!("Failed to connect to BTCPay: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            tracing::error!(%status, %body, "BTCPay Lightning invoice creation failed");
            return Err(
                "BTCPay was unable to create a Lightning invoice. Please try again or contact support."
                    .to_string(),
            );
        }

        let invoice: BtcPayInvoice = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse Lightning invoice: {}", e))?;

        let checkout_link = invoice.checkout_link.clone().unwrap_or_default();
        println!(
            "✅ BTCPay Lightning invoice created: {} {}...",
            invoice.id, checkout_link
        );

        // NEW: fetch payment methods to get the BOLT11 for inline QR display
        let bolt11 = self
            .fetch_invoice_bolt11(&invoice.id)
            .await
            .unwrap_or_default();

        Ok((invoice.id, checkout_link, bolt11))
    }

    pub async fn check_lightning_invoice(
        &self,
        invoice_id: &str,
    ) -> Result<BtcPayLightningStatus, String> {
        let url = format!(
            "{}/api/v1/stores/{}/invoices/{}",
            self.base_url, self.store_id, invoice_id
        );

        let response = self
            .http_client
            .get(&url)
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| format!("Failed to check Lightning invoice: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            tracing::error!(%status, %body, "BTCPay Lightning status check failed");
            return Err("BTCPay was unable to check the Lightning invoice status.".to_string());
        }

        let invoice: BtcPayInvoice = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse Lightning status: {}", e))?;

        Ok(BtcPayLightningStatus {
            id: invoice.id,
            status: invoice.status,
            bolt11: None,
            amount_received: None,
        })
    }

    // ==================== On-chain Methods ====================

    pub async fn create_onchain_invoice(
        &self,
        amount_sats: i32,
        redirect_url: Option<&str>,
    ) -> Result<(String, String, String), String> {
        let url = format!("{}/api/v1/stores/{}/invoices", self.base_url, self.store_id);

        let response = self
            .http_client
            .post(&url)
            .header("Authorization", self.auth_header())
            .header("Content-Type", "application/json")
            .json(&invoice_body(self.asset, amount_sats, redirect_url))
            .send()
            .await
            .map_err(|e| format!("Failed to create on-chain invoice: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            tracing::error!(%status, %body, "BTCPay on-chain invoice creation failed");
            return Err(
                "BTCPay was unable to create an on-chain payment address. Please try again or contact support."
                    .to_string(),
            );
        }

        let invoice: BtcPayInvoice = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse invoice: {}", e))?;

        let invoice_id = invoice.id.clone();
        let checkout_link = invoice.checkout_link.clone().unwrap_or_default();

        tokio::time::sleep(Duration::from_millis(500)).await;

        let address = self.get_onchain_address(&invoice_id).await?;

        println!(
            "✅ BTCPay on-chain invoice {} → address {} → {}",
            invoice_id, address, checkout_link
        );

        Ok((invoice_id, address, checkout_link))
    }

    pub async fn get_onchain_address(&self, invoice_id: &str) -> Result<String, String> {
        let url = format!(
            "{}/api/v1/stores/{}/invoices/{}/payment-methods",
            self.base_url, self.store_id, invoice_id
        );

        let response = self
            .http_client
            .get(&url)
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| format!("Failed to get payment methods: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            tracing::error!(%status, %body, "BTCPay payment-methods lookup failed");
            return Err("BTCPay was unable to retrieve the on-chain payment address.".to_string());
        }

        let methods: Vec<BtcPayPaymentMethod> = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse payment methods: {}", e))?;

        let chain_method = methods
            .into_iter()
            .find(|m| is_onchain_method(&m.payment_method_id))
            .ok_or_else(|| "No on-chain payment method found on this invoice".to_string())?;

        Ok(chain_method.destination)
    }

    pub async fn check_onchain_invoice(&self, invoice_id: &str) -> Result<OnchainStatus, String> {
        let inv_url = format!(
            "{}/api/v1/stores/{}/invoices/{}",
            self.base_url, self.store_id, invoice_id
        );

        let inv_resp = self
            .http_client
            .get(&inv_url)
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| format!("Failed to check invoice: {}", e))?;

        if !inv_resp.status().is_success() {
            return Err(format!("Invoice check error: {}", inv_resp.status()));
        }

        let invoice: BtcPayInvoice = inv_resp
            .json()
            .await
            .map_err(|e| format!("Failed to parse invoice status: {}", e))?;

        let pm_url = format!(
            "{}/api/v1/stores/{}/invoices/{}/payment-methods",
            self.base_url, self.store_id, invoice_id
        );

        let pm_resp = self
            .http_client
            .get(&pm_url)
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| format!("Failed to get payment methods: {}", e))?;

        if !pm_resp.status().is_success() {
            return Ok(onchain_status_from(&invoice.status, None, &[]));
        }

        let methods: Vec<BtcPayPaymentMethod> = pm_resp
            .json()
            .await
            .map_err(|e| format!("Failed to parse payment methods: {}", e))?;

        let fee = invoice_fee_sats(&invoice.amount, &invoice.currency);
        Ok(onchain_status_from(&invoice.status, fee, &methods))
    }
}

fn coin_to_sats(amount: &str) -> i64 {
    (amount.parse::<f64>().unwrap_or(0.0) * 100_000_000.0).round() as i64
}

/// The fee an invoice asks for, in sats. XBTPay stores price in whole sats (XBTSATS); a
/// pre-fork store in BTC. Any other currency was never made by MoreInLaw.
pub(crate) fn invoice_fee_sats(amount: &str, currency: &str) -> Option<i64> {
    match currency {
        "XBTSATS" | "SATS" => amount.parse().ok(),
        "BTC" => amount.parse::<f64>().ok().map(|_| coin_to_sats(amount)),
        _ => None,
    }
}

/// Reads an invoice's payment state. MoreInLaw judges "paid" itself, from the payments
/// against the fee: XBTPay settles one payment on its own even when short (F9: 2,000 of 3,000
/// booked), and after a second payment adds a network fee to what it calls due (F12: a 1,000
/// shortfall was asked as 11,000). So the client is only ever asked for the rest of the fee,
/// and XBTPay's own invoice status is used only when the fee can't be read.
pub(crate) fn onchain_status_from(
    invoice_status: &str,
    fee_sats: Option<i64>,
    methods: &[BtcPayPaymentMethod],
) -> OnchainStatus {
    let Some((via, method)) = pick_payment(methods) else {
        return OnchainStatus {
            invoice_status: invoice_status.to_string(),
            txid: None,
            amount_sats: None,
            is_settled: false,
            covered: false,
            confirmed: false,
            due_sats: None,
            paid_via: None,
            references: Vec::new(),
        };
    };
    // An Invalid payment (replaced or double-spent) is money that never arrived.
    let valid: Vec<&BtcPayPayment> = method
        .payments
        .iter()
        .filter(|p| p.status != "Invalid")
        .collect();
    let received: i64 = valid.iter().map(|p| coin_to_sats(&p.value)).sum();
    let all_confirmed = !valid.is_empty() && valid.iter().all(|p| p.status == "Settled");
    let (covered, due) = match fee_sats {
        Some(fee) => (
            invoice_status != "Invalid" && received >= fee,
            (fee - received).max(0),
        ),
        None => (
            matches!(invoice_status, "Processing" | "Settled"),
            coin_to_sats(&method.due).max(0),
        ),
    };
    OnchainStatus {
        invoice_status: invoice_status.to_string(),
        txid: Some(payment_reference(
            via,
            &valid.first().copied().unwrap_or(&method.payments[0]).id,
        )),
        amount_sats: Some(received),
        is_settled: covered && (all_confirmed || invoice_status == "Settled"),
        covered,
        confirmed: all_confirmed || invoice_status == "Settled",
        due_sats: Some(due),
        paid_via: Some(via),
        references: valid
            .iter()
            .map(|p| (payment_reference(via, &p.id), coin_to_sats(&p.value)))
            .collect(),
    }
}

// FIX: removed is_processing — was never read anywhere (dead_code warning)
#[derive(Debug)]
pub struct OnchainStatus {
    pub invoice_status: String,
    pub txid: Option<String>,
    pub amount_sats: Option<i64>,
    pub is_settled: bool,
    /// The whole fee has arrived (confirmed or not); false while a payment is short of it.
    pub covered: bool,
    /// Every valid payment is in a block (or XBTPay settled the invoice): none can be replaced.
    pub confirmed: bool,
    /// What is left of the fee; never XBTPay's own due, which can include its network fee.
    pub due_sats: Option<i64>,
    /// "onchain" or "lightning" once a payment is in hand.
    pub paid_via: Option<&'static str>,
    /// Every valid payment as (reference, sats), in XBTPay's order: a fee paid in two goes has
    /// two (sweep F13). `txid` is the first of them.
    pub references: Vec<(String, i64)>,
}

// ==================== LNURL Resolution ====================
//
// FIX: replaces crate::utils::to_lnurl_endpoint which only handled Lightning Addresses.
//
// Why `main-dev@ngrok.dev` failed with "Invalid LNURL JSON":
//   to_lnurl_endpoint converted it to https://ngrok.dev/.well-known/lnurlp/main-dev
//   which returned an HTML error page (tunnel was down / server not running behind ngrok)
//   → JSON parse failed → "Invalid LNURL JSON"
//
// Why the LNURL bech32 paid with 404:
//   The LNURL decoded fine and got a BOLT11 invoice from the lawyer's server.
//   But BTCPay's /lightning/BTC/pay returned 404 because the demo server has
//   no outgoing Lightning node configured. This will work on your own BTCPay instance.
//
// Handles all three lawyer wallet formats:
//   1. Lightning Address:  user@domain.com   → https://domain/.well-known/lnurlp/user
//   2. LNURL bech32:       lnurl1dp68gurn8... → decoded https URL (bech32 → bytes → UTF-8)
//   3. Raw HTTPS URL:      https://...        → returned as-is
//
pub fn resolve_lnurl_endpoint(lawyer_wallet: &str) -> Result<String, String> {
    let wallet = lawyer_wallet.trim();

    // Format 3: already a URL
    if wallet.starts_with("https://") || wallet.starts_with("http://") {
        return Ok(wallet.to_string());
    }

    // Format 2: LNURL bech32 (case-insensitive prefix "lnurl")
    if wallet.to_lowercase().starts_with("lnurl") && wallet.len() > 10 {
        return decode_lnurl_bech32(wallet);
    }

    // Format 1: Lightning Address user@domain
    if let Some(at) = wallet.find('@') {
        let user = &wallet[..at];
        let domain = &wallet[at + 1..];
        if !user.is_empty() && domain.contains('.') {
            return Ok(format!("https://{}/.well-known/lnurlp/{}", domain, user));
        }
    }

    Err(format!(
        "Unrecognized wallet format. Expected user@domain, lnurl1..., or https://...\nGot: '{}'",
        &wallet[..wallet.len().min(60)]
    ))
}

/// Decode a LNURL bech32 string to its underlying https URL.
/// LNURL spec: bech32(hrp="lnurl", data=utf8_url_bytes)
/// No extra crate needed — manual 5-bit → 8-bit conversion.
fn decode_lnurl_bech32(lnurl: &str) -> Result<String, String> {
    let lower = lnurl.to_lowercase();

    // bech32 format: <hrp> "1" <payload> <checksum(6)>
    let sep = lower
        .rfind('1')
        .ok_or("Invalid LNURL bech32: missing '1' separator")?;

    let data_part = &lower[sep + 1..];
    if data_part.len() < 7 {
        return Err("Invalid LNURL bech32: data too short".to_string());
    }

    // Strip 6-char checksum
    let payload = &data_part[..data_part.len() - 6];

    const CHARSET: &[u8] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";

    // Each character → 5-bit value
    let mut five_bit: Vec<u8> = Vec::with_capacity(payload.len());
    for ch in payload.bytes() {
        let pos = CHARSET
            .iter()
            .position(|&c| c == ch)
            .ok_or_else(|| format!("Invalid bech32 character: '{}'", ch as char))?;
        five_bit.push(pos as u8);
    }

    // 5-bit groups → 8-bit bytes
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    let mut bytes: Vec<u8> = Vec::new();
    for value in five_bit {
        acc = (acc << 5) | (value as u32);
        bits += 5;
        while bits >= 8 {
            bits -= 8;
            bytes.push(((acc >> bits) & 0xff) as u8);
        }
    }

    let url =
        String::from_utf8(bytes).map_err(|e| format!("LNURL decoded to invalid UTF-8: {}", e))?;

    if !url.starts_with("http") {
        return Err(format!(
            "LNURL decoded to unexpected value (not a URL): {}",
            &url[..url.len().min(60)]
        ));
    }

    Ok(url)
}

// ==================== Database Models ====================

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct BtcPayOnchainPayment {
    pub id: i32,
    pub lawyer_id: i32,
    pub client_id: Option<i64>,
    /// Empty for static-address rows (migration 125 made the column nullable): every query
    /// reading into this struct selects it as COALESCE(btcpay_invoice_id, '').
    pub btcpay_invoice_id: String,
    pub address: String,
    pub txid: Option<String>,
    pub amount_received_sats: Option<i64>,
    pub platform_fee_sats: Option<i64>,
    pub lawyer_amount_sats: Option<i64>,
    pub paid: bool,
    pub forwarded: bool,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub paid_at: Option<chrono::DateTime<chrono::Utc>>,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    /// Set only on static-address rows ('awaiting' | 'seen' | 'confirmed' | 'expired'); NULL
    /// on BTCPay rows. Defaulted so queries that don't select it still read into this struct.
    #[sqlx(default)]
    pub watch_status: Option<String>,
    #[sqlx(default)]
    pub expected_amount_sats: Option<i64>,
    #[sqlx(default)]
    pub bolt12_invoice: Option<String>,
    #[sqlx(default)]
    pub payment_hash: Option<String>,
    #[sqlx(default)]
    pub receipt_preimage: Option<String>,
    #[sqlx(default)]
    pub slot_id: Option<i64>,
    #[sqlx(default)]
    pub paid_via: Option<String>,
    /// Set only on bridge rows (migration 145), which are recognised by this being Some.
    #[sqlx(default)]
    pub bridge_hold_invoice: Option<String>,
    #[sqlx(default)]
    pub bridge_incoming_msat: Option<i64>,
    #[sqlx(default)]
    pub bridge_outgoing_msat: Option<i64>,
    #[sqlx(default)]
    pub bridge_spread: Option<f64>,
    #[sqlx(default)]
    pub bridge_cltv_delta: Option<i32>,
    #[sqlx(default)]
    pub bridge_status: Option<String>,
    #[sqlx(default)]
    pub settled_at: Option<chrono::DateTime<chrono::Utc>>,
}

// ==================== Database Operations ====================

pub async fn create_btcpay_onchain_payment(
    db: &Pool<Postgres>,
    lawyer_id: i32,
    client_id: i64,
    btcpay_invoice_id: String,
    address: String,
    expires_at: chrono::DateTime<chrono::Utc>,
    // The client's held slot, as they sent it: the XBTPay watcher books it only after checking
    // it is still this client's own hold with this lawyer (F10).
    slot_id: Option<i64>,
) -> Result<i32, sqlx::Error> {
    // NOTE: `forwarded = TRUE` at creation is intentional. On-chain payments now land
    // directly in the lawyer's OWN BTCPay store (the invoice is created there), so there
    // is nothing for the platform to forward. Marking the row forwarded keeps the
    // custodial `onchain_payment_forwarder` loop from ever picking it up and paying the
    // lawyer a second time out of the platform wallet. Legacy platform-store rows (if any)
    // predate this and remain forwarded = FALSE so they still forward correctly.
    let result = sqlx::query(
        r#"
        INSERT INTO btcpay_onchain_payments
        (lawyer_id, client_id, btcpay_invoice_id, address, paid, forwarded, created_at, expires_at,
         slot_id)
        VALUES ($1, $2, $3, $4, FALSE, TRUE, CURRENT_TIMESTAMP, $5, $6)
        RETURNING id
        "#,
    )
    .bind(lawyer_id)
    .bind(client_id)
    .bind(&btcpay_invoice_id)
    .bind(&address)
    .bind(expires_at)
    .bind(slot_id)
    .fetch_one(db)
    .await?;

    Ok(result.get("id"))
}

// One argument per column written; a struct for a single call site would only move the list.
#[allow(clippy::too_many_arguments)]
pub async fn update_btcpay_onchain_received(
    db: &Pool<Postgres>,
    payment_id: i32,
    txid: &str,
    amount_received_sats: i64,
    platform_fee_sats: i64,
    lawyer_amount_sats: i64,
    is_settled: bool,
    paid_via: Option<&str>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        r#"
        UPDATE btcpay_onchain_payments
        SET txid = $1,
            amount_received_sats = $2,
            platform_fee_sats = $3,
            lawyer_amount_sats = $4,
            -- Never downgrade a settled payment: a transient "not settled yet"
            -- read from BTCPay must not flip an already-paid row back to FALSE.
            paid = (paid OR $5),
            paid_at = CASE WHEN $5 = TRUE AND paid_at IS NULL THEN CURRENT_TIMESTAMP ELSE paid_at END,
            -- Kept once known: a refund asks the client for an address or an invoice by it.
            paid_via = COALESCE($7, paid_via)
        WHERE id = $6
        "#
    )
    .bind(txid)
    .bind(amount_received_sats)
    .bind(platform_fee_sats)
    .bind(lawyer_amount_sats)
    .bind(is_settled)
    .bind(payment_id)
    .bind(paid_via)
    .execute(db)
    .await?;

    Ok(())
}

/// Marks a BOLT12 payment row paid once a matching preimage receipt is verified.
/// Returns `true` only on the unpaid -> paid transition so callers fire notifications once.
pub async fn mark_bolt12_paid(
    db: &Pool<Postgres>,
    payment_id: i32,
    preimage_hex: &str,
    amount_sats: i64,
) -> Result<bool, sqlx::Error> {
    let res = sqlx::query(
        r#"
        UPDATE btcpay_onchain_payments
        SET paid = TRUE,
            paid_at = COALESCE(paid_at, now()),
            txid = payment_hash,
            paid_via = 'lightning',
            receipt_preimage = $2,
            amount_received_sats = $3,
            lawyer_amount_sats = $3,
            platform_fee_sats = 0
        WHERE id = $1 AND bolt12_invoice IS NOT NULL AND paid IS NOT TRUE
        "#,
    )
    .bind(payment_id)
    .bind(preimage_hex)
    .bind(amount_sats)
    .execute(db)
    .await?;

    Ok(res.rows_affected() > 0)
}

/// Marks a bridge row paid once the lawyer's XBT invoice settled (or the bridge's preimage
/// proves it). Returns true only on the unpaid -> paid edge, so a retried pass or a second
/// watcher never notifies twice. A refunded or expired row never turns paid: the bridge gave
/// the client's BTC back, so no settled preimage can exist for it. The lawyer gets the whole
/// fee: the bridge's spread is on top.
pub async fn mark_bridge_paid(
    db: &Pool<Postgres>,
    payment_id: i32,
    preimage_hex: &str,
) -> Result<bool, sqlx::Error> {
    let res = sqlx::query(
        r#"
        UPDATE btcpay_onchain_payments
        SET paid = TRUE,
            paid_at = COALESCE(paid_at, now()),
            settled_at = COALESCE(settled_at, now()),
            txid = payment_hash,
            paid_via = 'bridge',
            bridge_status = 'paid',
            receipt_preimage = $2,
            amount_received_sats = expected_amount_sats,
            lawyer_amount_sats = expected_amount_sats,
            platform_fee_sats = 0
        WHERE id = $1 AND bridge_hold_invoice IS NOT NULL AND paid IS NOT TRUE
          AND bridge_status IN ('quoted', 'funded')
        "#,
    )
    .bind(payment_id)
    .bind(preimage_hex)
    .execute(db)
    .await?;

    Ok(res.rows_affected() > 0)
}

pub async fn get_btcpay_onchain_payment(
    db: &Pool<Postgres>,
    payment_id: i32,
) -> Result<Option<BtcPayOnchainPayment>, sqlx::Error> {
    sqlx::query_as::<_, BtcPayOnchainPayment>(
        r#"
        SELECT id, lawyer_id, client_id,
               COALESCE(btcpay_invoice_id, '') AS btcpay_invoice_id, address, txid,
               amount_received_sats, platform_fee_sats, lawyer_amount_sats,
               paid, forwarded, created_at, paid_at, expires_at, watch_status,
               expected_amount_sats, bolt12_invoice, payment_hash, receipt_preimage,
               slot_id, paid_via, bridge_hold_invoice, bridge_incoming_msat,
               bridge_outgoing_msat, bridge_spread::float8 AS bridge_spread, bridge_cltv_delta,
               bridge_status, settled_at
        FROM btcpay_onchain_payments
        WHERE id = $1
        "#,
    )
    .bind(payment_id)
    .fetch_optional(db)
    .await
}

/// A BOLT11 invoice minted by an external LNURL / Lightning-Address wallet, plus its
/// optional LUD-21 `verify` URL (present only when the wallet supports LUD-21) and its
/// NIP-57 zap capability (present only when the wallet advertised `allowsNostr`).
pub struct LnurlInvoice {
    pub pr: String,
    pub verify: Option<String>,
    pub nip57: crate::services::nip57::Nip57Support,
}

/// Resolve a lawyer's lud16 / LNURL / raw-URL wallet, fetch its LNURL-pay metadata,
/// and request a BOLT11 for `amount_sats`. Reads `pr` (the invoice), the LUD-21
/// `verify` URL, and NIP-57 `allowsNostr`/`nostrPubkey` from the responses.
///
/// When `zap_recipient` is `Some((platform_keys, lawyer_pubkey_hex))` and the wallet
/// advertises `allowsNostr`, a signed zap request (kind 9734, see `services::nip57`) is
/// built for the (now-known) msats amount and attached to the callback via `nostr=`.
/// Passing `None` skips this entirely.
///
/// The client pays the returned `pr`, confirmed via `verify` or (if attached) the resulting
/// NIP-57 zap receipt.
pub async fn lnurl_request_invoice(
    http_client: &reqwest::Client,
    lawyer_wallet: &str,
    amount_sats: i32,
    zap_recipient: Option<(&nostr_sdk::Keys, &str)>,
) -> Result<LnurlInvoice, String> {
    let endpoint = resolve_lnurl_endpoint(lawyer_wallet)?;
    validate_public_http_url(&endpoint).await?;
    let msats = amount_sats as i64 * 1000;

    // Step 1: Fetch LNURL pay metadata
    let info_resp = http_client
        .get(&endpoint)
        .send()
        .await
        .map_err(|e| format!("Failed to reach LNURL endpoint '{}': {}", endpoint, e))?;

    let info_status = info_resp.status();
    let info_body = info_resp.text().await.unwrap_or_default();

    if !info_status.is_success() {
        return Err(format!(
            "LNURL endpoint returned HTTP {}\nURL: {}\nBody: {}",
            info_status,
            endpoint,
            &info_body[..info_body.len().min(200)]
        ));
    }

    // Give a clear error for HTML responses (ngrok down, server not running)
    let info: serde_json::Value = serde_json::from_str(&info_body).map_err(|_| {
        let preview = &info_body[..info_body.len().min(150)];
        if info_body.contains("</html>") || info_body.contains("<html") {
            format!(
                "LNURL endpoint returned HTML — likely the ngrok tunnel is down or the lawyer's Lightning server is not running.\nURL: {}\nPreview: {}",
                endpoint, preview
            )
        } else {
            format!(
                "LNURL endpoint did not return JSON.\nURL: {}\nGot: {}",
                endpoint, preview
            )
        }
    })?;

    let callback = info
        .get("callback")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("LNURL response missing 'callback' field. Got: {}", info))?;
    validate_public_http_url(callback).await?;
    // Validate amount within LNURL limits
    if let (Some(min), Some(max)) = (
        info.get("minSendable").and_then(|v| v.as_i64()),
        info.get("maxSendable").and_then(|v| v.as_i64()),
    ) {
        if msats < min || msats > max {
            return Err(format!(
                "Amount {}msats is outside LNURL limits: min={} max={}",
                msats, min, max
            ));
        }
    }

    // NIP-57: check whether this wallet advertises zap support, and — if the caller
    // asked for a zap (i.e. this is a direct non-custodial path, not the custodial
    // forwarder) — build a signed zap request for this exact msats amount to attach to
    // the callback below.
    let mut nip57 = crate::services::nip57::Nip57Support::from_lnurl_metadata(&info);
    let zap_request_param: Option<String> = if nip57.allows_nostr {
        match zap_recipient {
            Some((platform_keys, lawyer_pubkey_hex)) => {
                // The wallet's LNURL metadata names the pubkey IT expects to see in a
                // zap request's `p` tag (`nostrPubkey`) — this is often a key the wallet
                // provisioned itself, and has no reason to match the npub the lawyer
                // separately registered with MoreInLaw - Online. Building a zap request against
                // a mismatched recipient doesn't just fail the zap tier — wallets (e.g.
                // Alby) reject the WHOLE callback for it, taking LUD-21/NWC down with it.
                // So on a mismatch, skip the zap param entirely rather than let one
                // unrelated identity check break every tier for this invoice.
                let matches_wallet_pubkey = nip57
                    .nostr_pubkey
                    .as_deref()
                    .is_some_and(|advertised| advertised.eq_ignore_ascii_case(lawyer_pubkey_hex));

                if !matches_wallet_pubkey {
                    eprintln!(
                        "⚠️  Lawyer's MIL - Online npub ({}) doesn't match the wallet's advertised nostrPubkey ({:?}) — skipping zap request to avoid breaking the whole invoice callback",
                        lawyer_pubkey_hex, nip57.nostr_pubkey
                    );
                    None
                } else {
                    let relays: Vec<String> =
                        crate::services::nip57::resolve_relays(lawyer_pubkey_hex).await;
                    match crate::services::nip57::build_zap_request(
                        platform_keys,
                        lawyer_pubkey_hex,
                        &relays,
                        msats as u64,
                    ) {
                        Ok(encoded) => Some(encoded),
                        Err(e) => {
                            eprintln!(
                                "⚠️  Failed to build NIP-57 zap request — continuing without it: {}",
                                e
                            );
                            None
                        }
                    }
                }
            }
            None => None,
        }
    } else {
        None
    };

    // A zap request was only actually embedded when `zap_request_param` built
    // successfully above — reflect that in `nip57.allows_nostr` so callers only see a
    // "zap available" signal when a receipt can genuinely arrive for THIS invoice (the
    // wallet might support NIP-57 in general but we still skip it when the caller didn't
    // ask, or when signing failed).
    nip57.allows_nostr = zap_request_param.is_some();

    // Step 2: Request BOLT11 from callback
    let sep = if callback.contains('?') { "&" } else { "?" };
    let mut cb_url = format!("{}{}amount={}", callback, sep, msats);
    if let Some(zap) = &zap_request_param {
        cb_url.push_str(&format!("&nostr={}", zap));
    }

    let inv_resp = http_client
        .get(&cb_url)
        .send()
        .await
        .map_err(|e| format!("LNURL callback request failed: {}", e))?;

    let inv_status = inv_resp.status();
    let inv_body = inv_resp.text().await.unwrap_or_default();

    if !inv_status.is_success() {
        return Err(format!(
            "LNURL callback returned HTTP {}: {}",
            inv_status, inv_body
        ));
    }

    let inv_json: serde_json::Value = serde_json::from_str(&inv_body).map_err(|_| {
        format!(
            "LNURL callback did not return JSON: '{}'",
            &inv_body[..inv_body.len().min(120)]
        )
    })?;

    let pr = inv_json
        .get("pr")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("LNURL callback missing 'pr' field. Got: {}", inv_json))?
        .to_string();

    // LUD-21: the callback response carries a `verify` URL when the wallet supports it.
    let verify = inv_json
        .get("verify")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    Ok(LnurlInvoice { pr, verify, nip57 })
}

/// Poll a LUD-21 `verify` URL to learn whether the lawyer's invoice has settled.
/// Non-custodial confirmation: we never hold the funds, we just ask the lawyer's
/// wallet whether it was paid. Returns Ok(true) once the response reports `settled`.
pub async fn check_lnurl_verify(
    http_client: &reqwest::Client,
    verify_url: &str,
) -> Result<bool, String> {
    validate_public_http_url(verify_url).await?;

    let resp = http_client
        .get(verify_url)
        .send()
        .await
        .map_err(|e| format!("Failed to reach verify URL '{}': {}", verify_url, e))?;

    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();

    if !status.is_success() {
        return Err(format!(
            "verify URL returned HTTP {}: {}",
            status,
            &body[..body.len().min(200)]
        ));
    }

    let json: serde_json::Value = serde_json::from_str(&body).map_err(|_| {
        format!(
            "verify URL did not return JSON: '{}'",
            &body[..body.len().min(120)]
        )
    })?;

    Ok(json
        .get("settled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false))
}

// ==================== Table Init ====================

pub async fn init_btcpay_onchain_table(db: &Pool<Postgres>) -> Result<(), sqlx::Error> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS btcpay_onchain_payments (
            id SERIAL PRIMARY KEY,
            lawyer_id INTEGER NOT NULL,
            -- Nullable and address not unique since migration 125: static-address rows have no
            -- BTCPay invoice and share the lawyer's one address. The new columns themselves come
            -- from the migration; this only avoids creating the old shape on an empty database.
            btcpay_invoice_id TEXT UNIQUE,
            address TEXT NOT NULL,
            txid TEXT,
            amount_received_sats BIGINT,
            platform_fee_sats BIGINT,
            lawyer_amount_sats BIGINT,
            paid BOOLEAN DEFAULT FALSE,
            forwarded BOOLEAN DEFAULT FALSE,
            forward_txid TEXT,
            forward_error TEXT,
            forward_attempts INTEGER DEFAULT 0,
            last_forward_attempt TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
            paid_at TIMESTAMPTZ,
            forwarded_at TIMESTAMPTZ,
            expires_at TIMESTAMPTZ NOT NULL
        )
    "#,
    )
    .execute(db)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_btcpay_invoice_id
        ON btcpay_onchain_payments(btcpay_invoice_id)
    "#,
    )
    .execute(db)
    .await?;

    // Idempotent migration for a pre-existing table (mirrors db/migrations/archive/004_payment_utc_timestamps.sql)
    // so a running dev environment picks up the timestamptz conversion without a manual step.
    sqlx::query(r#"
        DO $$
        BEGIN
            IF (SELECT data_type FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'btcpay_onchain_payments' AND column_name = 'created_at')
               = 'timestamp without time zone' THEN
                ALTER TABLE btcpay_onchain_payments
                    ALTER COLUMN last_forward_attempt TYPE timestamptz USING last_forward_attempt AT TIME ZONE 'UTC',
                    ALTER COLUMN created_at           TYPE timestamptz USING created_at           AT TIME ZONE 'UTC',
                    ALTER COLUMN paid_at              TYPE timestamptz USING paid_at              AT TIME ZONE 'UTC',
                    ALTER COLUMN forwarded_at         TYPE timestamptz USING forwarded_at         AT TIME ZONE 'UTC',
                    ALTER COLUMN expires_at           TYPE timestamptz USING expires_at           AT TIME ZONE 'UTC';
            END IF;
        END $$;
    "#).execute(db).await?;

    println!("🗃️  Verified: 'btcpay_onchain_payments' table is ready.");
    Ok(())
}

// ==================== Tests ====================

/// A user XBTPay just made for "Create my XBTPay account". `invitation_url` is the lawyer's
/// set-password link: whoever holds it can take the account, so Debug never prints it.
pub struct CreatedXbtpayUser {
    pub id: String,
    pub invitation_url: Option<String>,
}

impl std::fmt::Debug for CreatedXbtpayUser {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CreatedXbtpayUser")
            .field("id", &self.id)
            .field(
                "invitation_url",
                &self.invitation_url.as_ref().map(|_| "<redacted>"),
            )
            .finish()
    }
}

/// Why XBTPay made no user, as the HTTP status and error code the paywall answers with.
#[derive(Debug)]
pub struct CreateUserError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

pub const XBTPAY_EMAIL_TAKEN_MESSAGE: &str = "XBTPay already has an account with this email. Sign in to XBTPay with it and fill in Store ID and API key below, or use another email.";

fn create_user_error(status: u16, code: &'static str, message: &str) -> CreateUserError {
    CreateUserError {
        status,
        code,
        message: message.to_string(),
    }
}

fn unreachable_error() -> CreateUserError {
    create_user_error(
        502,
        "XBTPAY_UNREACHABLE",
        "Couldn't reach XBTPay, so no account was made. Try again in a few minutes.",
    )
}

/// XBTPay reports a taken email as a 422 validation error whose message says "already taken",
/// under the Email field or under none (DuplicateEmail vs DuplicateUserName), so the message is
/// what tells it apart from an invalid address.
pub fn parse_create_user_reply(
    status: u16,
    body: &serde_json::Value,
) -> Result<CreatedXbtpayUser, CreateUserError> {
    match status {
        200..=299 => {
            let id = body["id"].as_str().filter(|id| !id.is_empty());
            match id {
                Some(id) => Ok(CreatedXbtpayUser {
                    id: id.to_string(),
                    invitation_url: body["invitationUrl"]
                        .as_str()
                        .filter(|u| !u.is_empty())
                        .map(str::to_string),
                }),
                None => Err(unreachable_error()),
            }
        }
        422 | 400 => {
            let messages: Vec<&str> = body
                .as_array()
                .map(|list| list.iter().filter_map(|e| e["message"].as_str()).collect())
                .unwrap_or_default();
            if messages.iter().any(|m| m.contains("already taken")) {
                Err(create_user_error(
                    409,
                    "XBTPAY_EMAIL_TAKEN",
                    XBTPAY_EMAIL_TAKEN_MESSAGE,
                ))
            } else {
                Err(create_user_error(
                    400,
                    "INVALID_EMAIL",
                    "XBTPay didn't accept this email address. Check it and try again.",
                ))
            }
        }
        429 => Err(create_user_error(
            429,
            "XBTPAY_BUSY",
            "XBTPay is busy. Try again in a minute.",
        )),
        _ => Err(unreachable_error()),
    }
}

/// Makes an XBTPay user with no password. `send_email` asks XBTPay to email the set-password
/// link itself; the reply carries the link either way.
pub async fn create_xbtpay_user(
    http: &reqwest::Client,
    base_url: &str,
    key: &str,
    email: &str,
    send_email: bool,
) -> Result<CreatedXbtpayUser, CreateUserError> {
    let response = http
        .post(format!("{base_url}/api/v1/users"))
        .header("Authorization", format!("token {key}"))
        .json(&serde_json::json!({ "email": email, "sendInvitationEmail": send_email }))
        .send()
        .await
        .map_err(|e| {
            tracing::warn!(error = %e, "XBTPay create-user request failed");
            unreachable_error()
        })?;
    let status = response.status().as_u16();
    let body: serde_json::Value = response.json().await.unwrap_or(serde_json::Value::Null);
    let result = parse_create_user_reply(status, &body);
    if let Err(e) = &result {
        // Status and code only: the reply body can echo the email.
        tracing::warn!(status, code = e.code, "XBTPay refused to create a user");
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    // Sweep X7: a dead XBTPay must not show the client the store's URL or id.
    #[tokio::test]
    async fn unreachable_xbtpay_names_no_url_or_store_id() {
        let client = BtcPayClient::new(
            "http://127.0.0.1:9".to_string(),
            "key".to_string(),
            "STOREID46wWFgqm".to_string(),
        )
        .with_asset(StoreAsset::Xbt);
        let err = client.create_xbt_invoice(3000, None).await.unwrap_err();
        assert_eq!(err.code, "XBTPAY_UNREACHABLE");
        assert_eq!(err.message, XBTPAY_UNREACHABLE_MESSAGE);
        assert!(!err.message.contains("STOREID46wWFgqm"));
        assert!(!err.message.contains("127.0.0.1"));
    }

    #[test]
    fn test_lightning_address() {
        let url = resolve_lnurl_endpoint("alice@getalby.com").unwrap();
        assert_eq!(url, "https://getalby.com/.well-known/lnurlp/alice");
    }

    #[test]
    fn test_lnurl_bech32_from_logs() {
        // The actual LNURL from your logs — verify it decodes correctly
        let result = resolve_lnurl_endpoint(
            "lnurl1dp68gurn8ghj76n0dpskumn994exzmtsv9nk2mm4wvkhxut4d9nkwmre9ehxwun0dvkkvun9v5hxgetk9uh8wetvdskkkmn0wahz7mrww4excup0wdskcetwvassqfahcx"
        );
        assert!(result.is_ok(), "bech32 decode failed: {:?}", result);
        let url = result.unwrap();
        println!("Decoded LNURL → {}", url);
        assert!(url.starts_with("http"), "expected URL, got: {}", url);
    }

    #[test]
    fn test_raw_url_passthrough() {
        let url = resolve_lnurl_endpoint("https://domain.com/lnurlp/user").unwrap();
        assert_eq!(url, "https://domain.com/lnurlp/user");
    }

    #[test]
    fn test_invalid_format() {
        assert!(resolve_lnurl_endpoint("not-valid").is_err());
    }
}

#[cfg(test)]
mod xbtpay_tests {
    use super::*;

    fn taken(path: &str, message: &str) -> serde_json::Value {
        serde_json::json!([{ "path": path, "message": message }])
    }

    #[test]
    fn create_user_reply_201_gives_id_and_link() {
        let user = parse_create_user_reply(
            201,
            &serde_json::json!({ "id": "u1", "invitationUrl": "http://x/inv" }),
        )
        .unwrap();
        assert_eq!(user.id, "u1");
        assert_eq!(user.invitation_url.as_deref(), Some("http://x/inv"));
    }

    #[test]
    fn create_user_reply_taken_email() {
        for body in [
            taken("Email", "Username 'a@b.c' is already taken."),
            taken("", "Email 'a@b.c' is already taken."),
        ] {
            let err = parse_create_user_reply(422, &body).unwrap_err();
            assert_eq!(err.status, 409);
            assert_eq!(err.code, "XBTPAY_EMAIL_TAKEN");
        }
    }

    #[test]
    fn create_user_reply_invalid_email() {
        let err = parse_create_user_reply(422, &taken("Email", "Invalid email")).unwrap_err();
        assert_eq!(err.status, 400);
        assert_eq!(err.code, "INVALID_EMAIL");
    }

    #[test]
    fn create_user_reply_throttled() {
        let err = parse_create_user_reply(429, &serde_json::json!({})).unwrap_err();
        assert_eq!(err.status, 429);
        assert_eq!(err.code, "XBTPAY_BUSY");
    }

    #[test]
    fn create_user_reply_server_error() {
        let err = parse_create_user_reply(500, &serde_json::json!({})).unwrap_err();
        assert_eq!(err.status, 502);
        assert_eq!(err.code, "XBTPAY_UNREACHABLE");
    }

    #[test]
    fn created_user_debug_hides_link() {
        let user = CreatedXbtpayUser {
            id: "u1".into(),
            invitation_url: Some("http://x/inv?code=SECRET".into()),
        };
        assert!(!format!("{user:?}").contains("SECRET"));
    }

    fn perms(list: &[&str]) -> Vec<String> {
        list.iter().map(|p| p.to_string()).collect()
    }

    const EXACT: &[&str] = &[
        "btcpay.store.cancreateinvoice:STORE",
        "btcpay.store.canviewinvoices:STORE",
        "btcpay.store.canviewstoresettings:STORE",
    ];

    const ONCHAIN_ONLY: StoreMethods = StoreMethods {
        onchain: true,
        lightning: false,
    };
    const LIGHTNING_ONLY: StoreMethods = StoreMethods {
        onchain: false,
        lightning: true,
    };
    const BOTH: StoreMethods = StoreMethods {
        onchain: true,
        lightning: true,
    };

    fn invoice_methods(list: serde_json::Value) -> Vec<BtcPayPaymentMethod> {
        let full: Vec<serde_json::Value> = list
            .as_array()
            .unwrap()
            .iter()
            .map(|m| {
                serde_json::json!({
                    "paymentMethodId": m["paymentMethodId"],
                    "destination": m.get("destination").cloned().unwrap_or("".into()),
                    "activated": true,
                    "totalPaid": "0",
                    "due": m.get("due").cloned().unwrap_or("0".into()),
                    "payments": m.get("payments").cloned().unwrap_or(serde_json::json!([])),
                })
            })
            .collect();
        serde_json::from_value(serde_json::Value::Array(full)).unwrap()
    }

    #[test]
    fn xbt_invoice_body_uses_xbt_chain_and_whole_sats() {
        let body = invoice_body(StoreAsset::Xbt, 1000, None);
        assert_eq!(body["amount"], "1000");
        assert_eq!(body["currency"], "XBTSATS");
        assert_eq!(
            body["checkout"]["paymentMethods"],
            serde_json::json!(["XBT-CHAIN"])
        );
        assert_eq!(body["checkout"]["expirationMinutes"], 1440);
    }

    #[test]
    fn invoice_body_xbt_offers_chain_only() {
        let body = invoice_body(StoreAsset::Xbt, 1000, None);
        assert_eq!(
            body["checkout"]["paymentMethods"],
            serde_json::json!(["XBT-CHAIN"])
        );
        assert_eq!(body["amount"], "1000");
        assert_eq!(body["currency"], "XBTSATS");
    }

    #[test]
    fn require_onchain_refuses_a_lightning_only_store() {
        let err = require_onchain(LIGHTNING_ONLY).unwrap_err();
        assert_eq!(err.code, "XBTPAY_NO_PAYMENT_METHOD");
        assert_eq!(
            err.message,
            "This store doesn't take on-chain XBT payments yet. In XBTPay, turn on on-chain \
             under Integrations, then XBTPay."
        );
        assert!(require_onchain(StoreMethods::default()).is_err());
        assert_eq!(require_onchain(BOTH).unwrap(), BOTH);
    }

    #[test]
    fn btc_invoice_body_unchanged() {
        let body = invoice_body(StoreAsset::Btc, 1000, Some("https://app/return"));
        assert_eq!(body["amount"], "0.00001000");
        assert_eq!(body["currency"], "BTC");
        assert_eq!(
            body["checkout"]["paymentMethods"],
            serde_json::json!(["BTC-CHAIN"])
        );
        assert_eq!(body["checkout"]["redirectURL"], "https://app/return");
    }

    #[test]
    fn reading_accepts_xbt_and_legacy_btc_method_ids() {
        for id in ["XBT-CHAIN", "BTC-CHAIN", "BTC"] {
            assert!(is_onchain_method(id), "{id}");
        }
        assert!(!is_onchain_method("XBT-LN"));
    }

    #[test]
    fn permissions_exact_set_is_accepted() {
        assert_eq!(permissions_problem(&perms(EXACT), "STORE"), None);
    }

    #[test]
    fn permissions_unscoped_set_is_accepted() {
        let granted = perms(&[
            "btcpay.store.cancreateinvoice",
            "btcpay.store.canviewinvoices",
            "btcpay.store.canviewstoresettings",
        ]);
        assert_eq!(permissions_problem(&granted, "STORE"), None);
    }

    #[test]
    fn permissions_extra_store_management_rejected() {
        let mut granted = perms(EXACT);
        granted.push("btcpay.store.canmodifystoresettings:STORE".into());
        let problem = permissions_problem(&granted, "STORE").unwrap();
        assert_eq!(problem.code(), "XBTPAY_KEY_TOO_POWERFUL");
        assert!(problem
            .message()
            .contains("btcpay.store.canmodifystoresettings"));
    }

    #[test]
    fn permissions_unrestricted_server_and_wallet_rejected() {
        for extra in [
            "unrestricted",
            "btcpay.server.canmodifyserversettings",
            "btcpay.store.cansigntransactions:STORE",
            "btcpay.store.canmanagepayouts:STORE",
        ] {
            let mut granted = perms(EXACT);
            granted.push(extra.into());
            let problem = permissions_problem(&granted, "STORE").unwrap();
            assert_eq!(problem.code(), "XBTPAY_KEY_TOO_POWERFUL", "{extra}");
        }
    }

    #[test]
    fn permissions_scoped_to_another_store_rejected() {
        let granted = perms(&[
            "btcpay.store.cancreateinvoice:OTHER",
            "btcpay.store.canviewinvoices:STORE",
            "btcpay.store.canviewstoresettings:STORE",
        ]);
        let problem = permissions_problem(&granted, "STORE").unwrap();
        assert_eq!(problem.code(), "XBTPAY_KEY_TOO_POWERFUL");
    }

    #[test]
    fn permissions_missing_view_invoices_named() {
        let granted = perms(&[
            "btcpay.store.cancreateinvoice:STORE",
            "btcpay.store.canviewstoresettings:STORE",
        ]);
        let problem = permissions_problem(&granted, "STORE").unwrap();
        assert_eq!(problem.code(), "XBTPAY_KEY_MISSING_PERMISSION");
        assert!(problem.message().contains("btcpay.store.canviewinvoices"));
    }

    #[test]
    fn store_methods_onchain_only() {
        let list = serde_json::json!([{"paymentMethodId": "XBT-CHAIN", "enabled": true}]);
        assert_eq!(store_methods(&list), ONCHAIN_ONLY);
    }

    #[test]
    fn store_methods_lightning_only() {
        let list = serde_json::json!([{"paymentMethodId": "XBT-LN", "enabled": true}]);
        assert_eq!(store_methods(&list), LIGHTNING_ONLY);
    }

    #[test]
    fn store_methods_both() {
        let list = serde_json::json!([
            {"paymentMethodId": "XBT-CHAIN", "enabled": true},
            {"paymentMethodId": "XBT-LN", "enabled": true}
        ]);
        assert_eq!(store_methods(&list), BOTH);
    }

    #[test]
    fn store_methods_neither() {
        let btc_only = serde_json::json!([
            {"paymentMethodId": "BTC-CHAIN", "enabled": true},
            {"paymentMethodId": "BTC-LN", "enabled": true}
        ]);
        assert_eq!(store_methods(&btc_only), StoreMethods::default());
        assert_eq!(
            store_methods(&serde_json::json!([])),
            StoreMethods::default()
        );
        assert_eq!(
            store_methods(&serde_json::json!({})),
            StoreMethods::default()
        );
    }

    #[test]
    fn store_methods_disabled_entries_ignored() {
        let list = serde_json::json!([
            {"paymentMethodId": "XBT-CHAIN", "enabled": true},
            {"paymentMethodId": "XBT-LN", "enabled": false}
        ]);
        assert_eq!(store_methods(&list), ONCHAIN_ONLY);
        let no_flag = serde_json::json!([{"paymentMethodId": "XBT-LN"}]);
        assert_eq!(store_methods(&no_flag), StoreMethods::default());
    }

    #[test]
    fn store_methods_crypto_code_fallback_is_onchain() {
        let by_code = serde_json::json!([{"cryptoCode": "XBT", "enabled": true}]);
        assert_eq!(store_methods(&by_code), ONCHAIN_ONLY);
        // With a method id present the id decides, so XBT-LN is never counted as on-chain.
        let ln_with_code = serde_json::json!([{"paymentMethodId": "XBT-LN", "cryptoCode": "XBT", "enabled": true}]);
        assert_eq!(store_methods(&ln_with_code), LIGHTNING_ONLY);
    }

    #[test]
    fn pick_address_ignores_lightning() {
        let methods = invoice_methods(serde_json::json!([
            {"paymentMethodId": "XBT-CHAIN", "destination": "xbt1qaddress"},
            {"paymentMethodId": "XBT-LN", "destination": "lnxbt1invoice"}
        ]));
        assert_eq!(pick_address(&methods).as_deref(), Some("xbt1qaddress"));

        let ln_only = invoice_methods(serde_json::json!([
            {"paymentMethodId": "XBT-LN", "destination": "lnxbt1invoice"}
        ]));
        assert_eq!(pick_address(&ln_only), None);

        let empty = invoice_methods(serde_json::json!([
            {"paymentMethodId": "XBT-CHAIN", "destination": "  "}
        ]));
        assert_eq!(pick_address(&empty), None);
    }

    #[test]
    fn pick_payment_reads_lightning_settle() {
        let methods = invoice_methods(serde_json::json!([
            {"paymentMethodId": "XBT-CHAIN", "destination": "xbt1qaddress"},
            {"paymentMethodId": "XBT-LN", "destination": "lnxbt1invoice", "payments": [
                {"id": "ab12-cd34", "value": "0.00001000", "status": "Settled"}
            ]}
        ]));
        let (via, method) = pick_payment(&methods).unwrap();
        assert_eq!(via, "lightning");
        assert_eq!(payment_reference(via, &method.payments[0].id), "ab12-cd34");
    }

    #[test]
    fn pick_payment_prefers_onchain_when_both() {
        let methods = invoice_methods(serde_json::json!([
            {"paymentMethodId": "XBT-LN", "destination": "lnxbt1invoice", "payments": [
                {"id": "hash", "value": "0.00000400", "status": "Settled"}
            ]},
            {"paymentMethodId": "XBT-CHAIN", "destination": "xbt1qaddress", "payments": [
                {"id": "txid-0", "value": "0.00000600", "status": "Processing"}
            ]}
        ]));
        let (via, method) = pick_payment(&methods).unwrap();
        assert_eq!(via, "onchain");
        assert_eq!(payment_reference(via, &method.payments[0].id), "txid");
    }

    #[test]
    fn pick_payment_none_without_payments() {
        let methods = invoice_methods(serde_json::json!([
            {"paymentMethodId": "XBT-CHAIN", "destination": "xbt1qaddress"},
            {"paymentMethodId": "XBT-LN", "destination": "lnxbt1invoice"}
        ]));
        assert!(pick_payment(&methods).is_none());
    }

    fn chain_payments(due: &str, values: &[(&str, &str)]) -> Vec<BtcPayPaymentMethod> {
        let payments: Vec<serde_json::Value> = values
            .iter()
            .enumerate()
            .map(|(i, (value, status))| {
                serde_json::json!({"id": format!("tx{}-0", i), "value": value, "status": status})
            })
            .collect();
        invoice_methods(serde_json::json!([
            {"paymentMethodId": "XBT-CHAIN", "destination": "xbt1qaddress", "due": due, "payments": payments}
        ]))
    }

    const FEE: Option<i64> = Some(3_000);

    // Sweep F13: a fee paid in two goes lists both transactions, not just the first; a replaced
    // (Invalid) payment is left out.
    #[test]
    fn every_valid_payment_is_a_reference() {
        let s = onchain_status_from(
            "Settled",
            FEE,
            &chain_payments(
                "0",
                &[
                    ("0.00002000", "Settled"),
                    ("0.00000500", "Invalid"),
                    ("0.00011000", "Settled"),
                ],
            ),
        );
        assert_eq!(
            s.references,
            vec![("tx0".to_string(), 2_000), ("tx2".to_string(), 11_000)]
        );
    }

    #[test]
    fn partial_payment_confirmed_is_not_settled() {
        let s = onchain_status_from(
            "New",
            FEE,
            &chain_payments("0.00001000", &[("0.00002000", "Settled")]),
        );
        assert!(!s.is_settled);
        assert!(!s.covered);
        assert_eq!(s.amount_sats, Some(2_000));
        assert_eq!(s.due_sats, Some(1_000));
        assert_eq!(s.txid.as_deref(), Some("tx0"));
    }

    // F12: XBTPay adds a network fee once a client pays in two goes, so its own "due" asked
    // 11,000 for a 1,000 shortfall. The remainder of the fee is all MoreInLaw asks for.
    #[test]
    fn shortfall_ignores_the_network_fee_xbtpay_adds() {
        let s = onchain_status_from(
            "New",
            FEE,
            &chain_payments("0.00011000", &[("0.00002000", "Settled")]),
        );
        assert_eq!(s.due_sats, Some(1_000));
    }

    #[test]
    fn top_up_to_the_fee_is_covered_though_xbtpay_still_wants_its_network_fee() {
        let s = onchain_status_from(
            "New",
            FEE,
            &chain_payments(
                "0.00010000",
                &[("0.00002000", "Settled"), ("0.00001000", "Processing")],
            ),
        );
        assert!(s.covered);
        assert!(!s.is_settled);
        assert_eq!(s.amount_sats, Some(3_000));
        assert_eq!(s.due_sats, Some(0));
    }

    #[test]
    fn covered_payments_settle_once_every_one_is_confirmed() {
        let s = onchain_status_from(
            "New",
            FEE,
            &chain_payments(
                "0.00010000",
                &[("0.00002000", "Settled"), ("0.00001000", "Settled")],
            ),
        );
        assert!(s.covered);
        assert!(s.is_settled);
    }

    #[test]
    fn full_payment_unconfirmed_is_covered_not_settled() {
        let s = onchain_status_from(
            "Processing",
            FEE,
            &chain_payments("0", &[("0.00003000", "Processing")]),
        );
        assert!(s.covered);
        assert!(!s.is_settled);
        assert_eq!(s.paid_via, Some("onchain"));
    }

    #[test]
    fn full_payment_confirmed_is_settled() {
        let s = onchain_status_from(
            "Settled",
            FEE,
            &chain_payments("0", &[("0.00003000", "Settled")]),
        );
        assert!(s.covered);
        assert!(s.is_settled);
        assert_eq!(s.amount_sats, Some(3_000));
    }

    #[test]
    fn overpayment_is_covered_with_the_full_amount() {
        let s = onchain_status_from(
            "Settled",
            FEE,
            &chain_payments("0", &[("0.00004000", "Settled")]),
        );
        assert_eq!(s.amount_sats, Some(4_000));
        assert_eq!(s.due_sats, Some(0));
        assert!(s.is_settled);
    }

    // XBTPay expires an invoice it still counts as short (its network fee), after MoreInLaw
    // has booked it; the booking's own expiry decides lateness, not XBTPay's.
    #[test]
    fn covered_payment_stays_covered_when_xbtpay_expires_the_invoice() {
        let s = onchain_status_from(
            "Expired",
            FEE,
            &chain_payments("0.00010000", &[("0.00003000", "Settled")]),
        );
        assert!(s.covered);
        assert!(s.is_settled);
    }

    #[test]
    fn expired_part_paid_reports_amount() {
        let s = onchain_status_from(
            "Expired",
            FEE,
            &chain_payments("0.00001000", &[("0.00002000", "Settled")]),
        );
        assert_eq!(s.amount_sats, Some(2_000));
        assert!(!s.covered);
        assert!(!s.is_settled);
    }

    #[test]
    fn invalid_payments_count_for_nothing() {
        let s = onchain_status_from(
            "New",
            FEE,
            &chain_payments(
                "0.00001000",
                &[("0.00003000", "Invalid"), ("0.00002000", "Settled")],
            ),
        );
        assert_eq!(s.amount_sats, Some(2_000));
        assert!(!s.covered);
        assert_eq!(s.due_sats, Some(1_000));
    }

    #[test]
    fn an_invalid_invoice_is_never_covered() {
        let s = onchain_status_from(
            "Invalid",
            FEE,
            &chain_payments("0", &[("0.00003000", "Settled")]),
        );
        assert!(!s.covered);
        assert!(!s.is_settled);
    }

    #[test]
    fn unknown_fee_falls_back_to_xbtpay_status() {
        let s = onchain_status_from(
            "Processing",
            None,
            &chain_payments("0", &[("0.00003000", "Processing")]),
        );
        assert!(s.covered);
        let s = onchain_status_from(
            "New",
            None,
            &chain_payments("0.00001000", &[("0.00002000", "Settled")]),
        );
        assert!(!s.covered);
        assert_eq!(s.due_sats, Some(1_000));
    }

    #[test]
    fn invoice_fee_reads_whole_sats_or_btc() {
        assert_eq!(invoice_fee_sats("3000", "XBTSATS"), Some(3_000));
        assert_eq!(invoice_fee_sats("3000", "SATS"), Some(3_000));
        assert_eq!(invoice_fee_sats("0.00003000", "BTC"), Some(3_000));
        assert_eq!(invoice_fee_sats("3000", "USD"), None);
        assert_eq!(invoice_fee_sats("abc", "XBTSATS"), None);
    }

    #[test]
    fn no_payment_reports_nothing() {
        let s = onchain_status_from("New", FEE, &chain_payments("0.00003000", &[]));
        assert_eq!(s.amount_sats, None);
        assert_eq!(s.txid, None);
        assert!(!s.covered);
    }
}
