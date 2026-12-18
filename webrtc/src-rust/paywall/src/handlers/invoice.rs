// src/handlers/invoice.rs

use actix_web::{get, post, web, HttpRequest, HttpResponse, Responder, ResponseError};
use qrcode::{render::svg, QrCode};
use serde_json::json;
use sqlx::{Postgres, Row};
use std::time::Duration;

use crate::config::Config;
use crate::database::Database;
use crate::handlers::btcpay_onchain::lawyer_btcpay_client;
use crate::models::*;
use crate::services::{
    btcpay as btcpay_service, invoice as invoice_service, nip57 as nip57_service,
    nwc as nwc_service,
};
use lightning_invoice::Invoice;
use std::str::FromStr;

/// The platform no longer receives or forwards payments, so an invoice paid into its old wallet
/// can't be checked or settled here; the client is told to start again instead of polling forever.
fn legacy_invoice_refused() -> HttpResponse {
    HttpResponse::Gone().json(json!({
        "error": "This invoice was made by a payment system MoreInLaw no longer runs. Please start a new booking.",
        "code": "LEGACY_INVOICE_UNSUPPORTED",
        "details": {}
    }))
}

//helper functions to prevent silent fails - these print out status of booking

/// Persists a tier-defining invoice write, or cleans up and reports failure
async fn persist_or_fail(
    db: &Database,
    invoice_id: i32,
    query: sqlx::query::Query<'_, Postgres, sqlx::postgres::PgArguments>,
) -> Result<(), HttpResponse> {
    if let Err(e) = query.execute(&db.pool).await {
        eprintln!("Failed to persist invoice {}: {:?}", invoice_id, e);
        sqlx::query("DELETE FROM invoices WHERE id = $1")
            .bind(invoice_id)
            .execute(&db.pool)
            .await
            .ok();
        return Err(HttpResponse::InternalServerError().json(json!({
            "error": "Failed to persist invoice. Please try again.",
            "code": "INVOICE_WRITE_FAILED"
        })));
    }
    Ok(())
}

/// Marks an invoice paid or reports failure without deletion - retries the next poll
async fn mark_paid_or_fail(db: &Database, invoice_id: i32) -> Result<(), HttpResponse> {
    if let Err(e) = sqlx::query(
        "UPDATE invoices SET paid = TRUE, paid_at = CURRENT_TIMESTAMP WHERE id = $1 AND paid = FALSE",
    )
    .bind(invoice_id)
    .execute(&db.pool)
    .await
    {
        eprintln!("Failed to mark invoice paid: {:?}", e);
        return Err(HttpResponse::InternalServerError().json(json!({
            "error": "Failed to mark invoice paid. Please try again.",
            "code": "INVOICE_PAID_FAILED"
        })));
    }
    Ok(())
}

