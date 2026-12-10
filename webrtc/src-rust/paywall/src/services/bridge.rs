//! Talks to a lawyer's own BTC-to-XBT Lightning bridge and to the lawyer's receiving node.
//! If it fails, the "Bitcoin Lightning (bridge)" option is missing or a client can't get an
//! invoice for a booking. This runs when a client opens the payment screen, picks the bridge,
//! and while the payment is waited on, and when the bridge's answers are read back.
//!
//! MoreInLaw holds no money here. It keeps two keys per lawyer: a quote-only **bridge code**
//! (`lfbridge:` + base64 JSON with url, cert pin and macaroon) and an invoice-only macaroon for
//! the lawyer's receiving Lightning Fork node. Per booking it makes a BOLT11 on the receiving
//! node, asks the bridge for a BTC hold invoice on the same payment hash, and later reads the
//! swap / invoice state. Both nodes are reached over TLS **pinned by certificate fingerprint**:
//! LND certificates are self-signed, so the pin is the identity and the hostname is not checked.
//! Macaroons only ever go in the `Grpc-Metadata-macaroon` header and are never logged.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, SignatureScheme};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// The only direction MoreInLaw uses: the client pays BTC, the lawyer receives XBT.
pub const DIRECTION: &str = "toBLAKE2b";
const CODE_PREFIX: &str = "lfbridge:";
/// /info is the health check behind the payment screen's options, so it must answer fast.
const INFO_TIMEOUT: Duration = Duration::from_secs(5);
/// A quote makes the bridge probe its route to the lawyer's receiving node first.
const CLIENT_TIMEOUT: Duration = Duration::from_secs(15);
/// The watcher's per-row checks (swap, lookup): short, so a lawyer whose node is down costs
/// each pass seconds, not minutes.
const WATCH_TIMEOUT: Duration = Duration::from_secs(5);

// ==================== Errors ====================

/// An error with a stable code for the JSON `code` field. `refusal` carries the bridge's own
/// snake_case reason (`too_small`, `price_unavailable`, ...) when the bridge said no.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeError {
    pub code: &'static str,
    pub message: String,
    pub refusal: Option<String>,
}

impl BridgeError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            refusal: None,
        }
    }
}

impl fmt::Display for BridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for BridgeError {}

// ==================== Bridge code ====================

/// A decoded bridge code. `Debug` hides the macaroon.
#[derive(Clone, PartialEq, Eq)]
pub struct BridgeCode {
    pub url: String,
    /// SHA-256 of the bridge's TLS certificate. `None` only for an onion URL.
    pub cert_sha256: Option<[u8; 32]>,
    pub macaroon_hex: String,
    pub label: String,
    pub node: String,
}

impl fmt::Debug for BridgeCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BridgeCode")
            .field("url", &self.url)
            .field("cert_sha256", &self.cert_sha256.map(hex::encode))
            .field("macaroon_hex", &"<hidden>")
            .field("label", &self.label)
            .field("node", &self.node)
            .finish()
    }
}

#[derive(serde::Deserialize)]
struct RawCode {
    #[serde(default)]
    cert: Option<String>,
    #[serde(default)]
    label: String,
    #[serde(default)]
    macaroon: String,
    #[serde(default)]
    node: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    v: u32,
}

/// Base64 in either alphabet, with or without padding (codes get copied through chat apps).
fn decode_b64_any(s: &str) -> Option<Vec<u8>> {
    let cleaned: String = s
        .trim()
        .trim_end_matches('=')
        .chars()
        .map(|c| match c {
            '+' => '-',
            '/' => '_',
            c => c,
        })
        .collect();
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cleaned)
        .ok()
}

fn b64_to_hex(s: &str) -> Option<String> {
    decode_b64_any(s).map(hex::encode)
}

fn hex_to_b64(hex_str: &str) -> Option<String> {
    hex::decode(hex_str)
        .ok()
        .map(|b| base64::engine::general_purpose::STANDARD.encode(b))
}

