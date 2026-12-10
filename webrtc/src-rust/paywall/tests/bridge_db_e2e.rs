//! Bridge rows against a copy of the migration-145 table: marked paid once, notified once, closed
//! rows never paid, and the CHECK that keeps the custodial forwarder away from them.
//! Needs DATABASE_URL pointing at a database with schema.sql loaded (like bolt12_db_e2e).

use paywall::handlers::bridge::other_open_quote;
use paywall::services::bridge_watcher::{record_action, BridgeAction, OpenRow};
use paywall::services::btcpay::get_btcpay_onchain_payment;
use sqlx::{postgres::PgPoolOptions, Pool, Postgres};
use std::env;

// sha256(32 zero bytes)
const ZERO_PREIMAGE: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const ZERO_HASH: &str = "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925";

async fn init_test_db() -> Pool<Postgres> {
    dotenv::dotenv().ok();
    let url = env::var("DATABASE_URL").expect("DATABASE_URL must be set for end-to-end tests");
    // One connection: the temp tables below shadow the real ones only on the session that
    // created them. The payments copy keeps migration 145's CHECKs (INCLUDING ALL) but not
    // its foreign keys, so no lawyer profile has to be seeded.
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .expect("failed to connect to database");
    for sql in [
        "CREATE TEMP TABLE IF NOT EXISTS btcpay_onchain_payments \
         (LIKE public.btcpay_onchain_payments INCLUDING ALL)",
        "CREATE TEMP TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, npub TEXT NOT NULL)",
        "CREATE TEMP TABLE IF NOT EXISTS notifications (
            id SERIAL PRIMARY KEY, recipient_user_id INTEGER NOT NULL, notif_type TEXT NOT NULL,
            title TEXT NOT NULL, body TEXT, reference_id BIGINT,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (recipient_user_id, notif_type, reference_id))",
    ] {
        sqlx::query(sql).execute(&pool).await.expect("temp table");
    }
    pool
}

/// Each test uses its own lawyer id and its own hash, so tests can share the database.
async fn seed(
    pool: &Pool<Postgres>,
    lawyer_id: i32,
    hash: &str,
    forwarded: bool,
) -> Result<OpenRow, sqlx::Error> {
    sqlx::query("DELETE FROM btcpay_onchain_payments WHERE lawyer_id = $1 OR payment_hash = $2")
        .bind(lawyer_id)
        .bind(hash)
        .execute(pool)
        .await?;
    for (id, npub) in [(lawyer_id, "npub1lawyer"), (lawyer_id + 1, "npub1client")] {
        sqlx::query("INSERT INTO users (id, npub) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(id)
            .bind(npub)
            .execute(pool)
            .await?;
    }
    let id: i32 = sqlx::query_scalar(
        "INSERT INTO btcpay_onchain_payments
         (lawyer_id, client_id, btcpay_invoice_id, address, expected_amount_sats, payment_hash,
          bridge_hold_invoice, bridge_xbt_invoice, bridge_incoming_msat, bridge_outgoing_msat,
          bridge_spread, bridge_cltv_delta, bridge_status, paid, forwarded, expires_at)
         VALUES ($1, $2, NULL, '', 3000, $3, 'lnbcrt30450n1test', 'lnbcrt30u1test', 3045000,
                 3000000, 0.015, 938, 'quoted', FALSE, $4, now() + interval '10 minutes')
         RETURNING id",
    )
    .bind(lawyer_id)
    .bind(i64::from(lawyer_id + 1))
    .bind(hash)
    .bind(forwarded)
    .fetch_one(pool)
    .await?;
    Ok(OpenRow {
        id,
        lawyer_id,
        client_id: Some(i64::from(lawyer_id + 1)),
        slot_id: None,
        payment_hash: hash.to_string(),
        bridge_status: "quoted".into(),
        amount_sats: 3000,
    })
}

async fn notes(pool: &Pool<Postgres>, payment_id: i32) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM notifications WHERE reference_id = $1")
        .bind(i64::from(payment_id))
        .fetch_one(pool)
        .await
        .unwrap()
}

fn paid() -> BridgeAction {
    BridgeAction::MarkPaid {
        preimage_hex: ZERO_PREIMAGE.into(),
    }
}

#[tokio::test]
async fn mark_paid_once() {
    let pool = init_test_db().await;
    let row = seed(&pool, 990_001, ZERO_HASH, true).await.unwrap();

    assert!(!record_action(&pool, &row, &paid()).await.unwrap());
    let p = get_btcpay_onchain_payment(&pool, row.id)
        .await
        .unwrap()
        .unwrap();
    assert!(p.paid);
    assert_eq!(p.paid_via.as_deref(), Some("bridge"));
    assert_eq!(p.bridge_status.as_deref(), Some("paid"));
    assert_eq!(p.receipt_preimage.as_deref(), Some(ZERO_PREIMAGE));
    assert_eq!(p.txid.as_deref(), Some(ZERO_HASH));
    assert_eq!(
        (
            p.amount_received_sats,
            p.lawyer_amount_sats,
            p.platform_fee_sats
        ),
        (Some(3000), Some(3000), Some(0))
    );
    assert!(p.settled_at.is_some());
    assert_eq!(notes(&pool, row.id).await, 2, "client + lawyer");

    record_action(&pool, &row, &paid()).await.unwrap();
    assert_eq!(
        notes(&pool, row.id).await,
        2,
        "a second pass notifies nobody again"
    );
}

