//! Checks how a payment to a lawyer's static address that matched no request is recorded
//! (sweep F10): once, never for an output a request already used, and with one notification to
//! the lawyer. When it fails, money reaches the lawyer and nobody is told.

use paywall::services::onchain_watcher::record_unmatched;
use sqlx::{postgres::PgPoolOptions, Pool, Postgres};
use std::env;

async fn init_test_db() -> Pool<Postgres> {
    dotenv::dotenv().ok();
    let url = env::var("DATABASE_URL").expect("DATABASE_URL must be set for end-to-end tests");
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .expect("failed to connect to database");
    for ddl in [
        "CREATE TEMP TABLE btcpay_onchain_payments (id SERIAL PRIMARY KEY, txid TEXT, vout INT)",
        "CREATE TEMP TABLE unmatched_payments (
            id BIGSERIAL PRIMARY KEY, lawyer_id INT NOT NULL, address TEXT NOT NULL,
            txid TEXT NOT NULL, vout INT NOT NULL, amount_sats BIGINT NOT NULL, height INT,
            seen_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (txid, vout))",
        "CREATE TEMP TABLE notifications (
            id BIGSERIAL PRIMARY KEY, recipient_user_id INT, notif_type TEXT, title TEXT,
            body TEXT, reference_id BIGINT, UNIQUE (recipient_user_id, notif_type, reference_id))",
    ] {
        sqlx::query(ddl).execute(&pool).await.expect(ddl);
    }
    pool
}

async fn count(pool: &Pool<Postgres>, sql: &str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(pool).await.expect(sql)
}

#[tokio::test]
async fn records_once_and_tells_the_lawyer_once() {
    let pool = init_test_db().await;
    assert!(record_unmatched(
        &pool,
        7,
        "bcrt1qstatic",
        "aa".repeat(32).as_str(),
        0,
        50_000,
        101
    )
    .await
    .unwrap());
    assert!(!record_unmatched(
        &pool,
        7,
        "bcrt1qstatic",
        "aa".repeat(32).as_str(),
        0,
        50_000,
        101
    )
    .await
    .unwrap());
    assert_eq!(
        count(&pool, "SELECT count(*) FROM unmatched_payments").await,
        1
    );
    assert_eq!(count(&pool, "SELECT count(*) FROM notifications WHERE recipient_user_id = 7 AND notif_type = 'payment_unmatched'").await, 1);
}

#[tokio::test]
async fn skips_an_output_a_request_already_used() {
    let pool = init_test_db().await;
    sqlx::query("INSERT INTO btcpay_onchain_payments (txid, vout) VALUES ($1, 1)")
        .bind("bb".repeat(32))
        .execute(&pool)
        .await
        .unwrap();
    assert!(!record_unmatched(
        &pool,
        7,
        "bcrt1qstatic",
        "bb".repeat(32).as_str(),
        1,
        49_999,
        101
    )
    .await
    .unwrap());
    assert_eq!(
        count(&pool, "SELECT count(*) FROM unmatched_payments").await,
        0
    );
    assert_eq!(count(&pool, "SELECT count(*) FROM notifications").await, 0);
}
