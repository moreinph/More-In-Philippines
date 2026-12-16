use paywall::services::btcpay::{
    create_btcpay_onchain_payment, get_btcpay_onchain_payment, update_btcpay_onchain_received,
};
use sqlx::{postgres::PgPoolOptions, Pool, Postgres};
use std::env;

async fn init_test_db() -> Pool<Postgres> {
    dotenv::dotenv().ok();

    let database_url =
        env::var("DATABASE_URL").expect("DATABASE_URL must be set for end-to-end tests");

    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url)
        .await
        .expect("failed to connect to database");

    // TEMP table mirrors the real schema but is session-scoped and never
    // touches production data. Dropped automatically on disconnect.
    // Indexes are omitted — they aren't needed for correctness in tests.
    sqlx::query(
        r#"
        CREATE TEMP TABLE IF NOT EXISTS btcpay_onchain_payments (
            id SERIAL PRIMARY KEY,
            lawyer_id INTEGER NOT NULL,
            client_id BIGINT,
            btcpay_invoice_id TEXT NOT NULL UNIQUE,
            address TEXT NOT NULL UNIQUE,
            txid TEXT,
            amount_received_sats BIGINT,
            platform_fee_sats BIGINT,
            lawyer_amount_sats BIGINT,
            paid BOOLEAN DEFAULT FALSE,
            forwarded BOOLEAN DEFAULT FALSE,
            forward_txid TEXT,
            forward_error TEXT,
            forward_attempts INTEGER DEFAULT 0,
            last_forward_attempt TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            paid_at TIMESTAMP,
            forwarded_at TIMESTAMP,
            expires_at TIMESTAMP NOT NULL
        )
        "#,
    )
    .execute(&pool)
    .await
    .expect("failed to create temp btcpay_onchain_payments table");

    pool
}

fn unique_invoice_id() -> String {
    format!(
        "test-invoice-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    )
}

// ---------------------------------------------------------------------------

#[tokio::test]
async fn btcpay_onchain_create_and_fetch_roundtrip() {
    let pool = init_test_db().await;

    let lawyer_id = 1;
    let client_id = 1001;
    let btcpay_invoice_id = unique_invoice_id();
    let address = "bcrt1qtestaddress1234567890fake".to_string();
    let expires_at = chrono::Utc::now() + chrono::Duration::hours(1);

    let payment_id = create_btcpay_onchain_payment(
        &pool,
        lawyer_id,
        client_id,
        btcpay_invoice_id.clone(),
        address.clone(),
        expires_at,
    )
    .await
    .expect("create_btcpay_onchain_payment failed");

    let payment = get_btcpay_onchain_payment(&pool, payment_id)
        .await
        .expect("get_btcpay_onchain_payment failed")
        .expect("expected payment row");

    assert_eq!(payment.id, payment_id);
    assert_eq!(payment.lawyer_id, lawyer_id);
    assert_eq!(payment.btcpay_invoice_id, btcpay_invoice_id);
    assert_eq!(payment.address, address);
    assert!(!payment.paid);
    // `forwarded` is TRUE at creation, and this asserted the opposite until the invoice moved
    // into the lawyer's own BTCPay store. There is nothing left for the platform to forward,
    // so the row is marked forwarded to keep `onchain_payment_forwarder` from paying the
    // lawyer a second time out of the platform wallet. See create_btcpay_onchain_payment.
    assert!(payment.forwarded);
}

#[tokio::test]
async fn btcpay_onchain_update_is_read_back() {
    let pool = init_test_db().await;

    let lawyer_id = 2;
    let client_id = 1002;
    let btcpay_invoice_id = unique_invoice_id();
    let address = "bcrt1qtestaddress9876543210fake".to_string();
    let expires_at = chrono::Utc::now() + chrono::Duration::hours(1);

    let payment_id = create_btcpay_onchain_payment(
        &pool,
        lawyer_id,
        client_id,
        btcpay_invoice_id.clone(),
        address.clone(),
        expires_at,
    )
    .await
    .expect("create_btcpay_onchain_payment failed");

    update_btcpay_onchain_received(
        &pool,
        payment_id,
        "txid123",
        10_000,
        1_000,
        9_000,
        true,
        Some("onchain"),
    )
    .await
    .expect("update_btcpay_onchain_received failed");

    let payment = get_btcpay_onchain_payment(&pool, payment_id)
        .await
        .expect("get_btcpay_onchain_payment failed")
        .expect("expected payment row");

    assert_eq!(payment.txid.as_deref(), Some("txid123"));
    assert_eq!(payment.amount_received_sats, Some(10_000));
    assert_eq!(payment.platform_fee_sats, Some(1_000));
    assert_eq!(payment.lawyer_amount_sats, Some(9_000));
    assert!(payment.paid);
}