fn is_hex(s: &str) -> bool {
    !s.is_empty() && s.len().is_multiple_of(2) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Reads an `lfbridge:` code as the lawyer pasted it. A clearnet URL must carry a cert pin;
/// an onion URL needs none (Tor authenticates the host).
pub fn decode_bridge_code(code: &str) -> Result<BridgeCode, BridgeError> {
    let invalid = |why: &str| {
        BridgeError::new(
            "BRIDGE_CODE_INVALID",
            format!("This bridge code isn't valid ({why}). Copy it again from your node."),
        )
    };
    let body = code
        .trim()
        .strip_prefix(CODE_PREFIX)
        .ok_or_else(|| invalid("it must start with lfbridge:"))?;
    let bytes = decode_b64_any(body).ok_or_else(|| invalid("not base64"))?;
    let raw: RawCode = serde_json::from_slice(&bytes).map_err(|_| invalid("not a bridge code"))?;
    if raw.v != 1 {
        return Err(invalid("unknown version"));
    }
    let macaroon_hex = raw.macaroon.trim().to_ascii_lowercase();
    if !is_hex(&macaroon_hex) {
        return Err(invalid("no key inside"));
    }
    let url = raw.url.trim().trim_end_matches('/').to_string();
    let parsed = url::Url::parse(&url).map_err(|_| invalid("no address inside"))?;
    let onion = is_onion(&url);
    let cert = raw.cert.as_deref().map(str::trim).filter(|c| !c.is_empty());
    let cert_sha256 = match cert {
        Some(c) => Some(parse_cert_fingerprint(c).ok_or_else(|| invalid("bad certificate pin"))?),
        None if onion => None,
        None => return Err(invalid("a non-onion address needs a certificate pin")),
    };
    if !onion && parsed.scheme() != "https" {
        return Err(invalid("a non-onion address must use https"));
    }
    Ok(BridgeCode {
        url,
        cert_sha256,
        macaroon_hex,
        label: raw.label.trim().to_string(),
        node: raw.node.trim().to_string(),
    })
}

/// `"AB:CD:…"` (32 bytes, any case) as stored in `recv_tls_cert_sha256` and in bridge codes.
pub fn parse_cert_fingerprint(s: &str) -> Option<[u8; 32]> {
    let parts: Vec<&str> = s.trim().split(':').collect();
    if parts.len() != 32 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, p) in parts.iter().enumerate() {
        if p.len() != 2 {
            return None;
        }
        out[i] = u8::from_str_radix(p, 16).ok()?;
    }
    Some(out)
}

pub fn is_onion(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .is_some_and(|h| h.ends_with(".onion"))
}

// ==================== Pinned TLS ====================

/// Accepts exactly one certificate: the one whose SHA-256 equals the pin. Handshake
/// signatures are still verified, so a server must hold that certificate's private key.
#[derive(Debug)]
struct PinVerifier {
    pin: [u8; 32],
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let digest = Sha256::digest(end_entity.as_ref());
        if digest.as_slice() == self.pin.as_slice() {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure,
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// An HTTP client that only talks to the server holding the pinned certificate. The ring
/// provider is passed explicitly: with both ring and aws-lc-rs in the graph rustls can't pick
/// one itself. No redirects and no proxy, so the macaroon header can't be sent anywhere else.
pub fn pinned_client(pin: [u8; 32], timeout: Duration) -> Result<reqwest::Client, BridgeError> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| BridgeError::new("BRIDGE_TLS_SETUP", e.to_string()))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinVerifier { pin, provider }))
        .with_no_client_auth();
    reqwest::Client::builder()
        .use_preconfigured_tls(config)
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .map_err(|e| BridgeError::new("BRIDGE_TLS_SETUP", e.to_string()))
}

// ==================== Wire parsing (pure) ====================

/// grpc-gateway sends 64-bit integers as strings; accept numbers too.
fn u64_field(v: &Value, key: &str) -> Option<u64> {
    match v.get(key)? {
        Value::String(s) => s.parse().ok(),
        Value::Number(n) => n.as_u64(),
        _ => None,
    }
}

fn i64_field(v: &Value, key: &str) -> Option<i64> {
    match v.get(key)? {
        Value::String(s) => s.parse().ok(),
        Value::Number(n) => n.as_i64(),
        _ => None,
    }
}

fn str_field<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn bad_reply(what: &str) -> BridgeError {
    BridgeError::new(
        "BRIDGE_BAD_REPLY",
        format!("The lawyer's bridge sent an answer MoreInLaw can't read ({what})."),
    )
}

