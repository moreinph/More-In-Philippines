//! Talks to the platform payment node to inspect lawyer offers and request consultation invoices.
//! If the node is down or rejects an offer, lawyers cannot save their wallet or clients cannot get
//! an invoice. This runs when a lawyer saves a payment offer or a client starts paying; symptoms
//! are invalid offer errors or unreachable wallet notices.

use crate::config::LnNodeConfig;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{Certificate, Client};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fmt;
use std::time::Duration;

const INVALID_OFFER_MSG: &str =
    "This offer isn't valid. Copy it again with your dashboard's copy button.";
/// Shown to the lawyer by Test offer. On 14 Dec the cause was a missing peer, not a channel (F4).
const LAWYER_UNREACHABLE_MSG: &str = "Your node didn't answer. Check that it's online and that other nodes can reach it: a public address, or a channel to a well-connected node.";
const FIXED_AMOUNT_MSG: &str =
    "Make the offer for any amount. MoreInLaw asks for your consultation fee each time.";
const WRONG_CHAIN_MSG: &str = "This offer is for a different network.";
const NODE_UNAVAILABLE_MSG: &str =
    "The payment node is temporarily unavailable. Please try again shortly.";
const BAD_INVOICE_MSG: &str = "The lawyer's node returned an invalid invoice. Please try again.";

/// Machine-coded error returned by BOLT12 decode, fetch, and validation helpers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bolt12Error {
    pub code: &'static str,
    pub message: String,
}

impl Bolt12Error {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for Bolt12Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for Bolt12Error {}

/// Decoded BOLT12 offer fields returned by `/v2/offers/decode`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedOffer {
    pub kind: String,
    pub for_this_chain: bool,
    pub offer_id_hex: String,
    pub canonical: String,
    pub description: String,
    pub amount_msat: u64,
    pub issuer_id_hex: Option<String>,
}

/// Invoice fields returned by `/v2/offers/fetchinvoice`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedInvoice {
    pub bolt12: String,
    pub payment_hash_hex: String,
    pub amount_msat: u64,
    pub created_at: i64,
    pub relative_expiry: u32,
    pub signature_valid: bool,
}

/// Read-only REST client for the platform Lightning node's offers endpoints.
/// Non-custodial by design: only calls `/v2/offers/decode` and `/v2/offers/fetchinvoice`.
#[derive(Clone)]
pub struct LnNodeClient {
    rest_url: String,
    macaroon_hex: String,
    http: Client,
}

impl LnNodeClient {
    /// Build a client configured with the node's optional self-signed TLS cert and a 35 s timeout
    /// (5 s over the 30 s `fetchinvoice` RPC timeout so the node's own error reaches us first).
    pub fn new(cfg: &LnNodeConfig) -> Result<Self, String> {
        let mut builder = Client::builder().timeout(Duration::from_secs(35));
        if let Some(pem) = &cfg.tls_cert_pem {
            let cert = Certificate::from_pem(pem)
                .map_err(|e| format!("Invalid LN_NODE_TLS_CERT_PATH PEM: {e}"))?;
            builder = builder.add_root_certificate(cert);
        }
        let http = builder
            .build()
            .map_err(|e| format!("Failed to build Lightning node HTTP client: {e}"))?;
        Ok(Self {
            rest_url: cfg.rest_url.trim_end_matches('/').to_string(),
            macaroon_hex: cfg.macaroon_hex.clone(),
            http,
        })
    }

    /// Decode a BOLT12 string via `POST /v2/offers/decode`.
    pub async fn decode_offer(&self, offer: &str) -> Result<DecodedOffer, Bolt12Error> {
        let url = format!("{}/v2/offers/decode", self.rest_url);
        let resp = self
            .http
            .post(&url)
            .header("Grpc-Metadata-macaroon", &self.macaroon_hex)
            .json(&json!({ "bolt12": offer }))
            .send()
            .await
            .map_err(|e| {
                tracing::warn!(err = %e, "Lightning node decode_offer request failed");
                Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG)
            })?;

