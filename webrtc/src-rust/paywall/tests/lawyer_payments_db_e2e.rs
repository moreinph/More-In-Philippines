//! Checks the lawyer's payment log (sweep F11): the lawyer sees the payments that reached them,
//! from every client and by route, and not the attempts that never received anything.
//! When it fails, the Gain tab says "No payments yet." to a lawyer who was paid.

use paywall::services::lawyer_payments::received_payments;
use sqlx::{postgres::PgPoolOptions, Pool, Postgres};
use std::env;

// TEMP table: session-scoped, shadows the real one, so no real payment is touched.
async fn init_test_db() -> Pool<Postgres> {
    dotenv::dotenv().ok();
    let url = env::var("DATABASE_URL").expect("DATABASE_URL must be set for end-to-end tests");
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .expect("failed to connect to database");
    sqlx::query(
        "CREATE TEMP TABLE btcpay_onchain_payments (
            id SERIAL PRIMARY KEY,
            lawyer_id INT NOT NULL,
            client_id BIGINT,
            paid BOOLEAN NOT NULL DEFAULT FALSE,
            amount_received_sats BIGINT,
            txid TEXT,
            paid_via TEXT,
            bridge_status TEXT,
            bolt12_invoice TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            paid_at TIMESTAMPTZ,
            resolution TEXT,
            watch_status TEXT
        )",
    )
    .execute(&pool)
    .await
    .expect("failed to create temp btcpay_onchain_payments");
    sqlx::query(
        "CREATE TEMP TABLE unmatched_payments (
            id BIGSERIAL PRIMARY KEY, lawyer_id INT NOT NULL, address TEXT NOT NULL,
            txid TEXT NOT NULL, vout INT NOT NULL, amount_sats BIGINT NOT NULL, height INT,
            seen_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    )
    .execute(&pool)
    .await
    .expect("failed to create temp unmatched_payments");
    pool
}

#[allow(clippy::too_many_arguments)]
async fn row(
    pool: &Pool<Postgres>,
    lawyer: i32,
    client: i64,
    paid: bool,
    received: Option<i64>,
    paid_via: Option<&str>,
    bolt12: bool,
    age_min: i32,
) {
    sqlx::query(
        "INSERT INTO btcpay_onchain_payments
           (lawyer_id, client_id, paid, amount_received_sats, txid, paid_via, bolt12_invoice, created_at)
         VALUES ($1, $2, $3, $4, CASE WHEN $4 IS NULL THEN NULL ELSE 'tx' END, $5,
                 CASE WHEN $6 THEN 'lni1x' END, now() - make_interval(mins => $7))",
    )
    .bind(lawyer)
    .bind(client)
    .bind(paid)
    .bind(received)
    .bind(paid_via)
    .bind(bolt12)
    .bind(age_min)
    .execute(pool)
    .await
    .expect("insert payment");
}

#[tokio::test]
async fn lists_what_reached_the_lawyer_from_every_client_newest_first() {
    let pool = init_test_db().await;
    row(&pool, 7, 101, true, Some(3000), Some("onchain"), false, 30).await;
    row(&pool, 7, 102, true, Some(3000), Some("lightning"), true, 20).await;
    // Money arrived but the payment never counted as paid (sweep X3): the lawyer still sees it.
    row(&pool, 7, 103, false, Some(2000), Some("onchain"), false, 10).await;
    // Attempts that never received anything stay out.
    row(&pool, 7, 104, false, None, None, true, 5).await;
    row(&pool, 7, 105, false, None, None, false, 1).await;
    // Another lawyer's payment stays out.
    row(&pool, 8, 101, true, Some(9000), Some("onchain"), false, 0).await;

    let got = received_payments(&pool, 7, 5).await.expect("read log");
    let summary: Vec<(i64, &str, &str)> = got
        .iter()
        .map(|p| (p.amount_sats, p.rail, p.status))
        .collect();
    assert_eq!(
        summary,
        vec![
            (2000, "onchain", "pending"),
            (3000, "bolt12", "paid"),
            (3000, "onchain", "paid")
        ]
    );
}

#[tokio::test]
async fn keeps_to_the_limit() {
    let pool = init_test_db().await;
    for i in 0..7 {
        row(
            &pool,
            7,
            100 + i,
            true,
            Some(1000 + i),
            Some("onchain"),
            false,
            i as i32,
        )
        .await;
    }
    let got = received_payments(&pool, 7, 5).await.expect("read log");
    assert_eq!(got.len(), 5);
    assert_eq!(got[0].amount_sats, 1000);
}

// Sweep F10: money the watcher couldn't book, and static payments that matched no request.
#[tokio::test]
async fn shows_strays_as_needing_a_refund_and_unmatched_static_payments() {
    let pool = init_test_db().await;
    row(&pool, 7, 101, true, Some(3000), Some("onchain"), false, 30).await;
    row(&pool, 7, 102, false, Some(3000), Some("onchain"), false, 20).await;
    sqlx::query("UPDATE btcpay_onchain_payments SET resolution = 'stray' WHERE client_id = 102")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO unmatched_payments (lawyer_id, address, txid, vout, amount_sats, seen_at)
         VALUES (7, 'bcrt1qstatic', 'tx9', 0, 50000, now() - interval '10 minutes'),
                (8, 'bcrt1qother', 'tx8', 0, 1, now())",
    )
    .execute(&pool)
    .await
    .unwrap();

    let got = received_payments(&pool, 7, 5).await.expect("read log");
    let summary: Vec<(i64, &str)> = got.iter().map(|p| (p.amount_sats, p.status)).collect();
    assert_eq!(
        summary,
        vec![(50000, "unmatched"), (3000, "refund"), (3000, "paid")]
    );
    assert_eq!(got[0].txid.as_deref(), Some("tx9"));
}