#[derive(Debug, Clone, PartialEq)]
pub struct BridgeInfo {
    pub open: bool,
    pub refusal_code: String,
    pub refusal: String,
    pub spread: f64,
    pub min_msat: u64,
    pub max_msat: u64,
}

/// The `toBLAKE2b` entry of `GET /v2/bridge/info`.
pub fn parse_info(v: &Value) -> Result<BridgeInfo, BridgeError> {
    let dir = v
        .get("directions")
        .and_then(Value::as_array)
        .and_then(|ds| ds.iter().find(|d| str_field(d, "name") == DIRECTION))
        .ok_or_else(|| bad_reply("no BTC-to-XBT direction"))?;
    Ok(BridgeInfo {
        open: dir.get("open").and_then(Value::as_bool).unwrap_or(false),
        refusal_code: str_field(dir, "refusal_code").to_string(),
        refusal: str_field(dir, "refusal").to_string(),
        spread: dir.get("spread").and_then(Value::as_f64).unwrap_or(0.0),
        min_msat: u64_field(dir, "min_msat").unwrap_or(0),
        max_msat: u64_field(dir, "max_msat").unwrap_or(0),
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct BridgeQuote {
    pub hold_invoice: String,
    pub hash_hex: String,
    pub incoming_msat: u64,
    pub outgoing_msat: u64,
    pub spread: f64,
    pub cltv_delta: u32,
    pub expires_at: i64,
}

/// `POST /v2/bridge/quote` reply.
pub fn parse_quote(v: &Value) -> Result<BridgeQuote, BridgeError> {
    let direction = str_field(v, "direction");
    if !direction.is_empty() && direction != DIRECTION {
        return Err(bad_reply("wrong direction"));
    }
    let hold_invoice = str_field(v, "hold_invoice").to_string();
    if hold_invoice.is_empty() {
        return Err(bad_reply("no hold invoice"));
    }
    let hash_hex = b64_to_hex(str_field(v, "hash"))
        .filter(|h| h.len() == 64)
        .ok_or_else(|| bad_reply("no payment hash"))?;
    Ok(BridgeQuote {
        hold_invoice,
        hash_hex,
        incoming_msat: u64_field(v, "incoming_msat").ok_or_else(|| bad_reply("no amount"))?,
        outgoing_msat: u64_field(v, "outgoing_msat").ok_or_else(|| bad_reply("no amount"))?,
        spread: v.get("spread").and_then(Value::as_f64).unwrap_or(0.0),
        cltv_delta: u64_field(v, "cltv_delta").unwrap_or(0) as u32,
        expires_at: i64_field(v, "expires_at").ok_or_else(|| bad_reply("no expiry"))?,
    })
}

/// The bridge's swap state for one payment hash (`POST /v2/bridge/swap`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SwapState {
    /// Quoted, the client hasn't paid.
    Offered,
    /// The client's BTC is held; the lawyer's XBT invoice isn't paid yet.
    Funded,
    /// The lawyer was paid; the preimage proves it.
    Settled {
        preimage_hex: String,
    },
    /// Unpaid quote past its expiry.
    Expired,
    /// Held BTC given back (the lawyer's node never took the XBT payment).
    Aborted,
    /// Held BTC given back after the payment to the lawyer failed (e.g. their invoice was
    /// cancelled).
    Failed,
    Other(String),
}

pub fn parse_swap(v: &Value) -> SwapState {
    match str_field(v, "state") {
        "offered" => SwapState::Offered,
        "funded" => SwapState::Funded,
        "settled" => match b64_to_hex(str_field(v, "preimage")).filter(|p| p.len() == 64) {
            Some(preimage_hex) => SwapState::Settled { preimage_hex },
            None => SwapState::Other("settled_without_preimage".to_string()),
        },
        "expired" => SwapState::Expired,
        "aborted" => SwapState::Aborted,
        "failed" => SwapState::Failed,
        other => SwapState::Other(other.to_string()),
    }
}

/// The receiving node's state for the lawyer's XBT invoice (`GET /v1/invoice/{hash}`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InvoiceState {
    Open,
    Accepted,
    Settled { preimage_hex: String },
    Canceled,
    Other(String),
}

/// LND returns `r_preimage` for its own invoices even while OPEN, so the preimage is taken
/// only from a SETTLED invoice.
pub fn parse_invoice_state(v: &Value) -> InvoiceState {
    match str_field(v, "state") {
        "OPEN" => InvoiceState::Open,
        "ACCEPTED" => InvoiceState::Accepted,
        "SETTLED" => match b64_to_hex(str_field(v, "r_preimage")).filter(|p| p.len() == 64) {
            Some(preimage_hex) => InvoiceState::Settled { preimage_hex },
            None => InvoiceState::Other("settled_without_preimage".to_string()),
        },
        "CANCELED" => InvoiceState::Canceled,
        other => InvoiceState::Other(other.to_string()),
    }
}

/// grpc-gateway error body `{"code":9,"message":"too_small: …"}`: the bridge's refusal code
/// is the snake_case word before the first colon.
pub fn parse_refusal(body: &str) -> (Option<String>, String) {
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("message").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| body.chars().take(200).collect());
    let code = message
        .split_once(':')
        .map(|(c, _)| c.trim())
        .filter(|c| !c.is_empty() && c.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
        .map(str::to_string);
    (code, message)
}

// ==================== Clients ====================

async fn send_json(
    req: reqwest::RequestBuilder,
    unreachable: &'static str,
    refused: &'static str,
) -> Result<Value, BridgeError> {
    let resp = req.send().await.map_err(|e| {
        // reqwest errors carry the URL, never headers, so the macaroon can't leak here.
        BridgeError::new(unreachable, format!("no answer: {}", e.without_url()))
    })?;
    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| BridgeError::new(unreachable, format!("reply cut off: {e}")))?;
    if !status.is_success() {
        let (refusal, message) = parse_refusal(&body);
        return Err(BridgeError {
            code: refused,
            message,
            refusal,
        });
    }
    serde_json::from_str(&body).map_err(|_| bad_reply("not JSON"))
}

