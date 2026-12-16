// src/database.rs
use sqlx::{postgres::PgPoolOptions, Pool, Postgres};

use crate::errors::AppError;

#[derive(Clone)]
pub struct Database {
    pub pool: Pool<Postgres>,
}

impl Database {
    pub async fn init(database_url: &str) -> Result<Self, AppError> {
        let pool = PgPoolOptions::new()
            .max_connections(5)
            .connect(database_url)
            .await?;

        tracing::info!("Connected to database");

        Self::create_tables(&pool).await?;

        Ok(Self { pool })
    }

    async fn create_tables(pool: &Pool<Postgres>) -> Result<(), AppError> {
        Self::create_invoices_table(pool).await?;
        Self::create_probono_codes_table(pool).await?;
        Self::create_probono_monthly_usage_table(pool).await?;
        Ok(())
    }

    async fn create_invoices_table(pool: &Pool<Postgres>) -> Result<(), AppError> {
        setup_query(
            pool,
            "creating invoices table",
            r#"
            CREATE TABLE IF NOT EXISTS invoices (
                id SERIAL PRIMARY KEY,
                lawyer_id INTEGER NOT NULL,
                lawyer_wallet TEXT NOT NULL,
                user_invoice TEXT NOT NULL,
                user_payment_hash TEXT NOT NULL,
                consultation_fee_sats INTEGER NOT NULL,
                platform_fee_sats INTEGER NOT NULL,
                amount_forwarded_to_lawyer_sats INTEGER NOT NULL,
                total_amount_sats INTEGER NOT NULL,
                paid BOOLEAN DEFAULT FALSE,
                forwarded_to_lawyer BOOLEAN DEFAULT FALSE,
                lawyer_invoice TEXT,
                lawyer_payment_hash TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                paid_at TIMESTAMPTZ,
                forwarded_at TIMESTAMPTZ,
                verification_attempts INTEGER DEFAULT 0,
                forward_error TEXT
            )
            "#,
        )
        .await?;

        // Idempotent migration for a pre-existing table (mirrors
        // db/migrations/archive/004_payment_utc_timestamps.sql) so a running dev environment picks up
        // the timestamptz conversion without a manual step.
        setup_query(
            pool,
            "migrating invoices timestamps to UTC",
            r#"
            DO $$
            BEGIN
                IF (SELECT data_type FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'invoices' AND column_name = 'created_at')
                   = 'timestamp without time zone' THEN
                    ALTER TABLE invoices
                        ALTER COLUMN created_at   TYPE timestamptz USING created_at   AT TIME ZONE 'UTC',
                        ALTER COLUMN paid_at      TYPE timestamptz USING paid_at      AT TIME ZONE 'UTC',
                        ALTER COLUMN forwarded_at TYPE timestamptz USING forwarded_at AT TIME ZONE 'UTC';
                END IF;
            END $$;
            "#,
        )
        .await?;

        tracing::info!("Verified: 'invoices' table is ready.");
        Ok(())
    }