        let status = resp.status();
        let body = resp.text().await.map_err(|e| {
            tracing::warn!(err = %e, "Lightning node decode_offer body read failed");
            Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG)
        })?;

        if !status.is_success() {
            tracing::warn!(
                status = status.as_u16(),
                body = %body,
                "Lightning node decode_offer returned non-success status"
            );
            return Err(map_decode_error(status.as_u16(), &body));
        }

        let value: Value = serde_json::from_str(&body).map_err(|e| {
            tracing::warn!(err = %e, "Lightning node decode_offer returned invalid JSON");
            Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG)
        })?;
        parse_decode_response(&value)
    }

    /// Fetch a fresh BOLT12 invoice from the lawyer's node via `POST /v2/offers/fetchinvoice`.
    pub async fn fetch_invoice(
        &self,
        offer: &str,
        amount_msat: u64,
        payer_note: &str,
    ) -> Result<FetchedInvoice, Bolt12Error> {
        let url = format!("{}/v2/offers/fetchinvoice", self.rest_url);
        let payload = json!({
            "offer": offer,
            "amount_msat": amount_msat.to_string(),
            "payer_note": payer_note,
            "timeout_seconds": 30,
        });
        let resp = self
            .http
            .post(&url)
            .header("Grpc-Metadata-macaroon", &self.macaroon_hex)
            .json(&payload)
            .send()
            .await
            .map_err(|e| {
                tracing::warn!(err = %e, "Lightning node fetch_invoice request failed");
                Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG)
            })?;

        let status = resp.status();
        let body = resp.text().await.map_err(|e| {
            tracing::warn!(err = %e, "Lightning node fetch_invoice body read failed");
            Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG)
        })?;

        if !status.is_success() {
            tracing::warn!(
                status = status.as_u16(),
                body = %body,
                "Lightning node fetch_invoice returned non-success status"
            );
            return Err(map_fetch_error(status.as_u16(), &body));
        }

        let value: Value = serde_json::from_str(&body).map_err(|e| {
            tracing::warn!(err = %e, "Lightning node fetch_invoice returned invalid JSON");
            Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG)
        })?;
        parse_fetch_response(&value)
    }
}

fn map_decode_error(status: u16, body: &str) -> Bolt12Error {
    if status == 401 || status == 403 || matches!(status, 502..=504) {
        return Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG);
    }
    let msg = extract_error_message(body);
    if msg.contains("macaroon") || msg.contains("unauthenticated") || msg.contains("wallet locked")
    {
        return Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG);
    }
    if status == 400 || (status == 500 && !msg.is_empty()) {
        return Bolt12Error::new("BOLT12_INVALID_OFFER", INVALID_OFFER_MSG);
    }
    Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG)
}

fn extract_error_message(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.get("message")
                .or_else(|| v.get("error"))
                .and_then(|m| m.as_str())
                .map(|s| s.to_ascii_lowercase())
        })
        .unwrap_or_else(|| body.trim().to_ascii_lowercase())
}

fn decode_b64_to_hex(
    raw: Option<&str>,
    code: &'static str,
    message: &'static str,
) -> Result<String, Bolt12Error> {
    let Some(s) = raw else {
        return Ok(String::new());
    };
    if s.is_empty() {
        return Ok(String::new());
    }
    let bytes = STANDARD
        .decode(s)
        .map_err(|_| Bolt12Error::new(code, message))?;
    Ok(hex::encode(bytes))
}

fn parse_u64_field(
    v: Option<&Value>,
    code: &'static str,
    message: &'static str,
) -> Result<u64, Bolt12Error> {
    match v {
        None | Some(Value::Null) => Ok(0),
        Some(Value::String(s)) if s.is_empty() => Ok(0),
        Some(Value::String(s)) => s
            .parse::<u64>()
            .map_err(|_| Bolt12Error::new(code, message)),
        Some(Value::Number(n)) => n.as_u64().ok_or_else(|| Bolt12Error::new(code, message)),
        _ => Err(Bolt12Error::new(code, message)),
    }
}

fn parse_u32_field(
    v: Option<&Value>,
    code: &'static str,
    message: &'static str,
) -> Result<u32, Bolt12Error> {
    let n = parse_u64_field(v, code, message)?;
    u32::try_from(n).map_err(|_| Bolt12Error::new(code, message))
}