/// The lawyer's bridge, reached with their quote-only bridge code (toBLAKE2b only).
pub struct BridgeClient {
    http: reqwest::Client,
    base: String,
    macaroon_hex: String,
}

impl BridgeClient {
    pub fn new(code: &BridgeCode) -> Result<Self, BridgeError> {
        if is_onion(&code.url) {
            return Err(onion_unsupported());
        }
        let pin = code
            .cert_sha256
            .ok_or_else(|| BridgeError::new("BRIDGE_CODE_INVALID", "the code has no cert pin"))?;
        Ok(Self {
            http: pinned_client(pin, CLIENT_TIMEOUT)?,
            base: code.url.clone(),
            macaroon_hex: code.macaroon_hex.clone(),
        })
    }

    pub fn url(&self) -> &str {
        &self.base
    }

    pub async fn info(&self) -> Result<BridgeInfo, BridgeError> {
        let req = self
            .http
            .get(format!("{}/v2/bridge/info", self.base))
            .timeout(INFO_TIMEOUT)
            .header("Grpc-Metadata-macaroon", &self.macaroon_hex);
        parse_info(&send_json(req, "BRIDGE_UNREACHABLE", "BRIDGE_REFUSED").await?)
    }

    pub async fn quote(&self, invoice: &str) -> Result<BridgeQuote, BridgeError> {
        let req = self
            .http
            .post(format!("{}/v2/bridge/quote", self.base))
            .header("Grpc-Metadata-macaroon", &self.macaroon_hex)
            .json(&json!({ "invoice": invoice }));
        parse_quote(&send_json(req, "BRIDGE_UNREACHABLE", "BRIDGE_REFUSED").await?)
    }

    pub async fn swap(&self, hash_hex: &str) -> Result<SwapState, BridgeError> {
        let hash = hex_to_b64(hash_hex).ok_or_else(|| bad_reply("bad payment hash"))?;
        let req = self
            .http
            .post(format!("{}/v2/bridge/swap", self.base))
            .timeout(WATCH_TIMEOUT)
            .header("Grpc-Metadata-macaroon", &self.macaroon_hex)
            .json(&json!({ "hash": hash }));
        Ok(parse_swap(
            &send_json(req, "BRIDGE_UNREACHABLE", "BRIDGE_REFUSED").await?,
        ))
    }
}