#[get("/generate-invoice")]
pub async fn generate_invoice(
    req: actix_web::HttpRequest,
    config: web::Data<Config>,
    db: web::Data<Database>,
    query: web::Query<InvoiceQuery>,
) -> impl Responder {
    // PAYMENT_GATE
    if !crate::payments_gate::payments_enabled() {
        return crate::payments_gate::payments_disabled_response();
    }

    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let client_id = claims.user_id as i64;

    let lawyer_id = query.lawyer_id;

    let lawyer_result = sqlx::query(
        "SELECT u.lightning_contact, lp.consultation_fee_sats, lpm.nwc_connection_enc, u.npub \
             FROM users u \
             LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id \
             LEFT JOIN lawyer_payment_methods lpm ON lpm.user_id = u.id \
             WHERE u.id = $1",
    )
    .bind(lawyer_id)
    .fetch_one(&db.pool)
    .await;

    let (lawyer_wallet, consultation_fee_sats, nwc_connection_enc, lawyer_npub) =
        match lawyer_result {
            Ok(row) => {
                let wallet: Option<String> = row.try_get("lightning_contact").unwrap_or(None);
                let fee: i32 = row.try_get("consultation_fee_sats").unwrap_or(1000);
                let nwc_enc: Option<Vec<u8>> = row.try_get("nwc_connection_enc").unwrap_or(None);
                let npub: Option<String> = row.try_get("npub").unwrap_or(None);
                match wallet
                    .map(|w| w.trim().to_string())
                    .filter(|w| !w.is_empty())
                {
                    Some(w) => (w, fee, nwc_enc, npub),
                    None => {
                        return HttpResponse::UnprocessableEntity().json(json!({
                            "error": "This lawyer hasn't set up Lightning payments yet.",
                            "code": "LAWYER_NO_LIGHTNING_CONTACT"
                        }))
                    }
                }
            }
            Err(_) => {
                return HttpResponse::NotFound()
                    .json(json!({"error": "Lawyer not found", "code": "LAWYER_NOT_FOUND"}))
            }
        };

    // NIP-57 zap tier: resolve the lawyer's hex pubkey once up front (used only to build
    // the zap request below — a failure here just means the zap tier is unavailable for
    // this invoice, not a hard error).
    let lawyer_pubkey_hex: Option<String> = lawyer_npub
        .as_deref()
        .filter(|n| !n.trim().is_empty())
        .and_then(|n| nip57_service::npub_to_hex(n).ok());

    // Rate limiting (unchanged)
    let cooldown = Duration::from_secs(30);
    {
        let mut cooldown_map = config
            .wallet_cooldown
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(last_time) = cooldown_map.get(&lawyer_wallet) {
            if last_time.elapsed() < cooldown {
                return HttpResponse::TooManyRequests().json(json!({
                    "error": "Please wait before generating another invoice",
                    "wait_seconds": (cooldown - last_time.elapsed()).as_secs()
                }));
            }
        }
        cooldown_map.insert(lawyer_wallet.clone(), std::time::Instant::now());
    }

    let platform_fee_sats = 0;
    let amount_forwarded_to_lawyer_sats = consultation_fee_sats;
    let total_amount_sats = consultation_fee_sats;

    //CHANGES: SQL Query inserts first before generating qr
    // `lawyer_wallet` is per-invoice history: the payout address the lawyer had when this
    // invoice was made.
    let row = sqlx::query(
        "INSERT INTO invoices (
            lawyer_id, client_id, lawyer_wallet, user_invoice, user_payment_hash,
            consultation_fee_sats, platform_fee_sats, amount_forwarded_to_lawyer_sats,
            total_amount_sats, paid, forwarded_to_lawyer
        )
        VALUES ($1, $2, $3, '', '', $4, $5, $6, $7, FALSE, FALSE)
        RETURNING id, created_at",
    )
    .bind(lawyer_id as i32)
    .bind(client_id)
    .bind(&lawyer_wallet)
    .bind(consultation_fee_sats)
    .bind(platform_fee_sats)
    .bind(amount_forwarded_to_lawyer_sats)
    .bind(total_amount_sats)
    .fetch_one(&db.pool)
    .await;

    let row = match row {
        Ok(r) => r,
        Err(e) => {
            eprintln!("Failed to store invoice: {:?}", e);
            return HttpResponse::InternalServerError().json(json!({
                "error": "Failed to store invoice"
            }));
        }
    };

    let invoice_id: i32 = row.get("id");

    // Try DIRECT (non-custodial) first: mint the BOLT11 on the LAWYER's own wallet via
    // LNURL and, if it supports LUD-21 `verify`, let the client pay it directly. Money
    // settles straight to the lawyer — no platform hop, no forwarding.
    //
    // Only build a zap request (and pay for the Nostr relay round-trip that requires —
    // resolve_relays connects to a live relay with up to a 5s+5s timeout) when the NIP-57
    // tier could actually end up being used. NWC takes priority over nip57_zap_verify in
    // the match below, so a lawyer with NWC already configured would never reach it —
    // skip the relay lookup entirely for them rather than paying its latency for nothing.
    let zap_recipient = if nwc_connection_enc.is_some() {
        None
    } else {
        lawyer_pubkey_hex
            .as_deref()
            .map(|hex| (&config.nostr_zapper_keys, hex))
    };

    let direct = btcpay_service::lnurl_request_invoice(
        &config.http_client,
        &lawyer_wallet,
        total_amount_sats,
        zap_recipient,
    )
    .await;

    let (bolt11, checkout_link, payment_method, address, lightning_payment_hash) = match direct {
        Ok(inv) if inv.verify.is_some() => {
            let verify_url = inv.verify.unwrap();
            // DIRECT: persist the lawyer's invoice + verify URL. Mark forwarded_to_lawyer
            // TRUE so the custodial forwarder never touches this row (nothing to forward),
            // and leave user_payment_hash empty (confirmation keys on verify_url, not BTCPay).
            if let Err(resp) = persist_or_fail(
                &db,
                invoice_id,
                sqlx::query(
                    "UPDATE invoices
                     SET lawyer_invoice = $1, verify_url = $2, user_payment_hash = '',
                         forwarded_to_lawyer = TRUE, payment_tier = 'lud21_direct'
                     WHERE id = $3",
                )
                .bind(&inv.pr)
                .bind(&verify_url)
                .bind(invoice_id),
            )
            .await
            {
                return resp;
            }

            (
                inv.pr,
                String::new(),
                "lud21_direct".to_string(),
                String::new(),
                String::new(),
            )
        }
        // NWC tier: if the lawyer has a read-only Nostr Wallet Connect connection
        // configured, verify the SAME already-minted BOLT11 (by its cryptographic
        // payment_hash, via lookup_invoice) directly against their own wallet ledger.
        // Tried BEFORE NIP-57: NIP-47 requests/responses (kind 23194/23195) are
        // NIP-04/NIP-44 encrypted end-to-end, whereas a zap request/receipt (kind
        // 9734/9735) is a plaintext event broadcast to public relays — see
        // docs/BTC_WALLETS_OVERVIEW.md. This stays non-custodial either way — the
        // client still pays the lawyer's own wallet directly.
        Ok(inv) if nwc_connection_enc.is_some() && Invoice::from_str(&inv.pr).is_ok() => {
            let payment_hash = Invoice::from_str(&inv.pr)
                .unwrap()
                .payment_hash()
                .to_string();

            println!(
                "↩️  Lawyer wallet has no LUD-21 verify — using lawyer's NWC connection to verify invoice {}",
                invoice_id
            );

            if let Err(resp) = persist_or_fail(
                &db,
                invoice_id,
                sqlx::query(
                    "UPDATE invoices
                     SET lawyer_invoice = $1, user_payment_hash = '',
                         forwarded_to_lawyer = TRUE, lawyer_payment_hash = $2,
                         direct_verification_method = 'nwc', payment_tier = 'nwc_verify'
                     WHERE id = $3",
                )
                .bind(&inv.pr)
                .bind(&payment_hash)
                .bind(invoice_id),
            )
            .await
            {
                return resp;
            }

            (
                inv.pr,
                String::new(),
                "nwc_verify".to_string(),
                String::new(),
                payment_hash,
            )
        }
        // NIP-57 zap tier: tried after NWC. NWC is preferred when available since it's
        // encrypted end-to-end (NIP-47 request/response, kind 23194/23195) and verifies
        // directly against the lawyer's own wallet ledger, whereas a zap receipt is a
        // plaintext event broadcast to public relays (kind 9734/9735) — see
        // docs/BTC_WALLETS_OVERVIEW.md. This tier needs zero extra lawyer setup beyond
        // the `npub` every lawyer already has, unlike NWC's connection-string
        // requirement, which is why it's still the next fallback rather than dropping
        // straight to BTCPay. Guarded on a successful payment_hash parse too, so an
        // (extremely unlikely) unparseable BOLT11 here falls straight through to the
        // next arm's identical BTCPay/manual chain instead of duplicating it.
        Ok(inv) if inv.nip57.allows_nostr && Invoice::from_str(&inv.pr).is_ok() => {
            let zapper_pubkey = inv.nip57.nostr_pubkey.clone().unwrap_or_default();
            let payment_hash = Invoice::from_str(&inv.pr)
                .unwrap()
                .payment_hash()
                .to_string();

            println!(
                "⚡ Lawyer wallet has no LUD-21 verify but supports NIP-57 zaps — using zap receipt to verify invoice {}",
                invoice_id
            );

            if let Err(resp) = persist_or_fail(
                &db,
                invoice_id,
                sqlx::query(
                    "UPDATE invoices
                     SET lawyer_invoice = $1, user_payment_hash = '',
                         forwarded_to_lawyer = TRUE, lawyer_payment_hash = $2,
                         direct_verification_method = 'nip57_zap', nip57_zapper_pubkey = $3,
                         payment_tier = 'nip57_zap_verify'
                     WHERE id = $4",
                )
                .bind(&inv.pr)
                .bind(&payment_hash)
                .bind(&zapper_pubkey)
                .bind(invoice_id),
            )
            .await
            {
                return resp;
            }

            (
                inv.pr,
                String::new(),
                "nip57_zap_verify".to_string(),
                String::new(),
                payment_hash,
            )
        }
        Ok(inv) => {
            // The lawyer's own wallet resolved and minted a real BOLT11, but it
            // doesn't support LUD-21 `verify` and has no usable NWC connection or
            // NIP-57 zap support either. Before falling back to the client self-report
            // manual-confirm tier (unreliable — many popular custodial wallets, e.g.
            // Wallet of Satoshi, never expose a payment preimage to the payer's UI at
            // all), try TIER 2 first: a Lightning invoice minted on the lawyer's OWN
            // BTCPay store. That's still auto-confirmed via check-payment polling,
            // no preimage or manual action needed from the client — strictly more
            // reliable than manual confirm, so it's attempted first even though it
            // was historically labeled "tier 2".
            let tier2_lightning = match lawyer_btcpay_client(&db, lawyer_id).await {
                Ok(btcpay) => btcpay
                    .create_lightning_invoice(
                        total_amount_sats,
                        &format!("Consultation with lawyer ID {}", lawyer_id),
                        1800, //30 minutes
                        query.return_url.as_deref(),
                    )
                    .await
                    .ok(),
                Err(_) => None,
            };

            match tier2_lightning {
                Some((btcpay_invoice_id, checkout_link, bolt11)) => {
                    println!(
                        "↩️  Lawyer wallet has no LUD-21 verify — falling back to lawyer's own BTCPay Lightning for invoice {}",
                        invoice_id
                    );

                    // Same reuse pattern as the "LNURL unreachable" tier 2 below: store
                    // the BTCPay invoice id (the polling key) in user_payment_hash,
                    // checkout link in user_invoice, and the BOLT11 in lawyer_invoice.
                    if let Err(resp) = persist_or_fail(
                        &db,
                        invoice_id,
                        sqlx::query(
                            "UPDATE invoices
                             SET user_payment_hash = $1, user_invoice = $2, lawyer_invoice = $3,
                                 forwarded_to_lawyer = TRUE,
                                 payment_tier = 'lawyer_btcpay_lightning_fallback'
                             WHERE id = $4",
                        )
                        .bind(&btcpay_invoice_id)
                        .bind(&checkout_link)
                        .bind(&bolt11)
                        .bind(invoice_id),
                    )
                    .await
                    {
                        return resp;
                    }

                    (
                        bolt11,
                        checkout_link,
                        "lawyer_btcpay_lightning_fallback".to_string(),
                        String::new(),
                        String::new(),
                    )
                }
                None => {
                    // TIER 1.5 (still non-custodial, manually confirmed): the lawyer has
                    // no BTCPay store either, so fall back to the LNURL-minted BOLT11 we
                    // already have. Parse it to extract its real cryptographic
                    // payment_hash so confirm_manual_payment can later verify a
                    // submitted preimage against it, instead of trusting invoice_id
                    // alone. Stored in the previously-unused lawyer_payment_hash column
                    // (pairs naturally with lawyer_invoice, the BOLT11 string itself) —
                    // not user_payment_hash, which stays the existing
                    // tier-discriminator/BTCPay-ID field.
                    let lightning_payment_hash: Option<String> = match Invoice::from_str(&inv.pr) {
                        Ok(parsed) => Some(parsed.payment_hash().to_string()),
                        Err(e) => {
                            eprintln!(
                                "⚠️  Failed to parse BOLT11 for invoice {} — manual confirm will be unavailable: {:?}",
                                invoice_id, e
                            );
                            None
                        }
                    };
                    println!(
                        "↩️  Lawyer wallet has no LUD-21 verify and no BTCPay store — falling back to manual self-report for invoice {}",
                        invoice_id
                    );

                    if let Err(resp) = persist_or_fail(
                        &db,
                        invoice_id,
                        sqlx::query(
                            "UPDATE invoices
                             SET lawyer_invoice = $1, user_payment_hash = '',
                                 forwarded_to_lawyer = TRUE, lawyer_payment_hash = $2,
                                 payment_tier = 'lud16_manual_confirm'
                             WHERE id = $3",
                        )
                        .bind(&inv.pr)
                        .bind(&lightning_payment_hash)
                        .bind(invoice_id),
                    )
                    .await
                    {
                        return resp;
                    }

                    let hash_for_response = lightning_payment_hash.clone().unwrap_or_default();
                    (
                        inv.pr,
                        String::new(),
                        "lud16_manual_confirm".to_string(),
                        String::new(),
                        hash_for_response,
                    )
                }
            }
        }
        Err(e) => {
            // The lawyer's own wallet couldn't even mint an invoice (unreachable, node
            // down, etc.) — no BOLT11 to hand the client at all. Never fall back to the
            // PLATFORM's own BTCPay store — try the LAWYER'S OWN BTCPay store instead,
            // Lightning first (tier 2), then on-chain (tier 3) if their store has no
            // Lightning node configured. Funds settle straight to the lawyer either way.
            println!(
                "↩️  Direct LNURL unavailable ({}) — falling back to lawyer's own BTCPay for invoice {}",
                e, invoice_id
            );

            let btcpay = match lawyer_btcpay_client(&db, lawyer_id).await {
                Ok(client) => client,
                Err(resp) => {
                    sqlx::query("DELETE FROM invoices WHERE id = $1")
                        .bind(invoice_id)
                        .execute(&db.pool)
                        .await
                        .ok();
                    return resp;
                }
            };

            // TIER 2: Lightning invoice minted on the lawyer's OWN BTCPay store (requires
            // their store to have a connected Lightning node).
            let lightning_result = btcpay
                .create_lightning_invoice(
                    total_amount_sats,
                    &format!("Consultation with lawyer ID {}", lawyer_id),
                    1800, //30 minutes
                    query.return_url.as_deref(),
                )
                .await;

            match lightning_result {
                Ok((btcpay_invoice_id, checkout_link, bolt11)) => {
                    // Store the BTCPay invoice id (the polling key) in user_payment_hash,
                    // checkout link in user_invoice, and the BOLT11 in lawyer_invoice.
                    // forwarded_to_lawyer = TRUE — this settles directly on the lawyer's
                    // own store, so there's nothing for the platform to forward.
                    if let Err(resp) = persist_or_fail(
                        &db,
                        invoice_id,
                        sqlx::query(
                            "UPDATE invoices
                             SET user_payment_hash = $1, user_invoice = $2, lawyer_invoice = $3,
                                 forwarded_to_lawyer = TRUE,
                                 payment_tier = 'lawyer_btcpay_lightning_fallback'
                             WHERE id = $4",
                        )
                        .bind(&btcpay_invoice_id)
                        .bind(&checkout_link)
                        .bind(&bolt11)
                        .bind(invoice_id),
                    )
                    .await
                    {
                        return resp;
                    }

                    (
                        bolt11,
                        checkout_link,
                        "lawyer_btcpay_lightning_fallback".to_string(),
                        String::new(),
                        String::new(),
                    )
                }
                Err(e2) => {
                    println!(
                        "↩️  Lawyer's BTCPay store has no Lightning support ({}) — falling back to on-chain for invoice {}",
                        e2, invoice_id
                    );

                    // TIER 3: on-chain invoice on the lawyer's OWN BTCPay store.
                    let (btcpay_invoice_id, onchain_address, checkout_link) = match btcpay
                        .create_onchain_invoice(total_amount_sats, query.return_url.as_deref())
                        .await
                    {
                        Ok(result) => result,
                        Err(e3) => {
                            sqlx::query("DELETE FROM invoices WHERE id = $1")
                                .bind(invoice_id)
                                .execute(&db.pool)
                                .await
                                .ok();
                            return HttpResponse::InternalServerError().json(json!({
                                "error": format!("Failed to generate invoice: {}", e3),
                                "code": "UPSTREAM_ERROR"
                            }));
                        }
                    };

                    // Same reuse pattern as tier 2, just with the on-chain address instead
                    // of a BOLT11 in lawyer_invoice (no BOLT11 exists on this path).
                    if let Err(resp) = persist_or_fail(
                        &db,
                        invoice_id,
                        sqlx::query(
                            "UPDATE invoices
                             SET user_payment_hash = $1, user_invoice = $2, lawyer_invoice = $3,
                                 forwarded_to_lawyer = TRUE,
                                 payment_tier = 'lawyer_onchain_fallback'
                             WHERE id = $4",
                        )
                        .bind(&btcpay_invoice_id)
                        .bind(&checkout_link)
                        .bind(&onchain_address)
                        .bind(invoice_id),
                    )
                    .await
                    {
                        return resp;
                    }

                    (
                        String::new(),
                        checkout_link,
                        "lawyer_onchain_fallback".to_string(),
                        onchain_address,
                        String::new(),
                    )
                }
            }
        }
    };

    let qr_svg = if !bolt11.is_empty() {
        QrCode::new(bolt11.as_bytes())
            .map(|c| c.render::<svg::Color>().min_dimensions(220, 220).build())
            .unwrap_or_default()
    } else if !address.is_empty() {
        let amount_btc = total_amount_sats as f64 / 100_000_000.0;
        let uri = format!("bitcoin:{}?amount={:.8}", address, amount_btc);
        QrCode::new(uri.as_bytes())
            .map(|c| c.render::<svg::Color>().min_dimensions(220, 220).build())
            .unwrap_or_default()
    } else {
        String::new()
    };

    HttpResponse::Ok().json(InvoiceResponse {
        id: invoice_id,
        checkout_url: checkout_link,
        bolt11,
        qr_svg,
        wallet: lawyer_wallet,
        message: "Invoice generated (expires in 30 minutes)".to_string(),
        consultation_fee_sats,
        total_amount_sats,
        payment_method,
        address,
        lightning_payment_hash,
    })
}

