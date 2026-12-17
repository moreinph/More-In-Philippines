//! One-off, **read-only** audit: reports every approved lawyer whose kind-0 `about` field is
//! entirely an image reference (a stray picture URL or base64 data URI) instead of real bio
//! text — the signature of a historical bug (fixed in `d9440e27`) where an older
//! `CGenerateKey.tsx` signup flow called `publishMetadata` with positional arguments and put
//! the uploaded picture URL into the `about` slot instead of `picture`.
//!
//! The fix only changed the code going forward — Nostr kind-0 events are user-signed (private
//! keys never leave the client), so nothing server-side can re-sign and republish a corrected
//! profile on an affected lawyer's behalf. This script exists purely to find out who's still
//! affected, so they can be asked to resave their own profile through Profile Settings (now
//! fixed) to publish a corrected event.
//!
//! Never writes to Postgres or to any relay — only reads.
//!
//! Run once, from `webrtc/src-rust`:
//!     cargo run --example audit_corrupted_bios
//!
//! Needs `DATABASE_URL` and `HOST_BADGE_RELAYS` (reused as the read-side relay list — same
//! relays the frontend publishes/reads profiles from). Reads `.env` via `dotenv`, same as the
//! main binary and the other examples.
//!
//! Deliberately standalone rather than importing from `main.rs`'s module tree: this crate has
//! no `[lib]` target (binary-only) — see `generate_host_key.rs` / `backfill_nip58_badges.rs`
//! for the same constraint.

use nostr_sdk::prelude::*;
use serde_json::Value;
use sqlx::postgres::PgPoolOptions;
use std::time::Duration;

/// Mirrors the frontend's `looksLikeImageReference` in
/// `src/components/Utils/NostrUtilsGlobal.ts` — keep both in sync if either changes. Anchored
/// to the whole string, not a substring match, so a bio that merely mentions a URL isn't
/// flagged.
fn looks_like_image_reference(value: &str) -> bool {
    let v = value.trim();
    if v.is_empty() {
        return false;
    }
    if v.starts_with("data:image/") && v.contains(";base64,") {
        return true;
    }
    if let Some(rest) = v
        .strip_prefix("http://")
        .or_else(|| v.strip_prefix("https://"))
    {
        let without_query = rest.split('?').next().unwrap_or(rest);
        let lower = without_query.to_lowercase();
        return [".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".bmp"]
            .iter()
            .any(|ext| lower.ends_with(ext));
    }
    false
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Both `ring` and `aws-lc-rs` end up in the dependency graph transitively, so rustls can't
    // auto-select a `CryptoProvider` — without this, the first relay TLS handshake panics.
    let _ = rustls::crypto::ring::default_provider().install_default();

    dotenv::dotenv().ok();

    let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL must be set");
    let relays: Vec<String> = std::env::var("HOST_BADGE_RELAYS")
        .expect("HOST_BADGE_RELAYS must be set")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if relays.is_empty() {
        return Err("HOST_BADGE_RELAYS is set but empty".into());
    }

    let pool = PgPoolOptions::new().connect(&database_url).await?;

    let npubs: Vec<String> = sqlx::query_scalar!(
        "SELECT u.npub FROM users u JOIN lawyer_approval_requests lar ON lar.user_id = u.id
         WHERE u.role = 'lawyer' AND lar.approval_status = 'approved' ORDER BY u.id"
    )
    .fetch_all(&pool)
    .await?;

    if npubs.is_empty() {
        println!("No approved lawyers found — nothing to audit.");
        return Ok(());
    }
    println!("Auditing {} approved lawyer profile(s)...", npubs.len());

    // Throwaway key: reading public kind-0 events requires no signing and touches no account's
    // own key material.
    let client = Client::new(Keys::generate());
    for relay in &relays {
        client.add_relay(relay).await?;
    }
    client.connect().await;

    let mut affected: Vec<(String, String, String)> = Vec::new();
    let mut checked = 0usize;

    for npub in &npubs {
        let pubkey = match PublicKey::from_bech32(npub) {
            Ok(pk) => pk,
            Err(e) => {
                eprintln!("  skip {npub}: invalid npub ({e})");
                continue;
            }
        };

        let filter = Filter::new().author(pubkey).kind(Kind::Metadata).limit(1);
        let events: Vec<Event> = client
            .fetch_events(filter, Duration::from_secs(10))
            .await?
            .to_vec();
        checked += 1;

        let Some(event) = events.into_iter().max_by_key(|e| e.created_at) else {
            continue;
        };

        let Ok(content) = serde_json::from_str::<Value>(&event.content) else {
            continue;
        };

        let about = content.get("about").and_then(Value::as_str).unwrap_or("");
        let picture = content.get("picture").and_then(Value::as_str).unwrap_or("");

        if looks_like_image_reference(about) && picture.trim().is_empty() {
            let name = content
                .get("displayName")
                .or_else(|| content.get("display_name"))
                .and_then(Value::as_str)
                .unwrap_or("(no name)")
                .to_string();
            affected.push((npub.clone(), name, about.to_string()));
        }
    }

    client.disconnect().await;

    println!("\nChecked {checked}/{} profile(s).", npubs.len());
    if affected.is_empty() {
        println!("No corrupted profiles found.");
    } else {
        println!(
            "\n{} affected account(s) — `about` is a stray image reference with no `picture` set:\n",
            affected.len()
        );
        for (npub, name, about) in &affected {
            println!("  {name}\n    npub: {npub}\n    about: {about}\n");
        }
    }

    Ok(())
}