#[tokio::test]
async fn funded_then_paid() {
    let pool = init_test_db().await;
    let hash = "11".repeat(32);
    let row = seed(&pool, 990_011, &hash, true).await.unwrap();

    assert!(!record_action(&pool, &row, &BridgeAction::SetFunded)
        .await
        .unwrap());
    let p = get_btcpay_onchain_payment(&pool, row.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (p.bridge_status.as_deref(), p.paid),
        (Some("funded"), false)
    );

    // The hash is arbitrary here; record_action trusts plan_bridge's preimage check.
    record_action(&pool, &row, &paid()).await.unwrap();
    let p = get_btcpay_onchain_payment(&pool, row.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!((p.bridge_status.as_deref(), p.paid), (Some("paid"), true));
}

#[tokio::test]
async fn refunded_row_never_paid() {
    let pool = init_test_db().await;
    let hash = "22".repeat(32);
    let row = seed(&pool, 990_021, &hash, true).await.unwrap();

    assert!(
        record_action(&pool, &row, &BridgeAction::Refunded)
            .await
            .unwrap(),
        "cancel the XBT invoice"
    );
    record_action(&pool, &row, &paid()).await.unwrap();
    record_action(&pool, &row, &BridgeAction::SetFunded)
        .await
        .unwrap();
    let p = get_btcpay_onchain_payment(&pool, row.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (p.bridge_status.as_deref(), p.paid),
        (Some("refunded"), false)
    );
    assert_eq!(notes(&pool, row.id).await, 0);
}

#[tokio::test]
async fn bridge_row_requires_forwarded_true() {
    let pool = init_test_db().await;
    let err = seed(&pool, 990_031, &"33".repeat(32), false)
        .await
        .err()
        .expect("CHECK must refuse");
    assert!(
        err.to_string()
            .contains("btcpay_onchain_payments_bridge_fields_check"),
        "{err}"
    );
}

/// One row for the open-quote check: `expires_in_s` may be negative (already expired).
async fn quote_row(
    pool: &Pool<Postgres>,
    lawyer_id: i32,
    client_id: i64,
    slot_id: i64,
    status: &str,
    paid: bool,
    expires_in_s: i64,
) {
    sqlx::query(
        "INSERT INTO btcpay_onchain_payments
         (lawyer_id, client_id, btcpay_invoice_id, address, expected_amount_sats, slot_id,
          payment_hash, bridge_hold_invoice, bridge_xbt_invoice, bridge_incoming_msat,
          bridge_outgoing_msat, bridge_spread, bridge_cltv_delta, bridge_status, paid, paid_via,
          forwarded, expires_at)
         VALUES ($1, $2, NULL, '', 3000, $3, md5(random()::text) || md5(random()::text),
                 'lnbcrt30450n1test', 'lnbcrt30u1test', 3045000, 3000000, 0.015, 938, $4, $5,
                 CASE WHEN $5 THEN 'bridge' END, TRUE, now() + make_interval(secs => $6))",
    )
    .bind(lawyer_id)
    .bind(client_id)
    .bind(slot_id)
    .bind(status)
    .bind(paid)
    .bind(expires_in_s as f64)
    .execute(pool)
    .await
    .expect("quote row");
}

async fn clear(pool: &Pool<Postgres>, lawyer_ids: &[i32]) {
    sqlx::query("DELETE FROM btcpay_onchain_payments WHERE lawyer_id = ANY($1)")
        .bind(lawyer_ids)
        .execute(pool)
        .await
        .expect("clear");
}

#[tokio::test]
async fn second_slot_is_refused_while_a_quote_is_open() {
    let pool = init_test_db().await;
    clear(&pool, &[9101]).await;
    quote_row(&pool, 9101, 9201, 1, "quoted", false, 60).await;
    assert!(other_open_quote(&pool, 9201, 9101, Some(2)).await.unwrap());
    // No slot on the new request still counts as another slot.
    assert!(other_open_quote(&pool, 9201, 9101, None).await.unwrap());
}

#[tokio::test]
async fn funded_row_counts_as_open() {
    let pool = init_test_db().await;
    clear(&pool, &[9102]).await;
    quote_row(&pool, 9102, 9202, 1, "funded", false, 60).await;
    assert!(other_open_quote(&pool, 9202, 9102, Some(2)).await.unwrap());
}

#[tokio::test]
async fn same_slot_and_closed_rows_dont_count() {
    let pool = init_test_db().await;
    clear(&pool, &[9103, 9104]).await;
    // Same slot: that's the auto-renewal / retry path, not another quote.
    quote_row(&pool, 9103, 9203, 1, "quoted", false, 60).await;
    assert!(!other_open_quote(&pool, 9203, 9103, Some(1)).await.unwrap());
    clear(&pool, &[9103]).await;
    // Past expiry plus the grace, paid, refunded, failed, expired: all closed.
    quote_row(&pool, 9103, 9203, 1, "quoted", false, -60).await;
    quote_row(&pool, 9103, 9203, 1, "paid", true, 60).await;
    quote_row(&pool, 9103, 9203, 1, "refunded", false, 60).await;
    quote_row(&pool, 9103, 9203, 1, "failed", false, 60).await;
    quote_row(&pool, 9103, 9203, 1, "expired", false, 60).await;
    assert!(!other_open_quote(&pool, 9203, 9103, Some(2)).await.unwrap());
    // Another client's quote, and this client's quote with another lawyer.
    quote_row(&pool, 9103, 9299, 1, "quoted", false, 60).await;
    quote_row(&pool, 9104, 9203, 1, "quoted", false, 60).await;
    assert!(!other_open_quote(&pool, 9203, 9103, Some(2)).await.unwrap());
}
