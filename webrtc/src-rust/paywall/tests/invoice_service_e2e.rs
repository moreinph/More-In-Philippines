use paywall::services::invoice::{check_expiration, increment_and_check_drop};
use sqlx::{postgres::PgPoolOptions, Pool, Postgres, Row};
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

    // A session-scoped copy of the real table (one connection, so every query sees it): the
    // test never writes real rows, has no foreign keys to satisfy, and can't fall behind the
    // schema the way a hand-written column list did when a migration dropped platform_wallet.
    sqlx::query(
        r#"
        CREATE TEMP TABLE IF NOT EXISTS invoices (LIKE public.invoices INCLUDING DEFAULTS)
        "#,
    )
    .execute(&pool)
    .await
    .expect("failed to ensure invoices table exists");

    pool
}

#[tokio::test]
async fn check_expiration_marks_old_invoice_as_expired() {
    let pool = init_test_db().await;

    // Insert a back-dated invoice, past the 30-minute window for a Lightning invoice
    let row = sqlx::query(
        r#"
        INSERT INTO invoices (
            lawyer_id, lawyer_wallet,
            user_invoice, user_payment_hash,
            consultation_fee_sats, platform_fee_sats,
            amount_forwarded_to_lawyer_sats, total_amount_sats,
            created_at
        )
        VALUES (
            1, 'lawyer_wallet',
            'dummy_invoice', 'dummy_hash',
            1000, 100, 900, 1100,
            CURRENT_TIMESTAMP - INTERVAL '31 minutes'
        )
        RETURNING id
        "#,
    )
    .fetch_one(&pool)
    .await
    .expect("failed to insert test invoice");

    let invoice_id: i32 = row.get("id");

    let (expired, remaining) = check_expiration(&pool, invoice_id)
        .await
        .expect("check_expiration failed");

    assert!(expired, "invoice older than 30 minutes should be expired");
    assert_eq!(remaining, 0, "remaining seconds should be clamped to 0");
}

#[tokio::test]
async fn increment_and_check_drop_deletes_after_three_attempts() {
    let pool = init_test_db().await;

    // Fresh invoice with default verification_attempts = 0
    let row = sqlx::query(
        r#"
        INSERT INTO invoices (
            lawyer_id, lawyer_wallet,
            user_invoice, user_payment_hash,
            consultation_fee_sats, platform_fee_sats,
            amount_forwarded_to_lawyer_sats, total_amount_sats
        )
        VALUES (
            1, 'lawyer_wallet',
            'dummy_invoice', 'dummy_hash',
            1000, 100, 900, 1100
        )
        RETURNING id, verification_attempts
        "#,
    )
    .fetch_one(&pool)
    .await
    .expect("failed to insert test invoice");

    let invoice_id: i32 = row.get("id");
    let attempts: i32 = row.get("verification_attempts");
    assert_eq!(attempts, 0);

    // 1st failed attempt – should NOT delete
    let dropped = increment_and_check_drop(&pool, invoice_id, attempts).await;
    assert!(
        !dropped,
        "invoice should not be dropped after first attempt"
    );

    // 2nd failed attempt – still should NOT delete
    let dropped = increment_and_check_drop(&pool, invoice_id, attempts + 1).await;
    assert!(
        !dropped,
        "invoice should not be dropped after second attempt"
    );

    // 3rd failed attempt – now should delete and return true
    let dropped = increment_and_check_drop(&pool, invoice_id, attempts + 2).await;
    assert!(dropped, "invoice should be dropped after third attempt");

    // Verify it is actually gone from DB
    let exists = sqlx::query("SELECT 1 FROM invoices WHERE id = $1")
        .bind(invoice_id)
        .fetch_optional(&pool)
        .await
        .expect("select failed");

    assert!(exists.is_none(), "invoice row should have been deleted");
}