/// CHECK PAYMENT — now polls BTCPay instead of relying on preimage submission
/// The frontend calls this every few seconds after showing the QR code.
/// No more /verify-payment endpoint needed.
#[get("/check-payment")]
pub async fn check_payment(
    req: HttpRequest,
    config: web::Data<Config>,
    db: web::Data<Database>,
    query: web::Query<CheckQuery>,
) -> impl Responder {
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let client_id = claims.user_id as i64;

    // Ownership check before anything else — this endpoint mutates state (deletes
    // expired invoices, marks paid, spawns forwarding) and previously had no auth at
    // all, so an invoice_id was both a state-mutation and payment-status-disclosure
    // oracle to anyone who could guess/enumerate it.
    let owner_row = sqlx::query("SELECT client_id FROM invoices WHERE id = $1")
        .bind(query.invoice_id)
        .fetch_optional(&db.pool)
        .await;

    let owner_client_id: Option<i64> = match owner_row {
        Ok(Some(row)) => row.get("client_id"),
        Ok(None) => {
            return HttpResponse::Ok().json(json!({
                "paid": null,
                "message": "Invoice not found"
            }));
        }
        Err(e) => {
            eprintln!("DB error checking invoice ownership: {}", e);
            return HttpResponse::InternalServerError().json(json!({"error": "Database error"}));
        }
    };

    if owner_client_id != Some(client_id) {
        return HttpResponse::Forbidden().json(json!({
            "error": "You are not the owner of this invoice.",
            "code": "NOT_OWNER"
        }));
    }

    // Check expiration first (unchanged)
    let expiration_check = invoice_service::check_expiration(&db.pool, query.invoice_id).await;

    match expiration_check {
        Ok((is_expired, remaining_seconds)) => {
            if is_expired {
                sqlx::query("DELETE FROM invoices WHERE id = $1")
                    .bind(query.invoice_id)
                    .execute(&db.pool)
                    .await
                    .ok();
                return HttpResponse::Ok().json(json!({
                    "paid": false,
                    "expired": true,
                    "message": "Invoice expired. Please generate a new one."
                }));
            }

            // Get invoice from DB
            let row = sqlx::query(
                "SELECT paid, forwarded_to_lawyer, user_payment_hash, verify_url,
                        lawyer_id, lawyer_invoice, direct_verification_method, lawyer_payment_hash,
                        nip57_zapper_pubkey, verification_attempts, created_at
                 FROM invoices WHERE id = $1",
            )
            .bind(query.invoice_id)
            .fetch_optional(&db.pool)
            .await;

            if let Ok(Some(row)) = row {
                let already_paid: bool = row.get("paid");
                let forwarded: bool = row.get("forwarded_to_lawyer");
                let verify_url: Option<String> = row.get("verify_url");
                // Repurposed for every non-verify fallback tier (manual-confirm BOLT11,
                // or lawyer's-own-BTCPay Lightning/on-chain) to hold that invoice's BOLT11
                // or address. Only ever set together with verify_url = NULL, so this alone
                // distinguishes it from the LUD-21 direct path (verify_url handled above).
                // Whether it's further pollable via BTCPay is told apart below by
                // user_payment_hash: empty means no BTCPay invoice exists (manual-confirm
                // tier — same convention the LUD-21 direct path already uses), non-empty
                // means it's a real BTCPay invoice ID on the lawyer's own store.
                let lawyer_btcpay_detail: Option<String> = row.get("lawyer_invoice");
                let current_attempts: i32 = row.get("verification_attempts");

                // DIRECT (non-custodial) invoice: the client paid a BOLT11 minted by the
                // lawyer's own wallet. Confirm by polling the lawyer's LUD-21 verify URL —
                // there is no platform invoice to poll and nothing to forward.
                if let Some(verify_url) = verify_url {
                    if already_paid {
                        return HttpResponse::Ok().json(json!({ "paid": true, "expired": false }));
                    }
                    return match btcpay_service::check_lnurl_verify(
                        &config.http_client,
                        &verify_url,
                    )
                    .await
                    {
                        Ok(true) => {
                            if let Err(resp) = mark_paid_or_fail(&db, query.invoice_id).await {
                                return resp;
                            }
                            HttpResponse::Ok().json(json!({ "paid": true, "expired": false }))
                        }
                        Ok(false) => HttpResponse::Ok().json(json!({
                            "paid": false,
                            "expired": false,
                            "remaining_seconds": remaining_seconds,
                            "message": "Waiting for payment..."
                        })),
                        Err(e) => {
                            eprintln!("LUD-21 verify check error: {}", e);
                            if invoice_service::increment_and_check_drop(
                                &db.pool,
                                query.invoice_id,
                                current_attempts,
                            )
                            .await
                            {
                                return HttpResponse::Ok().json(json!({
                                    "paid": false,
                                    "expired": true,
                                    "message": "Verification failed repeatedly. Please generate a new invoice."
                                }));
                            }
                            HttpResponse::Ok().json(json!({
                                "paid": false,
                                "expired": false,
                                "remaining_seconds": remaining_seconds,
                                "message": "Waiting for payment..."
                            }))
                        }
                    };
                }

                // NWC tier: verification via the lawyer's own wallet ledger
                // (lookup_invoice by payment_hash), for invoices where the lawyer's
                // lud16 wallet lacked LUD-21 verify but a read-only NWC connection was
                // configured. Same exact-hash guarantee as LUD-21 verify above, just
                // sourced from NIP-47 instead of an HTTP verify URL. Must be checked
                // BEFORE the TIER 1.5 manual-confirm block below, since an nwc_verify
                // row also has lawyer_invoice set and user_payment_hash empty — the
                // same shape TIER 1.5 matches on — and direct_verification_method is
                // the only field that tells the two apart.
                let direct_verification_method: Option<String> =
                    row.get("direct_verification_method");
                if direct_verification_method.as_deref() == Some("nwc") {
                    if already_paid {
                        return HttpResponse::Ok().json(json!({ "paid": true, "expired": false }));
                    }

                    let waiting = || {
                        HttpResponse::Ok().json(json!({
                            "paid": false,
                            "expired": false,
                            "remaining_seconds": remaining_seconds,
                            "message": "Waiting for payment..."
                        }))
                    };

                    let lawyer_payment_hash: Option<String> = row.get("lawyer_payment_hash");
                    let payment_hash = match lawyer_payment_hash.filter(|h| !h.is_empty()) {
                        Some(h) => h,
                        None => return waiting(),
                    };

                    let nwc_lawyer_id: i32 = row.get("lawyer_id");
                    let nwc_enc: Option<Vec<u8>> = sqlx::query(
                        "SELECT nwc_connection_enc FROM lawyer_payment_methods WHERE user_id = $1",
                    )
                    .bind(nwc_lawyer_id)
                    .fetch_optional(&db.pool)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|r| r.try_get("nwc_connection_enc").unwrap_or(None));

                    let connection =
                        match nwc_enc.and_then(|enc| nwc_service::decrypt_connection(&enc).ok()) {
                            Some(c) => c,
                            None => return waiting(),
                        };

                    return match nwc_service::nwc_lookup_invoice(&connection, &payment_hash).await {
                        Ok(true) => {
                            if let Err(resp) = mark_paid_or_fail(&db, query.invoice_id).await {
                                return resp;
                            }
                            HttpResponse::Ok().json(json!({ "paid": true, "expired": false }))
                        }
                        Ok(false) => waiting(),
                        Err(e) => {
                            eprintln!("NWC lookup_invoice error: {}", e);
                            if invoice_service::increment_and_check_drop(
                                &db.pool,
                                query.invoice_id,
                                current_attempts,
                            )
                            .await
                            {
                                return HttpResponse::Ok().json(json!({
                                    "paid": false,
                                    "expired": true,
                                    "message": "Verification failed repeatedly. Please generate a new invoice."
                                }));
                            }
                            waiting()
                        }
                    };
                }

                // NIP-57 zap tier: verification via a relay-published kind 9735 zap
                // receipt, for invoices where the lawyer's lud16 wallet lacked LUD-21
                // verify but advertised NIP-57 zap support (see services::nip57). Same
                // exact-hash guarantee as LUD-21/NWC above, just sourced from a signed
                // relay event instead of an HTTP verify URL or wallet RPC call. Must be
                // checked before TIER 1.5 below for the same reason the "nwc" branch
                // is — both share the lawyer_invoice-set + user_payment_hash-empty shape.
                if direct_verification_method.as_deref() == Some("nip57_zap") {
                    if already_paid {
                        return HttpResponse::Ok().json(json!({ "paid": true, "expired": false }));
                    }

                    let waiting = || {
                        HttpResponse::Ok().json(json!({
                            "paid": false,
                            "expired": false,
                            "remaining_seconds": remaining_seconds,
                            "message": "Waiting for payment..."
                        }))
                    };

                    let lawyer_payment_hash: Option<String> = row.get("lawyer_payment_hash");
                    let payment_hash = match lawyer_payment_hash.filter(|h| !h.is_empty()) {
                        Some(h) => h,
                        None => return waiting(),
                    };

                    let zapper_pubkey: Option<String> = row.get("nip57_zapper_pubkey");
                    let zapper_pubkey = match zapper_pubkey.filter(|p| !p.is_empty()) {
                        Some(p) => p,
                        None => return waiting(),
                    };

                    let nip57_lawyer_id: i32 = row.get("lawyer_id");
                    let lawyer_npub: Option<String> =
                        sqlx::query("SELECT npub FROM users WHERE id = $1")
                            .bind(nip57_lawyer_id)
                            .fetch_optional(&db.pool)
                            .await
                            .ok()
                            .flatten()
                            .and_then(|r| r.try_get("npub").unwrap_or(None));

                    let lawyer_pubkey_hex =
                        match lawyer_npub.and_then(|n| nip57_service::npub_to_hex(&n).ok()) {
                            Some(hex) => hex,
                            None => return waiting(),
                        };

                    let created_at: chrono::DateTime<chrono::Utc> = row.get("created_at");
                    let since_unix = (created_at.timestamp() - 120).max(0) as u64;

                    let relays: Vec<String> =
                        nip57_service::resolve_relays(&lawyer_pubkey_hex).await;

                    let receipts = match nip57_service::find_zap_receipt(
                        &relays,
                        &lawyer_pubkey_hex,
                        since_unix,
                    )
                    .await
                    {
                        Ok(r) => r,
                        Err(e) => {
                            eprintln!(
                                "⚡ NIP-57 zap receipt fetch error for invoice {}: {}",
                                query.invoice_id, e
                            );
                            if invoice_service::increment_and_check_drop(
                                &db.pool,
                                query.invoice_id,
                                current_attempts,
                            )
                            .await
                            {
                                return HttpResponse::Ok().json(json!({
                                    "paid": false,
                                    "expired": true,
                                    "message": "Verification failed repeatedly. Please generate a new invoice."
                                }));
                            }
                            return waiting();
                        }
                    };

                    // Logged unconditionally (not just on failure) so "0 receipts" —
                    // a relay/timing problem — is distinguishable from "receipt(s) found
                    // but rejected", whose specific reasons are logged below. Both cases
                    // previously looked identical from the outside ("still waiting"),
                    // which made the invoice-expiry bug that motivated this logging hard
                    // to diagnose in the first place.
                    println!(
                        "⚡ NIP-57: {} candidate zap receipt(s) found for invoice {}",
                        receipts.len(),
                        query.invoice_id
                    );

                    let paid = receipts.iter().any(|r| {
                        match nip57_service::verify_zap_receipt(r, &zapper_pubkey, &payment_hash) {
                            Ok(()) => true,
                            Err(reason) => {
                                eprintln!(
                                    "⚡ NIP-57: receipt {} rejected for invoice {}: {:?}",
                                    r.id(),
                                    query.invoice_id,
                                    reason
                                );
                                false
                            }
                        }
                    });

                    if paid {
                        if let Err(resp) = mark_paid_or_fail(&db, query.invoice_id).await {
                            return resp;
                        }
                        return HttpResponse::Ok().json(json!({ "paid": true, "expired": false }));
                    }
                    return waiting();
                }

                // TIER 1.5 (manual self-report): the lawyer's own wallet minted a real
                // BOLT11 but has no LUD-21 verify and no BTCPay invoice exists for it
                // (user_payment_hash empty, same convention as the LUD-21 direct path) —
                // there is nothing here the server can poll. The client confirms via
                // /confirm-manual-payment; until then, just report waiting.
                let payment_hash: String = row.get("user_payment_hash");
                if lawyer_btcpay_detail.is_some() && payment_hash.is_empty() {
                    if already_paid {
                        return HttpResponse::Ok().json(json!({
                            "paid": true,
                            "forwarded": true,
                            "meeting_link": format!("https://meet.jit.si/session-{}", query.invoice_id)
                        }));
                    }
                    return HttpResponse::Ok().json(json!({
                        "paid": false,
                        "expired": false,
                        "remaining_seconds": remaining_seconds,
                        "message": "Waiting for you to confirm payment..."
                    }));
                }

                // LAWYER'S OWN BTCPAY FALLBACK (tier 2 Lightning or tier 3 on-chain — never
                // the platform's store): the lawyer's LNURL wallet lacked LUD-21 verify, so
                // this invoice was minted directly on the lawyer's own BTCPay instance.
                // forwarded_to_lawyer is already TRUE (nothing to forward), so once paid the
                // generic "already_paid && forwarded" branch below returns the meeting link —
                // poll here only while still unpaid. BTCPay's basic invoice-status endpoint
                // reports Settled/Processing regardless of whether the underlying payment
                // method was Lightning or on-chain, so one check covers both tiers.
                if let Some(detail) = lawyer_btcpay_detail {
                    if !already_paid {
                        let fallback_lawyer_id: i32 = row.get("lawyer_id");

                        let btcpay =
                            match lawyer_btcpay_client(&db, fallback_lawyer_id as i64).await {
                                Ok(client) => client,
                                Err(resp) => return resp,
                            };

                        return match btcpay.check_lightning_invoice(&payment_hash).await {
                            Ok(status)
                                if matches!(status.status.as_str(), "Settled" | "Processing") =>
                            {
                                if let Err(resp) = mark_paid_or_fail(&db, query.invoice_id).await {
                                    return resp;
                                }
                                HttpResponse::Ok().json(json!({
                                    "paid": true,
                                    "forwarded": true,
                                    "meeting_link": format!("https://meet.jit.si/session-{}", query.invoice_id)
                                }))
                            }
                            Ok(status) if status.status == "Expired" => {
                                sqlx::query("DELETE FROM invoices WHERE id = $1")
                                    .bind(query.invoice_id)
                                    .execute(&db.pool)
                                    .await
                                    .ok();
                                HttpResponse::Ok().json(json!({
                                    "paid": false,
                                    "expired": true,
                                    "message": "Invoice expired. Please generate a new one."
                                }))
                            }
                            Ok(_) => HttpResponse::Ok().json(json!({
                                "paid": false,
                                "expired": false,
                                "remaining_seconds": remaining_seconds,
                                "message": format!("Waiting for payment to {}...", detail)
                            })),
                            Err(e) => {
                                eprintln!("Lawyer's own BTCPay check error: {}", e);
                                if invoice_service::increment_and_check_drop(
                                    &db.pool,
                                    query.invoice_id,
                                    current_attempts,
                                )
                                .await
                                {
                                    return HttpResponse::Ok().json(json!({
                                        "paid": false,
                                        "expired": true,
                                        "message": "Verification failed repeatedly. Please generate a new invoice."
                                    }));
                                }
                                HttpResponse::Ok().json(json!({
                                    "paid": false,
                                    "expired": false,
                                    "remaining_seconds": remaining_seconds,
                                    "message": "Waiting for payment..."
                                }))
                            }
                        };
                    }
                }
                // Already confirmed in a previous poll
                if already_paid && forwarded {
                    return HttpResponse::Ok().json(json!({
                        "paid": true,
                        "forwarded": true,
                        "meeting_link": format!("https://meet.jit.si/session-{}", query.invoice_id)
                    }));
                }

                // Every current tier returned above or marked itself forwarded, so only an invoice
                // from the retired platform-custodial path gets here.
                legacy_invoice_refused()
            } else {
                HttpResponse::Ok().json(json!({
                    "paid": null,
                    "message": "Invoice not found"
                }))
            }
        }
        Err(_) => HttpResponse::Ok().json(json!({
            "paid": null,
            "message": "Invoice not found"
        })),
    }
}

