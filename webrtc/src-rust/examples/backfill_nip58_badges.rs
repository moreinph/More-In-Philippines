//! One-off backfill: publish the additive NIP-58 badge (kind 30009 Badge
//! Definition + kind 8 Badge Award) for every lawyer who already holds an
//! active platform badge from before this feature shipped.
//!
//! Run once, from `webrtc/src-rust`:
//!     cargo run --example backfill_nip58_badges
//!
//! Needs the same env as normal NIP-58 publishing (`nostr_badge.rs`):
//! `DATABASE_URL`, `HOST_OPERATOR_NSEC`, `HOST_BADGE_RELAYS`,
//! `HOST_BADGE_NAME`, `HOST_BADGE_DESCRIPTION`, `HOST_BADGE_IMAGE_URL`,
//! `HOST_BADGE_THUMB_URL` (thumb optional). Reads `.env` via `dotenv` the
//! same way the main binary does.
//!
//! Deliberately standalone rather than importing `nostr_badge.rs`: this crate
//! has no `[lib]` target (binary-only, see `src/main.rs`), so an `examples/`
//! binary cannot reach `main.rs`'s module tree — see `generate_host_key.rs`
//! for the same constraint. The signing/publish shape below is intentionally
//! kept in lockstep with `publish_lawyer_badge_with_status`'s NIP-58 branch;
//! if that logic changes, mirror the change here too.
//!
//! Idempotent and safe to re-run: only touches lawyer badges where
//! `nip58_award_event_id IS NULL`, and a kind-8 award is only ever sent once
//! per lawyer (this script's own DB write-back is what prevents a second run
//! from re-awarding).

use nostr_sdk::prelude::*;
use sqlx::postgres::PgPoolOptions;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    dotenv::dotenv().ok();

    let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL must be set");
    let operator_nsec =
        std::env::var("HOST_OPERATOR_NSEC").expect("HOST_OPERATOR_NSEC must be set");
    let relays: Vec<String> = std::env::var("HOST_BADGE_RELAYS")
        .expect("HOST_BADGE_RELAYS must be set")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if relays.is_empty() {
        return Err("HOST_BADGE_RELAYS is set but empty".into());
    }

    let name = std::env::var("HOST_BADGE_NAME").expect("HOST_BADGE_NAME must be set");
    let description =
        std::env::var("HOST_BADGE_DESCRIPTION").expect("HOST_BADGE_DESCRIPTION must be set");
    let image_url =
        std::env::var("HOST_BADGE_IMAGE_URL").expect("HOST_BADGE_IMAGE_URL must be set");
    let thumb_url = std::env::var("HOST_BADGE_THUMB_URL")
        .ok()
        .filter(|v| !v.trim().is_empty());

    let keys = Keys::parse(&operator_nsec)?;
    let pool = PgPoolOptions::new().connect(&database_url).await?;

    let npubs: Vec<String> = sqlx::query_scalar!(
        "SELECT npub FROM account_badges
         WHERE badge_type = 'lawyer' AND revoked_at IS NULL AND nip58_award_event_id IS NULL"
    )
    .fetch_all(&pool)
    .await?;

    if npubs.is_empty() {
        println!("No lawyer badges need a NIP-58 backfill — nothing to do.");
        return Ok(());
    }
    println!("Backfilling NIP-58 badge for {} lawyer(s)...", npubs.len());

    let client = Client::new(keys.clone());
    for relay in &relays {
        client.add_relay(relay).await?;
    }
    client.connect().await;

    // One definition, shared by every lawyer on this Host — build/send once.
    let thumbnails = match thumb_url {
        Some(url) => vec![(Url::parse(&url)?, Some(ImageDimensions::new(254, 254)))],
        None => Vec::new(),
    };
    let definition = EventBuilder::define_badge(
        "certified-moreinlawyer",
        Some(name.as_str()),
        Some(description.as_str()),
        Some(Url::parse(&image_url)?),
        Some(ImageDimensions::new(1024, 1024)),
        thumbnails,
    )
    .sign_with_keys(&keys)?;
    if client.send_event(&definition).await?.success.is_empty() {
        return Err("no relay took the badge definition".into());
    }
    let badge_coordinate = Coordinate::new(Kind::BadgeDefinition, keys.public_key())
        .identifier("certified-moreinlawyer")
        .to_string();
    println!("Published Badge Definition: {badge_coordinate}");

    let mut succeeded = 0usize;
    let mut failed = 0usize;
    for npub in npubs {
        let result: Result<(), Box<dyn std::error::Error>> = async {
            let lawyer_pubkey = PublicKey::from_bech32(&npub)?;
            let award =
                EventBuilder::award_badge(&definition, [lawyer_pubkey])?
                    .allow_self_tagging()
                    .sign_with_keys(&keys)?;
            let award_id_hex = award.id.to_hex();
            if client.send_event(&award).await?.success.is_empty() {
                return Err("no relay took the award".into());
            }

            sqlx::query!(
                "UPDATE account_badges
                 SET nip58_award_event_id = $1, nip58_badge_coordinate = $2
                 WHERE npub = $3 AND badge_type = 'lawyer' AND revoked_at IS NULL",
                award_id_hex,
                badge_coordinate,
                npub,
            )
            .execute(&pool)
            .await?;
            Ok(())
        }
        .await;

        match result {
            Ok(()) => {
                println!("  ok:   {npub}");
                succeeded += 1;
            }
            Err(e) => {
                eprintln!("  FAIL: {npub} — {e}");
                failed += 1;
            }
        }
    }

    client.disconnect().await;
    println!("Done. {succeeded} succeeded, {failed} failed.");
    Ok(())
}