/// Parse the JSON reply from `/v2/offers/decode` into a typed `DecodedOffer`.
pub fn parse_decode_response(v: &Value) -> Result<DecodedOffer, Bolt12Error> {
    let kind = v
        .get("type")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Bolt12Error::new("BOLT12_INVALID_OFFER", INVALID_OFFER_MSG))?
        .to_string();

    let for_this_chain = v
        .get("for_this_chain")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);

    let offer_id_hex = decode_b64_to_hex(
        v.get("offer_id").and_then(|x| x.as_str()),
        "BOLT12_INVALID_OFFER",
        INVALID_OFFER_MSG,
    )?;

    let offer = v.get("offer");
    let canonical = offer
        .and_then(|o| o.get("bolt12"))
        .and_then(|x| x.as_str())
        .unwrap_or_default()
        .to_string();
    let description = offer
        .and_then(|o| o.get("description"))
        .and_then(|x| x.as_str())
        .unwrap_or_default()
        .to_string();
    let amount_msat = parse_u64_field(
        offer.and_then(|o| o.get("amount_msat")),
        "BOLT12_INVALID_OFFER",
        INVALID_OFFER_MSG,
    )?;
    let issuer_raw = decode_b64_to_hex(
        offer
            .and_then(|o| o.get("issuer_id"))
            .and_then(|x| x.as_str()),
        "BOLT12_INVALID_OFFER",
        INVALID_OFFER_MSG,
    )?;
    let issuer_id_hex = if issuer_raw.is_empty() {
        None
    } else {
        Some(issuer_raw)
    };

    Ok(DecodedOffer {
        kind,
        for_this_chain,
        offer_id_hex,
        canonical,
        description,
        amount_msat,
        issuer_id_hex,
    })
}

/// Parse the JSON reply from `/v2/offers/fetchinvoice` into a typed `FetchedInvoice`.
pub fn parse_fetch_response(v: &Value) -> Result<FetchedInvoice, Bolt12Error> {
    let bolt12 = v
        .get("bolt12")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Bolt12Error::new("BOLT12_BAD_INVOICE", BAD_INVOICE_MSG))?
        .to_string();

    let inv = v
        .get("invoice")
        .ok_or_else(|| Bolt12Error::new("BOLT12_BAD_INVOICE", BAD_INVOICE_MSG))?;

    let payment_hash_hex = decode_b64_to_hex(
        inv.get("payment_hash").and_then(|x| x.as_str()),
        "BOLT12_BAD_INVOICE",
        BAD_INVOICE_MSG,
    )?;
    if payment_hash_hex.len() != 64 {
        return Err(Bolt12Error::new("BOLT12_BAD_INVOICE", BAD_INVOICE_MSG));
    }

    let amount_msat = parse_u64_field(
        inv.get("amount_msat"),
        "BOLT12_BAD_INVOICE",
        BAD_INVOICE_MSG,
    )?;
    let created_at_u64 =
        parse_u64_field(inv.get("created_at"), "BOLT12_BAD_INVOICE", BAD_INVOICE_MSG)?;
    let created_at = i64::try_from(created_at_u64)
        .map_err(|_| Bolt12Error::new("BOLT12_BAD_INVOICE", BAD_INVOICE_MSG))?;
    let relative_expiry = parse_u32_field(
        inv.get("relative_expiry"),
        "BOLT12_BAD_INVOICE",
        BAD_INVOICE_MSG,
    )?;
    let signature_valid = inv
        .get("signature_valid")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);

    Ok(FetchedInvoice {
        bolt12,
        payment_hash_hex,
        amount_msat,
        created_at,
        relative_expiry,
        signature_valid,
    })
}

/// Validate a decoded BOLT12 offer against MoreInLaw's requirements: must be an offer (not an
/// invoice/request), canonical, for this node's chain, and open-amount (`amount_msat == 0`).
pub fn offer_problem(d: &DecodedOffer, input: &str) -> Option<Bolt12Error> {
    if d.kind != "offer" {
        return Some(Bolt12Error::new("BOLT12_INVALID_OFFER", INVALID_OFFER_MSG));
    }
    // Keep this canonical comparison as a fast local guard; Task 3's test fetch against the
    // lawyer's node is the definitive canonical check.
    if d.canonical.is_empty() || input.trim().to_lowercase() != d.canonical.trim().to_lowercase() {
        return Some(Bolt12Error::new("BOLT12_INVALID_OFFER", INVALID_OFFER_MSG));
    }
    if !d.for_this_chain {
        return Some(Bolt12Error::new("BOLT12_WRONG_CHAIN", WRONG_CHAIN_MSG));
    }
    if d.amount_msat != 0 {
        return Some(Bolt12Error::new("BOLT12_FIXED_AMOUNT", FIXED_AMOUNT_MSG));
    }
    None
}