fn onion_unsupported() -> BridgeError {
    BridgeError::new(
        "BRIDGE_ONION_UNSUPPORTED",
        "Onion (Tor) addresses aren't supported yet. Use the node's https address and certificate.",
    )
}

/// The lawyer's receiving Lightning Fork node, reached with an invoice-only macaroon.
pub struct RecvNodeClient {
    http: reqwest::Client,
    base: String,
    macaroon_hex: String,
}

impl RecvNodeClient {
    pub fn new(url: &str, pin: Option<[u8; 32]>, macaroon_hex: &str) -> Result<Self, BridgeError> {
        if is_onion(url) {
            return Err(onion_unsupported());
        }
        let pin = pin.ok_or_else(|| {
            BridgeError::new(
                "RECV_PIN_MISSING",
                "The receiving node's certificate fingerprint is missing.",
            )
        })?;
        let macaroon_hex = macaroon_hex.trim().to_ascii_lowercase();
        if !is_hex(&macaroon_hex) {
            return Err(BridgeError::new(
                "RECV_MACAROON_INVALID",
                "The receiving node's invoice key isn't valid hex.",
            ));
        }
        Ok(Self {
            http: pinned_client(pin, CLIENT_TIMEOUT)?,
            base: url.trim().trim_end_matches('/').to_string(),
            macaroon_hex,
        })
    }

    pub fn url(&self) -> &str {
        &self.base
    }

    /// A plain BOLT11 for the lawyer's fee. Returns (bolt11, payment hash hex).
    pub async fn add_invoice(
        &self,
        sats: i64,
        memo: &str,
        expiry_s: i64,
    ) -> Result<(String, String), BridgeError> {
        let req = self
            .http
            .post(format!("{}/v1/invoices", self.base))
            .header("Grpc-Metadata-macaroon", &self.macaroon_hex)
            .json(&json!({
                "value": sats.to_string(),
                "memo": memo,
                "expiry": expiry_s.to_string(),
            }));
        let v = send_json(req, "RECV_UNREACHABLE", "RECV_ERROR").await?;
        let bolt11 = str_field(&v, "payment_request").to_string();
        let hash = b64_to_hex(str_field(&v, "r_hash")).filter(|h| h.len() == 64);
        match (bolt11.is_empty(), hash) {
            (false, Some(h)) => Ok((bolt11, h)),
            _ => Err(BridgeError::new(
                "RECV_BAD_REPLY",
                "The receiving node's invoice reply is missing fields.",
            )),
        }
    }

    pub async fn lookup(&self, hash_hex: &str) -> Result<InvoiceState, BridgeError> {
        if !is_hex(hash_hex) {
            return Err(BridgeError::new("RECV_BAD_REPLY", "bad payment hash"));
        }
        let req = self
            .http
            .get(format!("{}/v1/invoice/{}", self.base, hash_hex))
            .timeout(WATCH_TIMEOUT)
            .header("Grpc-Metadata-macaroon", &self.macaroon_hex);
        Ok(parse_invoice_state(
            &send_json(req, "RECV_UNREACHABLE", "RECV_ERROR").await?,
        ))
    }

    /// Whether the node answers and accepts the key, without making an invoice. A random hash
    /// is never found, so "unable to locate invoice" means the node is up and took the key.
    /// Any other error (`RECV_UNREACHABLE`, `RECV_ERROR`, `RECV_BAD_REPLY`) is returned as is.
    pub async fn ping(&self) -> Result<(), BridgeError> {
        let hash = hex::encode(rand::random::<[u8; 32]>());
        match self.lookup(&hash).await {
            Ok(_) => Ok(()),
            Err(e) if e.code == "RECV_ERROR" && e.message.contains("unable to locate invoice") => {
                Ok(())
            }
            Err(e) => Err(e),
        }
    }