// NOTE: /verify-payment endpoint is REMOVED.
// BTCPay confirms payment server-side — no preimage needed from user.
// The frontend should poll /check-payment every 3 seconds instead.

/// CONFIRM MANUAL PAYMENT — the client pastes the preimage of a tier-1.5 invoice (the
/// lawyer's own wallet resolved a real BOLT11 but doesn't support LUD-21 `verify`, so there
/// is no verify URL and no BTCPay invoice for the server to poll). Only a preimage that
/// hashes to the invoice's payment hash marks it paid, and a paid invoice books without the
/// lawyer: lawyers no longer verify payments, so this check is the whole of the proof.
///
/// Only usable on rows actually in that state (verify_url NULL, lawyer_invoice set,
/// user_payment_hash empty) — anything else has either a real confirmation path already
/// (LUD-21 verify, or a lawyer's-own-BTCPay invoice) or hasn't reached this tier at all.
#[post("/confirm-manual-payment")]
pub async fn confirm_manual_payment(
    req: HttpRequest,
    db: web::Data<Database>,
    body: web::Json<ConfirmManualPaymentQuery>,
) -> impl Responder {
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let client_id = claims.user_id as i64;
    let query = body;

    let row = sqlx::query(
        "SELECT paid, client_id,verify_url, lawyer_invoice, user_payment_hash, lawyer_payment_hash
         FROM invoices WHERE id = $1",
    )
    .bind(query.invoice_id)
    .fetch_optional(&db.pool)
    .await;

    match row {
        Ok(Some(row)) => {
            let already_paid: bool = row.get("paid");
            let owner_client_id: Option<i64> = row.get("client_id");
            if owner_client_id != Some(client_id) {
                return HttpResponse::BadRequest().json(json!({
                    "error": "You are not the owner of this invoice.",
                    "code": "NOT_OWNER"
                }));
            }
            let verify_url: Option<String> = row.get("verify_url");
            let lawyer_invoice: Option<String> = row.get("lawyer_invoice");
            let payment_hash_discriminator: String = row.get("user_payment_hash");
            let lightning_payment_hash: Option<String> = row.get("lawyer_payment_hash");

            let is_manual_confirm_tier = verify_url.is_none()
                && lawyer_invoice.is_some()
                && payment_hash_discriminator.is_empty();

            if !is_manual_confirm_tier {
                return HttpResponse::BadRequest().json(json!({
                    "error": "This invoice isn't awaiting manual confirmation.",
                    "code": "NOT_MANUAL_CONFIRM"
                }));
            }

            let expected_hash = match lightning_payment_hash {
                Some(h) if !h.is_empty() => h,
                _ => {
                    return HttpResponse::UnprocessableEntity().json(json!({
                        "error": "This invoice cannot be confirmed automatically. Please contact support.",
                        "code": "NO_PAYMENT_HASH_ON_RECORD"
                    }));
                }
            };

            let preimage_bytes = match hex::decode(query.preimage.trim()) {
                Ok(b) if b.len() == 32 => b,
                Ok(_) => {
                    return HttpResponse::BadRequest().json(json!({
                        "error": "Invalid preimage: must be 32 bytes (64 hex chars).",
                        "code": "INVALID_PREIMAGE_LENGTH"
                    }));
                }
                Err(_) => {
                    return HttpResponse::BadRequest().json(json!({
                        "error": "Invalid preimage: must be a hex string.",
                        "code": "INVALID_PREIMAGE_ENCODING"
                    }));
                }
            };

            use sha2::{Digest, Sha256};
            let computed_hash = hex::encode(Sha256::digest(&preimage_bytes));

            if computed_hash != expected_hash {
                return HttpResponse::Forbidden().json(json!({
                    "error": "Preimage does not match this invoice's payment hash.",
                    "code": "PREIMAGE_MISMATCH"
                }));
            }

            if !already_paid {
                if let Err(resp) = mark_paid_or_fail(&db, query.invoice_id).await {
                    return resp;
                }
            }

            HttpResponse::Ok().json(json!({
                "paid": true,
                "forwarded": true,
                "meeting_link": format!("https://meet.jit.si/session-{}", query.invoice_id)
            }))
        }
        Ok(None) => HttpResponse::NotFound().json(json!({
            "error": "Invoice not found",
            "code": "INVOICE_NOT_FOUND"
        })),
        Err(e) => {
            eprintln!("DB error confirming manual payment: {}", e);
            HttpResponse::InternalServerError().json(json!({"error": "Database error"}))
        }
    }
}