/// Verify that a fetched invoice carries a valid signature and matches the exact fee in satoshis.
pub fn check_invoice(inv: &FetchedInvoice, fee_sats: i64) -> Result<(), Bolt12Error> {
    if !inv.signature_valid {
        return Err(Bolt12Error::new("BOLT12_BAD_INVOICE", BAD_INVOICE_MSG));
    }
    let expected_msat = u64::try_from(fee_sats)
        .ok()
        .and_then(|sats| sats.checked_mul(1000))
        .ok_or_else(|| Bolt12Error::new("BOLT12_BAD_INVOICE", BAD_INVOICE_MSG))?;
    if inv.amount_msat != expected_msat {
        return Err(Bolt12Error::new("BOLT12_BAD_INVOICE", BAD_INVOICE_MSG));
    }
    Ok(())
}

/// Map a non-2xx `/v2/offers/fetchinvoice` HTTP response to a user-facing `Bolt12Error`.
pub fn map_fetch_error(status: u16, body: &str) -> Bolt12Error {
    if status == 401 || status == 403 {
        return Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG);
    }
    let msg = extract_error_message(body);
    if msg.contains("not canonical")
        || msg.contains("invalid offer")
        || msg.contains("bech32")
        || msg.contains("tlv")
        || msg.contains("malformed")
        || status == 400
    {
        return Bolt12Error::new("BOLT12_INVALID_OFFER", INVALID_OFFER_MSG);
    }
    if msg.contains("timed out")
        || msg.contains("timeout")
        || msg.contains("unreachable")
        || msg.contains("no route")
        || msg.contains("no path")
        || msg.contains("unavailable")
        || msg.contains("deadline")
    {
        return Bolt12Error::new("BOLT12_LAWYER_UNREACHABLE", LAWYER_UNREACHABLE_MSG);
    }
    Bolt12Error::new("BOLT12_NODE_UNAVAILABLE", NODE_UNAVAILABLE_MSG)
}

/// Trim whitespace, strip an optional `0x` prefix, and validate a 32-byte (64-char) hex preimage.
pub fn normalize_preimage(input: &str) -> Option<String> {
    let trimmed = input.trim();
    let stripped = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if stripped.len() != 64 || !stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(stripped.to_ascii_lowercase())
}

