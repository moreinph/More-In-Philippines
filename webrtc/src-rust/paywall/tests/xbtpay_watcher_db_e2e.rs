//! Checks what the XBTPay watcher writes (sweep F10): a payment whose tab closed books the
//! client's held slot once; a payment that can't book becomes a stray with a refund for the
//! client; the tab and the watcher never book the same payment twice. When it fails, a client
//! pays and is never booked, or a lawyer gets money with no booking and no refund.

use paywall::services::xbtpay_watcher::{book, hold_of, record_stray, Hold, OpenPayment};
use sqlx::{postgres::PgPoolOptions, Pool, Postgres, Row};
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
        "CREATE TEMP TABLE users (id INT PRIMARY KEY, npub TEXT)",
        "CREATE TEMP TABLE lawyer_time_slots (
            id BIGSERIAL PRIMARY KEY, lawyer_id BIGINT NOT NULL, client_id BIGINT,
            start_time TIMESTAMPTZ NOT NULL, end_time TIMESTAMPTZ NOT NULL, status TEXT NOT NULL,
            attorney_confirmed BOOLEAN DEFAULT FALSE, reserved_until TIMESTAMPTZ,
            updated_at TIMESTAMPTZ)",
        "CREATE TEMP TABLE slot_payments (slot_id BIGINT PRIMARY KEY, payment_tier TEXT,
            onchain_payment_id INT UNIQUE)",
        "CREATE TEMP TABLE refund_requests (
            id BIGSERIAL PRIMARY KEY, slot_id BIGINT NOT NULL, client_id BIGINT, lawyer_id BIGINT,
            original_rail TEXT NOT NULL, amount_sats BIGINT NOT NULL,
            source_onchain_payment_id INT, cancelled_by TEXT NOT NULL, status TEXT NOT NULL)",
        "CREATE UNIQUE INDEX ON refund_requests (slot_id) WHERE status <> 'cancelled'",
        "CREATE TEMP TABLE notifications (
            id BIGSERIAL PRIMARY KEY, recipient_user_id INT, notif_type TEXT, title TEXT,
            body TEXT, reference_id BIGINT, UNIQUE (recipient_user_id, notif_type, reference_id))",
        "INSERT INTO users VALUES (7, 'npub1lawyer'), (42, 'npub1client')",
    ] {
        sqlx::query(ddl).execute(&pool).await.expect(ddl);
    }
    pool
}

async fn hold(pool: &Pool<Postgres>, client: i64, status: &str, starts_in_hours: i32) -> i64 {
    sqlx::query(
        "INSERT INTO lawyer_time_slots (lawyer_id, client_id, start_time, end_time, status)
         VALUES (7, $1, now() + make_interval(hours => $3), now() + make_interval(hours => $3 + 1), $2)
         RETURNING id",
    )
    .bind(client)
    .bind(status)
    .bind(starts_in_hours)
    .fetch_one(pool)
    .await
    .expect("insert slot")
    .get("id")
}

fn payment(id: i32, slot_id: Option<i64>) -> OpenPayment {
    OpenPayment {
        id,
        lawyer_id: 7,
        client_id: Some(42),
        slot_id,
        invoice_id: format!("inv{id}"),
        created_at: chrono::Utc::now(),
    }
}

async fn count(pool: &Pool<Postgres>, sql: &str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(pool).await.expect(sql)
}

#[tokio::test]
async fn sees_only_the_clients_own_future_pending_hold() {
    let pool = init_test_db().await;
    let own = hold(&pool, 42, "pending", 24).await;
    let other = hold(&pool, 99, "pending", 25).await;
    let swept = hold(&pool, 42, "cancelled", 26).await;
    let started = hold(&pool, 42, "pending", -1).await;
    assert_eq!(
        hold_of(&pool, &payment(1, Some(own))).await.unwrap(),
        Hold::Held
    );
    for gone in [other, swept, started] {
        assert_eq!(
            hold_of(&pool, &payment(1, Some(gone))).await.unwrap(),
            Hold::Gone
        );
    }
    assert_eq!(hold_of(&pool, &payment(1, None)).await.unwrap(), Hold::Gone);
}

#[tokio::test]
async fn books_the_held_slot_once_and_tells_both() {
    let pool = init_test_db().await;
    let slot = hold(&pool, 42, "pending", 24).await;
    let p = payment(11, Some(slot));

    assert_eq!(book(&pool, &p).await.unwrap(), Some(slot));
    let (status, confirmed): (String, bool) =
        sqlx::query_as("SELECT status, attorney_confirmed FROM lawyer_time_slots WHERE id = $1")
            .bind(slot)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((status.as_str(), confirmed), ("booked", true));
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM slot_payments WHERE onchain_payment_id = 11"
        )
        .await,
        1
    );
    assert_eq!(count(&pool, "SELECT count(*) FROM notifications WHERE recipient_user_id = 42 AND notif_type = 'payment_verified'").await, 1);
    assert_eq!(count(&pool, "SELECT count(*) FROM notifications WHERE recipient_user_id = 7 AND notif_type = 'booking_created'").await, 1);

    // A second pass (or the tab, first) finds it booked: nothing more happens.
    assert_eq!(book(&pool, &p).await.unwrap(), None);
    assert_eq!(count(&pool, "SELECT count(*) FROM slot_payments").await, 1);
}

#[tokio::test]
async fn a_stray_opens_one_refund_for_the_client_and_tells_both() {
    let pool = init_test_db().await;
    let slot = hold(&pool, 42, "cancelled", 24).await;
    let p = payment(12, Some(slot));

    assert!(record_stray(&pool, &p, 3000, "onchain")
        .await
        .unwrap()
        .is_some());
    let row = sqlx::query(
        "SELECT client_id, original_rail, amount_sats, cancelled_by, status, source_onchain_payment_id
         FROM refund_requests WHERE slot_id = $1",
    )
    .bind(slot)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(row.get::<Option<i64>, _>("client_id"), Some(42));
    assert_eq!(row.get::<String, _>("original_rail"), "onchain");
    assert_eq!(row.get::<i64, _>("amount_sats"), 3000);
    assert_eq!(row.get::<String, _>("cancelled_by"), "system");
    assert_eq!(row.get::<String, _>("status"), "needs_client_destination");
    assert_eq!(
        row.get::<Option<i32>, _>("source_onchain_payment_id"),
        Some(12)
    );
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM notifications WHERE notif_type = 'payment_stray'"
        )
        .await,
        2
    );

    // Recording it again opens no second refund and no second notification.
    record_stray(&pool, &p, 3000, "onchain").await.unwrap();
    assert_eq!(
        count(&pool, "SELECT count(*) FROM refund_requests").await,
        1
    );
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM notifications WHERE notif_type = 'payment_stray'"
        )
        .await,
        2
    );
}

#[tokio::test]
async fn a_stray_with_no_slot_still_tells_the_lawyer() {
    let pool = init_test_db().await;
    assert_eq!(
        record_stray(&pool, &payment(13, None), 2000, "onchain")
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        count(&pool, "SELECT count(*) FROM refund_requests").await,
        0
    );
    assert_eq!(count(&pool, "SELECT count(*) FROM notifications WHERE recipient_user_id = 7 AND notif_type = 'payment_stray'").await, 1);
}