/// PROBE LNURL — save-time check for the lawyer's wallet.
///
/// Resolves a lud16 / LNURL / raw-URL address and mints a throwaway invoice to learn
/// (a) whether it resolves at all, and (b) whether the callback response carries a
/// LUD-21 `verify` URL (required for direct non-custodial confirmation). The minted
/// probe invoice is never paid and simply expires. Used by Profile → Wallet to warn a
/// lawyer, non-blockingly, when their address will fall back to custodial payments.
#[get("/probe-lnurl")]
pub async fn probe_lnurl(
    req: HttpRequest,
    config: web::Data<Config>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> impl Responder {
    if let Err(e) = crate::auth::check_auth_bearer(&req) {
        return e.error_response();
    }
    let address = query
        .get("address")
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    if address.is_empty() {
        return HttpResponse::BadRequest().json(json!({
            "error": "Missing 'address' parameter",
            "code": "MISSING_ADDRESS"
        }));
    }

    // Probe amount: the caller's consultation fee when supplied, else a small default.
    let amount_sats: i32 = query
        .get("amount_sats")
        .and_then(|v| v.parse().ok())
        .filter(|a| *a > 0)
        .unwrap_or(1000);

    match btcpay_service::lnurl_request_invoice(&config.http_client, &address, amount_sats, None)
        .await
    {
        Ok(inv) => HttpResponse::Ok().json(json!({
            "resolves": true,
            "reachable": true,
            "supports_verify": inv.verify.is_some(),
        })),
        Err(e) => {
            // Distinguish "couldn't reach the address" (metadata fetch failed) from
            // "reached it, but it can't mint an invoice" (callback failed — e.g. the
            // lawyer's Lightning node is down/unsynced). Callback-stage errors are the
            // ones whose text mentions the callback; everything else is a metadata/reach
            // failure. This lets the UI give an actionable message instead of a blanket
            // "couldn't be reached".
            let reached = e.contains("callback");
            let node_cant_mint = e.contains("could not generate invoice") || e.contains("(500)");

            let reason = if node_cant_mint {
                "Your Lightning address resolved, but its Lightning node couldn't create an invoice. \
                 Check that the node is connected and fully synced in BTCPay."
            } else if reached {
                "Your Lightning address resolved, but a test invoice couldn't be created."
            } else {
                "Your Lightning address couldn't be reached — double-check it."
            };

            HttpResponse::Ok().json(json!({
                "resolves": false,
                "reachable": reached,
                "supports_verify": false,
                "reason": reason,
                // Raw upstream error, for logs/debugging — not meant for end users.
                "detail": e,
            }))
        }
    }
}

/// PROBE NWC — save-time connectivity + capability check for a lawyer's Nostr Wallet
/// Connect string, called from Profile → Wallet. Mirrors `/probe-btcpay`: takes the raw
/// connection string the lawyer just typed (write-only once stored, so this is the only
/// time the plaintext is available server-side for a live check) and always responds
/// 200 with a non-blocking warning shape — a probe failure never blocks the save.
#[post("/probe-nwc")]
pub async fn probe_nwc(req: HttpRequest, body: web::Json<serde_json::Value>) -> impl Responder {
    if let Err(e) = crate::auth::check_auth_bearer(&req) {
        return e.error_response();
    }
    let connection = body
        .get("nwc_connection")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if connection.is_empty() {
        return HttpResponse::Ok().json(json!({
            "reachable": false,
            "reason": "NWC connection string is required."
        }));
    }
    if !connection.starts_with("nostr+walletconnect://") {
        return HttpResponse::Ok().json(json!({
            "reachable": false,
            "reason": "NWC connection strings start with nostr+walletconnect://."
        }));
    }

    match nwc_service::nwc_capabilities(&connection).await {
        Ok(info) => {
            let supports_lookup_invoice = info.supports_lookup_invoice();
            HttpResponse::Ok().json(json!({
                "reachable": true,
                "supports_lookup_invoice": supports_lookup_invoice,
                "methods": info.methods,
                "reason": if supports_lookup_invoice {
                    None
                } else {
                    Some("This connection can't call lookup_invoice, so this platform can't use it to confirm payments. Grant a connection scoped to at least lookup_invoice.")
                },
            }))
        }
        Err(reason) => HttpResponse::Ok().json(json!({ "reachable": false, "reason": reason })),
    }
}

/// PROBE WALLET MATCH — save-time consistency check for whether a lawyer's NWC
/// connection actually controls the same wallet as their lightning address. Chains
/// `probe_lnurl` and `probe_nwc`'s underlying calls: mint a disposable invoice via the
/// lud16 address, then ask the NWC wallet if it recognizes that exact invoice. `Ok(_)`
/// either way (settled or not — it's never actually paid) means the SAME wallet minted
/// it; `Err` means either a genuine mismatch or a transient NWC problem (relay hiccup,
/// wrong scope, wallet down) — nwc_lookup_invoice can't cleanly distinguish those, so
/// this is always a non-blocking, advisory 200 response, same shape as its siblings —
/// never gates the actual Save.
#[post("/probe-wallet-match")]
pub async fn probe_wallet_match(
    req: HttpRequest,
    config: web::Data<Config>,
    body: web::Json<serde_json::Value>,
) -> impl Responder {
    if let Err(e) = crate::auth::check_auth_bearer(&req) {
        return e.error_response();
    }

    let address = body
        .get("lightning_contact")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let connection = body
        .get("nwc_connection")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let amount_sats: i32 = body
        .get("amount_sats")
        .and_then(|v| v.as_i64())
        .filter(|a| *a > 0)
        .unwrap_or(1000) as i32;

    if address.is_empty() || connection.is_empty() {
        return HttpResponse::Ok().json(json!({
            "matches": false,
            "stage": None::<String>,
            "reason": "Both a lightning address and an NWC connection are required to test.",
        }));
    }

    // Stage 1: mint a disposable invoice via the lud16 address — same call probe_lnurl
    // already makes, zap_recipient: None since this is a probe, not a real booking. Also
    // surfaces "amount outside LNURL limits" at save-time instead of only at booking-time.
    let inv =
        match btcpay_service::lnurl_request_invoice(
            &config.http_client,
            &address,
            amount_sats,
            None,
        )
        .await
        {
            Ok(inv) => inv,
            Err(e) => return HttpResponse::Ok().json(json!({
                "matches": false,
                "stage": "lnurl",
                "reason": "Your lightning address couldn't mint a test invoice — fix that first.",
                "detail": e,
            })),
        };

    let payment_hash = match Invoice::from_str(&inv.pr) {
        Ok(parsed) => parsed.payment_hash().to_string(),
        Err(e) => {
            return HttpResponse::Ok().json(json!({
                "matches": false,
                "stage": "lnurl",
                "reason": "Got an invoice back, but couldn't parse it.",
                "detail": e.to_string(),
            }))
        }
    };

    // Stage 2: ask the NWC wallet if it recognizes that exact invoice.
    match nwc_service::nwc_lookup_invoice(&connection, &payment_hash).await {
        Ok(_) => HttpResponse::Ok().json(json!({
            "matches": true,
            "stage": None::<String>,
            "reason": None::<String>,
        })),
        Err(e) => HttpResponse::Ok().json(json!({
            "matches": false,
            "stage": "nwc",
            "reason": "This NWC connection doesn't appear to recognize invoices from your lightning address — double-check they're the same wallet.",
            "detail": e,
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::body::to_bytes;
    use actix_web::http::StatusCode;

    #[actix_web::test]
    async fn legacy_custodial_invoice_is_refused() {
        let resp = legacy_invoice_refused();
        assert_eq!(resp.status(), StatusCode::GONE);
        let body: serde_json::Value =
            serde_json::from_slice(&to_bytes(resp.into_body()).await.unwrap()).unwrap();
        assert_eq!(body["code"], "LEGACY_INVOICE_UNSUPPORTED");
        assert!(body["error"].as_str().is_some_and(|m| !m.is_empty()));
        assert!(body["details"].is_object());
    }
}