/// Return true iff `SHA256(preimage_hex) == payment_hash_hex` (both 32-byte hex strings).
pub fn preimage_matches(preimage_hex: &str, payment_hash_hex: &str) -> bool {
    let Ok(preimage) = hex::decode(preimage_hex) else {
        return false;
    };
    let Ok(expected) = hex::decode(payment_hash_hex) else {
        return false;
    };
    if preimage.len() != 32 || expected.len() != 32 {
        return false;
    }
    let digest = Sha256::digest(&preimage);
    digest.as_slice() == expected.as_slice()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_offer() -> DecodedOffer {
        DecodedOffer {
            kind: "offer".to_string(),
            for_this_chain: true,
            offer_id_hex: "ab".repeat(32),
            canonical: "lno1abc".to_string(),
            description: "MoreInLaw consultations".to_string(),
            amount_msat: 0,
            issuer_id_hex: None,
        }
    }

    fn sample_invoice() -> FetchedInvoice {
        FetchedInvoice {
            bolt12: "lni1abc".to_string(),
            payment_hash_hex: "cd".repeat(32),
            amount_msat: 50_000_000,
            created_at: 1_730_000_000,
            relative_expiry: 7200,
            signature_valid: true,
        }
    }

    #[test]
    fn parse_decode_response_reads_base64_and_string_numbers() {
        let offer_id_b64 = STANDARD.encode([0xABu8; 32]);
        let fixture = json!({
            "type": "offer",
            "for_this_chain": true,
            "offer_id": offer_id_b64,
            "offer": {
                "bolt12": "lno1abc",
                "description": "MoreInLaw consultations",
                "amount_msat": "0",
                "issuer_id": ""
            }
        });
        let d = parse_decode_response(&fixture).unwrap();
        assert_eq!(d.kind, "offer");
        assert!(d.for_this_chain);
        assert_eq!(d.offer_id_hex, "ab".repeat(32));
        assert_eq!(d.canonical, "lno1abc");
        assert_eq!(d.description, "MoreInLaw consultations");
        assert_eq!(d.amount_msat, 0);
        assert_eq!(d.issuer_id_hex, None);
    }

    #[test]
    fn parse_fetch_response_reads_invoice_fields() {
        let hash_b64 = STANDARD.encode([0xCDu8; 32]);
        let fixture = json!({
            "bolt12": "lni1xyz",
            "invoice": {
                "payment_hash": hash_b64,
                "amount_msat": "50000000",
                "created_at": "1730000000",
                "relative_expiry": 7200,
                "signature_valid": true
            }
        });
        let inv = parse_fetch_response(&fixture).unwrap();
        assert_eq!(inv.bolt12, "lni1xyz");
        assert_eq!(inv.payment_hash_hex, "cd".repeat(32));
        assert_eq!(inv.amount_msat, 50_000_000);
        assert_eq!(inv.created_at, 1_730_000_000);
        assert_eq!(inv.relative_expiry, 7200);
        assert!(inv.signature_valid);
    }

    #[test]
    fn offer_problem_rejects_non_canonical() {
        let mut d = sample_offer();
        d.canonical = "lno1abqqqc".to_string();
        assert_eq!(
            offer_problem(&d, "lno1abqqqqc").unwrap().code,
            "BOLT12_INVALID_OFFER"
        );
    }

    #[test]
    fn offer_problem_accepts_canonical_with_whitespace_and_case() {
        let d = sample_offer();
        assert!(offer_problem(&d, "  LNO1ABC\n").is_none());
    }

    #[test]
    fn offer_problem_rejects_wrong_kind() {
        let mut d = sample_offer();
        d.kind = "invoice".to_string();
        assert_eq!(
            offer_problem(&d, "lno1abc").unwrap().code,
            "BOLT12_INVALID_OFFER"
        );
    }

    #[test]
    fn offer_problem_rejects_other_chain() {
        let mut d = sample_offer();
        d.for_this_chain = false;
        assert_eq!(
            offer_problem(&d, "lno1abc").unwrap().code,
            "BOLT12_WRONG_CHAIN"
        );
    }

    #[test]
    fn offer_problem_rejects_fixed_amount() {
        let mut d = sample_offer();
        d.amount_msat = 50_000_000;
        assert_eq!(
            offer_problem(&d, "lno1abc").unwrap().code,
            "BOLT12_FIXED_AMOUNT"
        );
    }

    #[test]
    fn check_invoice_accepts_exact_fee() {
        let inv = sample_invoice();
        assert!(check_invoice(&inv, 50_000).is_ok());
    }

    #[test]
    fn check_invoice_rejects_other_amount() {
        let mut inv = sample_invoice();
        inv.amount_msat = 50_000_001;
        assert_eq!(
            check_invoice(&inv, 50_000).unwrap_err().code,
            "BOLT12_BAD_INVOICE"
        );
    }

    #[test]
    fn check_invoice_rejects_unsigned() {
        let mut inv = sample_invoice();
        inv.signature_valid = false;
        assert_eq!(
            check_invoice(&inv, 50_000).unwrap_err().code,
            "BOLT12_BAD_INVOICE"
        );
    }

    #[test]
    fn map_fetch_error_timeout_is_lawyer_unreachable() {
        assert_eq!(
            map_fetch_error(500, r#"{"message":"timed out waiting for invoice"}"#).code,
            "BOLT12_LAWYER_UNREACHABLE"
        );
    }

    #[test]
    fn map_fetch_error_unavailable_is_lawyer_unreachable() {
        assert_eq!(
            map_fetch_error(
                503,
                r#"{"code":14,"message":"Unavailable: destination is unreachable"}"#
            )
            .code,
            "BOLT12_LAWYER_UNREACHABLE"
        );
    }

    #[test]
    fn map_fetch_error_not_canonical_is_invalid_offer() {
        assert_eq!(
            map_fetch_error(500, r#"{"message":"tlv stream is not canonical"}"#).code,
            "BOLT12_INVALID_OFFER"
        );
    }

    #[test]
    fn map_fetch_error_auth_is_node_unavailable() {
        assert_eq!(map_fetch_error(403, "").code, "BOLT12_NODE_UNAVAILABLE");
    }

    #[test]
    fn normalize_preimage_trims_lowercases_and_strips_0x() {
        assert_eq!(
            normalize_preimage(&format!(" 0x{} \n", "AB".repeat(32))),
            Some("ab".repeat(32))
        );
    }

    #[test]
    fn normalize_preimage_rejects_bad_length_or_chars() {
        assert_eq!(normalize_preimage(&"ab".repeat(31)), None);
        assert_eq!(normalize_preimage(&"zz".repeat(32)), None);
    }

    #[test]
    fn preimage_matches_known_vector() {
        assert!(preimage_matches(
            &"00".repeat(32),
            "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925"
        ));
    }

    #[test]
    fn preimage_matches_rejects_other() {
        assert!(!preimage_matches(
            &"01".repeat(32),
            "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925"
        ));
    }
}