    async fn create_probono_codes_table(pool: &Pool<Postgres>) -> Result<(), AppError> {
        // Monthly-only: valid_month and valid_year are required (NOT NULL),
        // expires_at removed since time-limited codes are no longer supported.
        setup_query(
            pool,
            "creating pro_bono_codes table",
            r#"
            CREATE TABLE IF NOT EXISTS pro_bono_codes (
                id SERIAL PRIMARY KEY,
                code TEXT UNIQUE,
                lawyer_id INTEGER NOT NULL,
                description TEXT,
                valid_month INTEGER NOT NULL CHECK (valid_month BETWEEN 1 AND 12),
                valid_year INTEGER NOT NULL CHECK (valid_year >= 2024),
                is_used BOOLEAN DEFAULT FALSE,
                used_by_user_id INTEGER,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                used_at TIMESTAMPTZ,
                code_hash TEXT UNIQUE,
                code_kind TEXT NOT NULL DEFAULT 'legacy',
                code_issued_at_unix BIGINT,
                code_nonce TEXT,
                CONSTRAINT fk_lawyer FOREIGN KEY (lawyer_id) REFERENCES users(id) ON DELETE CASCADE,
                CONSTRAINT fk_used_by_user FOREIGN KEY (used_by_user_id) REFERENCES users(id) ON DELETE SET NULL
            )
            "#,
        )
        .await?;

        // Idempotent migration for a pre-existing table (mirrors
        // db/migrations/archive/005_probono_utc_timestamps.sql) so a running dev environment picks up
        // the timestamptz conversion without a manual step.
        setup_query(
            pool,
            "migrating pro_bono_codes timestamps to UTC",
            r#"
            DO $$
            BEGIN
                IF (SELECT data_type FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'pro_bono_codes' AND column_name = 'created_at')
                   = 'timestamp without time zone' THEN
                    ALTER TABLE pro_bono_codes
                        ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC',
                        ALTER COLUMN used_at    TYPE timestamptz USING used_at    AT TIME ZONE 'UTC';
                END IF;
            END $$;
            "#,
        )
        .await?;

        // Mirrors db/migrations/115_probono_code_counts_toward_limit.sql: the count queries
        // read this column, so a table created here must have it too.
        setup_query(
            pool,
            "adding pro_bono_codes.counts_toward_limit",
            "ALTER TABLE pro_bono_codes
                ADD COLUMN IF NOT EXISTS counts_toward_limit BOOLEAN NOT NULL DEFAULT TRUE",
        )
        .await?;

        tracing::info!("Verified: 'pro_bono_codes' table is ready.");
        Ok(())
    }

    async fn create_probono_monthly_usage_table(pool: &Pool<Postgres>) -> Result<(), AppError> {
        setup_query(
            pool,
            "creating pro_bono_monthly_usage table",
            r#"
            CREATE TABLE IF NOT EXISTS pro_bono_monthly_usage (
                id SERIAL PRIMARY KEY,
                user_id INTEGER NOT NULL,
                lawyer_id INTEGER NOT NULL,
                booking_month INTEGER NOT NULL,
                booking_year INTEGER NOT NULL,
                code_id INTEGER NOT NULL,
                booking_id INTEGER,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                CONSTRAINT fk_lawyer_usage FOREIGN KEY (lawyer_id) REFERENCES users(id) ON DELETE CASCADE,
                CONSTRAINT fk_code FOREIGN KEY (code_id) REFERENCES pro_bono_codes(id) ON DELETE CASCADE
            )
            "#,
        )
        .await?;

        // Idempotent migration for a pre-existing table (mirrors
        // db/migrations/archive/005_probono_utc_timestamps.sql) so a running dev environment picks up
        // the timestamptz conversion without a manual step.
        setup_query(
            pool,
            "migrating pro_bono_monthly_usage timestamps to UTC",
            r#"
            DO $$
            BEGIN
                IF (SELECT data_type FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'pro_bono_monthly_usage' AND column_name = 'created_at')
                   = 'timestamp without time zone' THEN
                    ALTER TABLE pro_bono_monthly_usage
                        ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC';
                END IF;
            END $$;
            "#,
        )
        .await?;

        tracing::info!("Verified: Global monthly pro bono tracking ready.");
        Ok(())
    }
}

/// Runs a single schema-setup statement, naming the step in both the log
/// line and the returned error so a setup failure can be traced to the
/// exact statement that caused it instead of an opaque `sqlx::Error`.
async fn setup_query(pool: &Pool<Postgres>, step: &'static str, sql: &str) -> Result<(), AppError> {
    sqlx::query(sql).execute(pool).await.map_err(|source| {
        tracing::error!(err = %source, step, "Database setup step failed");
        AppError::Setup { step, source }
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn init_returns_err_instead_of_panicking_on_bad_url() {
        let result = Database::init("postgres://invalid:invalid@127.0.0.1:1/nonexistent").await;

        assert!(matches!(result, Err(AppError::Db(_))));
    }
}
