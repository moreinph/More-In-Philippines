//! Checks that a client's slot stays held for as long as the payment they started can be paid,
//! and no longer. When it fails, a client loses the slot while paying, or a slot nobody is
//! paying for stays taken for a day. This runs when a client starts a Bitcoin payment.

use paywall::services::onchain_watcher::{hold_until, offer_hold_until};
use sqlx::{postgres::PgPoolOptions, Pool, Postgres, Row};
use std::env;

// TEMP table: session-scoped, shadows the real one, so no real slot is touched.
async fn init_test_db() -> Pool<Postgres> {
    dotenv::dotenv().ok();
    let url = env::var("DATABASE_URL").expect("DATABASE_URL must be set for end-to-end tests");
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .expect("failed to connect to database");
    sqlx::query(
        "CREATE TEMP TABLE IF NOT EXISTS lawyer_time_slots (
            id BIGSERIAL PRIMARY KEY,
            client_id BIGINT,
            status TEXT NOT NULL,
            reserved_until TIMESTAMPTZ,
            updated_at TIMESTAMPTZ
        )",
    )
    .execute(&pool)
    .await
    .expect("failed to create temp lawyer_time_slots");
    pool
}

async fn slot(pool: &Pool<Postgres>, client_id: i64, status: &str, minutes: i64) -> i64 {
    sqlx::query(
        "INSERT INTO lawyer_time_slots (client_id, status, reserved_until)
         VALUES ($1, $2, now() + make_interval(mins => $3::int)) RETURNING id",
    )
    .bind(client_id)
    .bind(status)
    .bind(minutes as i32)
    .fetch_one(pool)
    .await
    .expect("insert slot")
    .get("id")
}

async fn reserved_until(pool: &Pool<Postgres>, id: i64) -> chrono::DateTime<chrono::Utc> {
    sqlx::query_scalar("SELECT reserved_until FROM lawyer_time_slots WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .expect("read slot")
}

#[tokio::test]
async fn a_started_payment_holds_the_slot_until_it_expires() {
    let pool = init_test_db().await;
    let id = slot(&pool, 501, "pending", 30).await;
    let expires = chrono::Utc::now() + chrono::Duration::hours(24);

    hold_until(&pool, Some(id), 501, expires).await;

    let held = reserved_until(&pool, id).await;
    assert!(
        (held - expires).num_seconds().abs() <= 1,
        "held {held}, payment expires {expires}"
    );
}

#[tokio::test]
async fn a_payment_never_shortens_a_longer_hold() {
    let pool = init_test_db().await;
    let id = slot(&pool, 502, "pending", 120).await;
    let before = reserved_until(&pool, id).await;

    hold_until(
        &pool,
        Some(id),
        502,
        chrono::Utc::now() + chrono::Duration::minutes(10),
    )
    .await;

    assert_eq!(reserved_until(&pool, id).await, before);
}

#[tokio::test]
async fn another_clients_slot_is_not_touched() {
    let pool = init_test_db().await;
    let id = slot(&pool, 503, "pending", 30).await;
    let before = reserved_until(&pool, id).await;

    hold_until(
        &pool,
        Some(id),
        999,
        chrono::Utc::now() + chrono::Duration::hours(24),
    )
    .await;

    assert_eq!(reserved_until(&pool, id).await, before);
}

#[tokio::test]
async fn a_released_hold_is_not_brought_back() {
    let pool = init_test_db().await;
    let id = slot(&pool, 504, "cancelled", 30).await;
    let before = reserved_until(&pool, id).await;

    hold_until(
        &pool,
        Some(id),
        504,
        chrono::Utc::now() + chrono::Duration::hours(24),
    )
    .await;

    assert_eq!(reserved_until(&pool, id).await, before);
}

// A receipt pasted after the invoice expired still books, so the slot waits a little longer.
#[test]
fn an_offer_hold_outlasts_its_invoice() {
    let expires = chrono::Utc::now();
    assert_eq!(
        offer_hold_until(expires),
        expires + chrono::Duration::minutes(30)
    );
}
