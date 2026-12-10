//! The Wallet tab's bridge-settings save against a copy of the migration-145 table: blank keys
//! keep the stored ones, a new code or address clears the last good check, and the CHECK that
//! only takes an upper-case fingerprint. Needs DATABASE_URL with schema.sql loaded.

use paywall::handlers::bridge::{store_settings, SettingsRow};
use sqlx::{postgres::PgPoolOptions, Pool, Postgres, Row};
use std::env;

const FP: &str = "CE:D3:3A:76:E0:90:E6:86:DE:09:EC:FD:21:EC:B3:93:14:66:C6:D3:E4:AF:51:64:EF:E2:95:39:8B:98:3C:4A";
const URL: &str = "https://127.0.0.1:18281";

async fn init_test_db() -> Pool<Postgres> {
    dotenv::dotenv().ok();
    let url = env::var("DATABASE_URL").expect("DATABASE_URL must be set for end-to-end tests");
    // One connection: the temp table shadows the real one only on its own session. It keeps
    // 145's CHECK (INCLUDING ALL) but not the foreign key, so no lawyer profile is needed.
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .expect("failed to connect to database");
    sqlx::query(
        "CREATE TEMP TABLE IF NOT EXISTS lawyer_bridge_settings \
         (LIKE public.lawyer_bridge_settings INCLUDING ALL)",
    )
    .execute(&pool)
    .await
    .expect("temp table");
    pool
}

fn row<'a>(code: Option<u8>, url: &'a str, fp: &'a str, mac: Option<u8>) -> SettingsRow<'a> {
    SettingsRow {
        enabled: true,
        code_enc: code.map(|b| vec![b; 40]),
        recv_url: url,
        recv_fp: fp,
        mac_enc: mac.map(|b| vec![b; 40]),
    }
}

async fn first_save(pool: &Pool<Postgres>, lawyer_id: i32) {
    sqlx::query("DELETE FROM lawyer_bridge_settings WHERE lawyer_id = $1")
        .bind(lawyer_id)
        .execute(pool)
        .await
        .unwrap();
    store_settings(pool, lawyer_id, false, &row(Some(1), URL, FP, Some(2)))
        .await
        .unwrap();
    sqlx::query(
        "UPDATE lawyer_bridge_settings SET last_health_check_at = now() WHERE lawyer_id = $1",
    )
    .bind(lawyer_id)
    .execute(pool)
    .await
    .unwrap();
}

/// (code first byte, macaroon first byte, enabled, health check still set)
async fn stored(pool: &Pool<Postgres>, lawyer_id: i32) -> (u8, u8, bool, bool) {
    let r = sqlx::query(
        "SELECT bridge_code_enc, recv_invoice_macaroon_enc, enabled, \
                last_health_check_at IS NOT NULL AS checked \
         FROM lawyer_bridge_settings WHERE lawyer_id = $1",
    )
    .bind(lawyer_id)
    .fetch_one(pool)
    .await
    .unwrap();
    let code: Vec<u8> = r.get("bridge_code_enc");
    let mac: Vec<u8> = r.get("recv_invoice_macaroon_enc");
    (code[0], mac[0], r.get("enabled"), r.get("checked"))
}

#[tokio::test]
async fn blank_keys_keep_the_stored_ones() {
    let pool = init_test_db().await;
    first_save(&pool, 990_001).await;
    let mut off = row(None, URL, FP, None);
    off.enabled = false;
    store_settings(&pool, 990_001, true, &off).await.unwrap();
    assert_eq!(stored(&pool, 990_001).await, (1, 2, false, true));
}

#[tokio::test]
async fn new_code_or_address_clears_the_last_check() {
    let pool = init_test_db().await;
    first_save(&pool, 990_002).await;
    store_settings(&pool, 990_002, true, &row(Some(7), URL, FP, None))
        .await
        .unwrap();
    assert_eq!(stored(&pool, 990_002).await, (7, 2, true, false));

    first_save(&pool, 990_002).await;
    let moved = "https://127.0.0.1:19999";
    store_settings(&pool, 990_002, true, &row(None, moved, FP, None))
        .await
        .unwrap();
    assert_eq!(stored(&pool, 990_002).await, (1, 2, true, false));
}

#[tokio::test]
async fn second_first_save_replaces_the_row() {
    let pool = init_test_db().await;
    first_save(&pool, 990_003).await;
    store_settings(&pool, 990_003, false, &row(Some(5), URL, FP, Some(6)))
        .await
        .unwrap();
    assert_eq!(stored(&pool, 990_003).await, (5, 6, true, false));
}

#[tokio::test]
async fn check_refuses_a_lower_case_fingerprint() {
    let pool = init_test_db().await;
    sqlx::query("DELETE FROM lawyer_bridge_settings WHERE lawyer_id = 990004")
        .execute(&pool)
        .await
        .unwrap();
    let lower = FP.to_lowercase();
    let err = store_settings(&pool, 990_004, false, &row(Some(1), URL, &lower, Some(2)))
        .await
        .unwrap_err();
    assert!(
        err.to_string()
            .contains("lawyer_bridge_settings_cert_check"),
        "{err}"
    );
}