    /// The Wallet tab's Test: proves the address, certificate pin and key work (`ping`). A key
    /// that can also read channel balances could spend, so it is refused: MoreInLaw must only
    /// ever be able to make and read invoices.
    pub async fn check_key(&self) -> Result<(), BridgeError> {
        match self.ping().await {
            Ok(()) => {}
            Err(e) if e.code == "RECV_ERROR" => {
                return Err(BridgeError::new(
                    "RECV_KEY_REFUSED",
                    format!(
                        "The receiving node refused the invoice key ({}).",
                        e.message
                    ),
                ))
            }
            Err(e) => return Err(e),
        }
        let req = self
            .http
            .get(format!("{}/v1/balance/channels", self.base))
            .timeout(WATCH_TIMEOUT)
            .header("Grpc-Metadata-macaroon", &self.macaroon_hex);
        match send_json(req, "RECV_UNREACHABLE", "RECV_ERROR").await {
            Ok(_) => Err(BridgeError::new(
                "RECV_MACAROON_TOO_POWERFUL",
                "This key can do more than make invoices. Bake an invoice-only key so MoreInLaw \
                 can never spend from your node.",
            )),
            Err(_) => Ok(()),
        }
    }

    /// Cancels an unpaid invoice so a late payment can't land after the row was closed.
    pub async fn cancel(&self, hash_hex: &str) -> Result<(), BridgeError> {
        let hash = hex_to_b64(hash_hex)
            .ok_or_else(|| BridgeError::new("RECV_BAD_REPLY", "bad payment hash"))?;
        let req = self
            .http
            .post(format!("{}/v2/invoices/cancel", self.base))
            .header("Grpc-Metadata-macaroon", &self.macaroon_hex)
            .json(&json!({ "payment_hash": hash }));
        send_json(req, "RECV_UNREACHABLE", "RECV_ERROR")
            .await
            .map(|_| ())
    }
}

/// One lawyer's bridge and receiving node, opened from their `lawyer_bridge_settings` row.
pub struct LawyerBridge {
    pub bridge: BridgeClient,
    pub recv: RecvNodeClient,
}

