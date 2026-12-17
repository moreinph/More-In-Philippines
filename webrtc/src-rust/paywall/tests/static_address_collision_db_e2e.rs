//! Checks that an XBTPay invoice never uses the lawyer's static-route address (sweep F5). When
//! the two share a wallet, XBTPay can hand out the static address, and one payment then counts
//! for both routes. This runs each time a client starts an XBTPay payment.

use paywall::services::onchain_watcher::address_used_by_static_route;
use sqlx::{postgres::PgPoolOptions, Pool, Postgres};
use std::env;

// TEMP tables: session-scoped, shadow the real ones, so no real row is touched.
async fn init_test_db() -> Pool<Postgres> {
    dotenv::dotenv().ok();
    let url = env::var("DATABASE_URL").expect("DATABASE_URL must be set for end-to-end tests");
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .expect("failed to connect to database");
    for ddl in [
        "CREATE TEMP TABLE lawyer_payment_methods (user_id INT PRIMARY KEY, onchain_address TEXT)",
        "CREATE TEMP TABLE btcpay_onchain_payments (
            id SERIAL PRIMARY KEY, lawyer_id INT NOT NULL, address TEXT, watch_status TEXT)",
    ] {
        sqlx::query(ddl)
            .execute(&pool)
            .await
            .expect("create temp table");
    }
    pool
}

async fn exec(pool: &Pool<Postgres>, sql: &str) {
    sqlx::query(sql).execute(pool).await.expect(sql);
}

#[tokio::test]
async fn the_saved_static_address_collides() {
    let pool = init_test_db().await;
    exec(
        &pool,
        "INSERT INTO lawyer_payment_methods VALUES (7, 'bcrt1qstatic')",
    )
    .await;
    assert!(address_used_by_static_route(&pool, 7, "bcrt1qstatic")
        .await
        .unwrap());
    assert!(!address_used_by_static_route(&pool, 7, "bcrt1qother")
        .await
        .unwrap());
    // Another lawyer's static address is theirs, not this lawyer's.
    assert!(!address_used_by_static_route(&pool, 8, "bcrt1qstatic")
        .await
        .unwrap());
}

#[tokio::test]
async fn an_address_a_static_request_used_collides_even_after_the_lawyer_changed_it() {
    let pool = init_test_db().await;
    exec(
        &pool,
        "INSERT INTO lawyer_payment_methods VALUES (7, 'bcrt1qnew')",
    )
    .await;
    exec(&pool, "INSERT INTO btcpay_onchain_payments (lawyer_id, address, watch_status) VALUES (7, 'bcrt1qold', 'expired')").await;
    // An XBTPay row (no watch_status) on an address is not a static use of it.
    exec(&pool, "INSERT INTO btcpay_onchain_payments (lawyer_id, address, watch_status) VALUES (7, 'bcrt1qxbtpay', NULL)").await;
    assert!(address_used_by_static_route(&pool, 7, "bcrt1qold")
        .await
        .unwrap());
    assert!(!address_used_by_static_route(&pool, 7, "bcrt1qxbtpay")
        .await
        .unwrap());
}