/// Decrypts the two stored keys (same AES-GCM scheme as the XBTPay key) and builds both
/// pinned clients. Errors never echo key material.
pub fn open_lawyer_bridge(
    enc_key: &[u8; 32],
    bridge_code_enc: &[u8],
    recv_node_url: &str,
    recv_tls_cert_sha256: Option<&str>,
    recv_invoice_macaroon_enc: &[u8],
) -> Result<LawyerBridge, BridgeError> {
    let unreadable = |_| {
        BridgeError::new(
            "CRYPTO_DECRYPT_FAILED",
            "Could not read the lawyer's stored bridge settings.",
        )
    };
    let code = crate::encrypt::decrypt_api_key(enc_key, bridge_code_enc).map_err(unreadable)?;
    let recv_mac =
        crate::encrypt::decrypt_api_key(enc_key, recv_invoice_macaroon_enc).map_err(unreadable)?;
    let recv_pin = match recv_tls_cert_sha256 {
        Some(fp) => Some(parse_cert_fingerprint(fp).ok_or_else(|| {
            BridgeError::new(
                "RECV_PIN_INVALID",
                "The receiving node's certificate fingerprint isn't valid.",
            )
        })?),
        None => None,
    };
    Ok(LawyerBridge {
        bridge: BridgeClient::new(&decode_bridge_code(&code)?)?,
        recv: RecvNodeClient::new(recv_node_url, recv_pin, &recv_mac)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PIN: &str = "CE:D3:3A:76:E0:90:E6:86:DE:09:EC:FD:21:EC:B3:93:14:66:C6:D3:E4:AF:51:64:EF:E2:95:39:8B:98:3C:4A";

    fn encode_code(v: Value) -> String {
        format!(
            "lfbridge:{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string())
        )
    }

    /// The L2 laptop code's shape, with a dummy macaroon.
    fn l2_code_json() -> Value {
        json!({
            "cert": PIN,
            "label": "L2 laptop bridge",
            "macaroon": "0201036c6e6402f801030a10",
            "node": "031faeb821f1c1fd208edf2040678c5fd1656b641a21ff23daf41141ac30bc5083",
            "url": "https://127.0.0.1:18280",
            "v": 1
        })
    }

    #[test]
    fn decode_bridge_code_reads_l2_shape() {
        let code = decode_bridge_code(&encode_code(l2_code_json())).unwrap();
        assert_eq!(code.url, "https://127.0.0.1:18280");
        assert_eq!(code.label, "L2 laptop bridge");
        assert_eq!(code.macaroon_hex, "0201036c6e6402f801030a10");
        assert_eq!(code.cert_sha256, parse_cert_fingerprint(PIN));
        assert!(
            !format!("{code:?}").contains("0201036c"),
            "Debug must hide the macaroon"
        );
    }

    #[test]
    fn decode_accepts_padded_standard_base64() {
        let s = base64::engine::general_purpose::STANDARD.encode(l2_code_json().to_string());
        assert!(decode_bridge_code(&format!("  lfbridge:{s}\n")).is_ok());
    }

    #[test]
    fn rejects_missing_prefix() {
        let code = encode_code(l2_code_json());
        let err = decode_bridge_code(code.trim_start_matches("lfbridge:")).unwrap_err();
        assert_eq!(err.code, "BRIDGE_CODE_INVALID");
    }

    #[test]
    fn rejects_non_onion_without_cert() {
        let mut v = l2_code_json();
        v.as_object_mut().unwrap().remove("cert");
        assert_eq!(
            decode_bridge_code(&encode_code(v)).unwrap_err().code,
            "BRIDGE_CODE_INVALID"
        );
    }

    #[test]
    fn rejects_plain_http_and_bad_version() {
        let mut v = l2_code_json();
        v["url"] = json!("http://127.0.0.1:18280");
        assert!(decode_bridge_code(&encode_code(v)).is_err());
        let mut v = l2_code_json();
        v["v"] = json!(2);
        assert!(decode_bridge_code(&encode_code(v)).is_err());
    }

    #[test]
    fn accepts_onion_without_cert() {
        let mut v = l2_code_json();
        v.as_object_mut().unwrap().remove("cert");
        v["url"] = json!(format!("http://{}.onion:8080", "a".repeat(56)));
        let code = decode_bridge_code(&encode_code(v)).unwrap();
        assert_eq!(code.cert_sha256, None);
        assert!(is_onion(&code.url));
        assert_eq!(
            BridgeClient::new(&code).err().unwrap().code,
            "BRIDGE_ONION_UNSUPPORTED"
        );
    }

    #[test]
    fn parse_cert_fingerprint_roundtrip() {
        let bytes = parse_cert_fingerprint(PIN).unwrap();
        let back = bytes
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(":");
        assert_eq!(back, PIN);
        assert_eq!(parse_cert_fingerprint(&PIN.to_lowercase()), Some(bytes));
        let short = PIN.rsplit_once(':').unwrap().0;
        assert_eq!(parse_cert_fingerprint(short), None, "31 bytes");
        assert_eq!(parse_cert_fingerprint(&PIN.replace(':', "")), None);
    }

    #[test]
    fn parse_info_open_and_refused() {
        // L2 laptop, 2026-12-09.
        let open = json!({"version":1, "node":"031f…", "directions":[{"name":"toBLAKE2b", "open":true,
            "refusal_code":"", "refusal":"", "rate":1, "rate_set_at":"1796779882", "spread":0.015,
            "min_msat":"1000000", "max_msat":"150000000"}]});
        let info = parse_info(&open).unwrap();
        assert!(info.open);
        assert_eq!((info.min_msat, info.max_msat), (1_000_000, 150_000_000));
        assert_eq!(info.spread, 0.015);

        let closed = json!({"directions":[{"name":"toBLAKE2b", "open":false,
            "refusal_code":"price_unavailable", "refusal":"no fresh price",
            "min_msat":"1000000", "max_msat":"150000000"}]});
        let info = parse_info(&closed).unwrap();
        assert!(!info.open);
        assert_eq!(info.refusal_code, "price_unavailable");

        let other_only = json!({"directions":[{"name":"toSHA256", "open":true}]});
        assert_eq!(
            parse_info(&other_only).unwrap_err().code,
            "BRIDGE_BAD_REPLY"
        );
    }

    #[test]
    fn parse_quote_l2() {
        let v = json!({"hold_invoice":"lnbcrt30450n1p433tq", "hash":"cysdzFFBkTsg1OoPaOIoqYyZdynH3Uo1YcC0qtUM+Uw=",
            "incoming_msat":"3045000", "outgoing_msat":"3000000", "rate":1, "spread":0.015,
            "cltv_delta":938, "direction":"toBLAKE2b", "expires_at":"1796779093"});
        let q = parse_quote(&v).unwrap();
        assert_eq!(
            q.hash_hex,
            "732b1dcc5141913b20d4ea0f68e228a98c997729c7dd4a3561c0b4aad50cf94c"
        );
        assert_eq!((q.incoming_msat, q.outgoing_msat), (3_045_000, 3_000_000));
        assert_eq!((q.cltv_delta, q.expires_at), (938, 1_796_779_093));

        let mut wrong = v.clone();
        wrong["direction"] = json!("toSHA256");
        assert!(parse_quote(&wrong).is_err());
    }

    #[test]
    fn parse_swap_states() {
        let settled = json!({"hash":"cysd…", "state":"settled", "incoming_msat":"3045000",
            "outgoing_msat":"3000000", "preimage":"KuPQkI9C/i7id5vA2fquRGgDZg9i49DjTMOaazdT4dg="});
        let SwapState::Settled { preimage_hex } = parse_swap(&settled) else {
            panic!("settled");
        };
        assert!(crate::services::ln_node::preimage_matches(
            &preimage_hex,
            "732b1dcc5141913b20d4ea0f68e228a98c997729c7dd4a3561c0b4aad50cf94c"
        ));
        assert_eq!(parse_swap(&json!({"state":"offered"})), SwapState::Offered);
        assert_eq!(parse_swap(&json!({"state":"funded"})), SwapState::Funded);
        assert_eq!(parse_swap(&json!({"state":"expired"})), SwapState::Expired);
        assert_eq!(parse_swap(&json!({"state":"failed"})), SwapState::Failed);
        assert_eq!(
            parse_swap(&json!({"state":"aborted", "preimage":""})),
            SwapState::Aborted
        );
        assert!(matches!(
            parse_swap(&json!({"state":"settled", "preimage":""})),
            SwapState::Other(_)
        ));
        assert_eq!(
            parse_swap(&json!({"state":"weird"})),
            SwapState::Other("weird".into())
        );
    }

    #[test]
    fn invoice_preimage_only_when_settled() {
        let pre = "KuPQkI9C/i7id5vA2fquRGgDZg9i49DjTMOaazdT4dg=";
        assert_eq!(
            parse_invoice_state(&json!({"state":"OPEN", "r_preimage": pre})),
            InvoiceState::Open
        );
        assert!(matches!(
            parse_invoice_state(&json!({"state":"SETTLED", "r_preimage": pre})),
            InvoiceState::Settled { .. }
        ));
        assert_eq!(
            parse_invoice_state(&json!({"state":"CANCELED"})),
            InvoiceState::Canceled
        );
    }

    #[test]
    fn parse_refusal_reads_code() {
        let body = r#"{"code":9, "message":"too_small: the amount is below this bridge's minimum; its info gives the bounds", "details":[]}"#;
        let (code, msg) = parse_refusal(body);
        assert_eq!(code.as_deref(), Some("too_small"));
        assert!(msg.starts_with("too_small:"));
        assert_eq!(
            parse_refusal(r#"{"code":2,"message":"unable to locate invoice"}"#).0,
            None
        );
        assert_eq!(parse_refusal("Bad Gateway").0, None);
    }

    #[test]
    fn pin_verifier_accepts_match_rejects_other() {
        let cert_a = CertificateDer::from(b"fixed DER blob A".to_vec());
        let cert_b = CertificateDer::from(b"fixed DER blob B".to_vec());
        let pin: [u8; 32] = Sha256::digest(cert_a.as_ref()).into();
        let v = PinVerifier {
            pin,
            provider: Arc::new(rustls::crypto::ring::default_provider()),
        };
        let name = ServerName::try_from("127.0.0.1").unwrap();
        assert!(v
            .verify_server_cert(&cert_a, &[], &name, &[], UnixTime::now())
            .is_ok());
        assert!(v
            .verify_server_cert(&cert_b, &[], &name, &[], UnixTime::now())
            .is_err());
        assert!(!v.supported_verify_schemes().is_empty());
    }

    #[test]
    fn pinned_client_builds_without_provider_panic() {
        assert!(pinned_client([7u8; 32], Duration::from_secs(1)).is_ok());
        assert_eq!(
            RecvNodeClient::new("https://127.0.0.1:18281", None, "abcd")
                .err()
                .unwrap()
                .code,
            "RECV_PIN_MISSING"
        );
    }
}
