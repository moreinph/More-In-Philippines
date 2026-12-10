//! DB-backed tests for lawyer accounts a Host creates in bulk: the upload makes only codes, a
//! claim makes an approved lawyer under the Host's name, and a used, expired, revoked or
//! reissued code is refused. Failing here means a lawyer cannot claim, or a dead code still works.
//!
//! They need a Postgres with the schema loaded and the keys set:
//! `DATABASE_URL=... JWT_SECRET=... CLAIM_CODE_HMAC_KEY=<64 hex> ROLL_NUMBER_HMAC_KEY=<64 hex>
//! cargo test --bins lawyer_claim_db_tests -- --ignored`

use actix_web::body::MessageBody;
use actix_web::http::StatusCode;
use actix_web::{web, HttpResponse, ResponseError};
use nostr::{Keys, ToBech32};
use secp256k1::Message;
use sha2::{Digest, Sha256};
use sqlx::PgPool;

use crate::components::api::lawyer_batches::{
    add_accounts, create_batch, reissue_accounts, revoke_account,
};
use crate::components::api::lawyer_claim::claim_lawyer_account;
use crate::components::errors::ApiError;
use crate::components::services::approval_cache::ApprovalCache;
use crate::components::services::badge_issuance::badge_card_text;
use crate::components::services::{claim_code, roll_number};
use crate::components::structs::auth::{ChallengeStore, Claims};

const CHALLENGE: &str = "lawyer-claim-test-challenge";
// The Host in the CI fixture.
const HOST_ID: i32 = 1;

async fn pool() -> PgPool {
    claim_code::init().unwrap();
    roll_number::init().unwrap();
    assert!(
        claim_code::enabled() && roll_number::enabled(),
        "set CLAIM_CODE_HMAC_KEY and ROLL_NUMBER_HMAC_KEY"
    );
    PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
        .await
        .unwrap()
}

fn host() -> Claims {
    Claims {
        sub: "npub-test-host".into(),
        user_id: HOST_ID,
        role: "host".into(),
        token_type: "access".into(),
        jti: None,
        approval_status: "approved".into(),
        exp: usize::MAX,
    }
}

fn npub(keys: &Keys) -> String {
    keys.public_key().to_bech32().unwrap()
}

// Unique per run so a leftover profile from an earlier run can't make a roll "taken".
fn fresh_roll() -> String {
    format!("T{}", &Keys::generate().public_key().to_string()[..10]).to_uppercase()
}

fn login(keys: &Keys) -> serde_json::Value {
    let pubkey = keys.public_key().to_string();
    let tags: Vec<Vec<String>> = Vec::new();
    let serialized =
        serde_json::json!([0, pubkey, 1_700_000_000u64, 42069, tags, CHALLENGE]).to_string();
    let message = Message::from_digest_slice(&Sha256::digest(serialized.as_bytes())).unwrap();
    serde_json::json!({
        "npub": npub(keys),
        "signature": keys.sign_schnorr(&message).unwrap().to_string(),
        "event": {
            "kind": 42069, "created_at": 1_700_000_000u64, "tags": [],
            "content": CHALLENGE, "pubkey": pubkey,
        },
    })
}

async fn read(result: Result<HttpResponse, ApiError>) -> (StatusCode, serde_json::Value) {
    let resp = match result {
        Ok(r) => r,
        Err(e) => e.error_response(),
    };
    let status = resp.status();
    let bytes = resp.into_body().try_into_bytes().unwrap_or_default();
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}

/// A batch with one account per name; returns the batch id and `(account_id, code)` per name.
async fn make_batch(pool: &PgPool, names: &[&str]) -> (i64, Vec<(i64, String)>) {
    let (status, body) = read(
        create_batch(
            host(),
            web::Data::new(pool.clone()),
            web::Json(serde_json::from_value(serde_json::json!({ "label": "DB test" })).unwrap()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let batch_id = body["batch_id"].as_i64().unwrap();
    let rows: Vec<_> = names
        .iter()
        .map(|n| serde_json::json!({ "full_name": n }))
        .collect();
    let (status, body) = read(
        add_accounts(
            host(),
            web::Data::new(pool.clone()),
            web::Path::from(batch_id),
            web::Json(serde_json::from_value(serde_json::json!({ "rows": rows })).unwrap()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let created = body["created"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            (
                c["account_id"].as_i64().unwrap(),
                c["code"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    (batch_id, created)
}

async fn claim(
    pool: &PgPool,
    code: &str,
    keys: &Keys,
    roll: &str,
) -> (StatusCode, serde_json::Value) {
    let store = web::Data::new(ChallengeStore::new());
    store
        .challenges
        .lock()
        .unwrap()
        .insert(npub(keys), CHALLENGE.to_string());
    let body = serde_json::json!({ "code": code, "roll_number": roll, "login": login(keys) });
    read(
        claim_lawyer_account(
            web::Data::new(pool.clone()),
            store,
            web::Data::new(ApprovalCache::new()),
            web::Json(serde_json::from_value(body).unwrap()),
        )
        .await,
    )
    .await
}

async fn account_status(pool: &PgPool, account_id: i64) -> String {
    sqlx::query_scalar("SELECT status FROM provisioned_lawyer_accounts WHERE id = $1")
        .bind(account_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn cleanup(pool: &PgPool, batch_id: i64, keys: &[&Keys]) {
    for k in keys {
        let id: Option<i32> = sqlx::query_scalar("SELECT id FROM users WHERE npub = $1")
            .bind(npub(k))
            .fetch_optional(pool)
            .await
            .unwrap();
        if let Some(id) = id {
            sqlx::query("DELETE FROM rooms WHERE room_id = $1")
                .bind(id)
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("DELETE FROM users WHERE id = $1")
                .bind(id)
                .execute(pool)
                .await
                .unwrap();
        }
    }
    sqlx::query("DELETE FROM lawyer_account_batches WHERE id = $1")
        .bind(batch_id)
        .execute(pool)
        .await
        .unwrap();
}

#[actix_web::test]
#[ignore]
async fn upload_creates_no_users_rows() {
    let pool = pool().await;
    let users = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM users")
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    let before = users().await;
    let (batch, created) = make_batch(&pool, &["Ana Reyes", "Ben Cruz"]).await;
    assert_eq!(created.len(), 2);
    assert_eq!(
        users().await,
        before,
        "an account is made only when claimed"
    );
    let stored: Vec<String> =
        sqlx::query_scalar("SELECT code_hmac FROM provisioned_lawyer_accounts WHERE batch_id = $1")
            .bind(batch)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert!(
        stored.iter().all(|h| created.iter().all(|(_, c)| h != c)),
        "codes are stored only as HMACs"
    );
    cleanup(&pool, batch, &[]).await;
}

#[actix_web::test]
#[ignore]
async fn claim_creates_approved_lawyer_with_name_and_roll_hash() {
    let pool = pool().await;
    let (batch, created) = make_batch(&pool, &["Atty. Ana Reyes"]).await;
    let (account, code) = &created[0];
    let ana = Keys::generate();
    let roll = fresh_roll();

    let (status, body) = claim(&pool, code, &ana, &roll).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["role"], "lawyer");
    assert_eq!(
        body["roll_verified"], false,
        "a typed number is not IBP-checked"
    );
    assert!(body["token"].as_str().is_some_and(|t| !t.is_empty()));

    let (role, name, roll_hmac, approval): (String, Option<String>, Option<String>, String) =
        sqlx::query_as(
            "SELECT u.role, lp.verified_name, lp.roll_number_hmac, a.approval_status
             FROM users u JOIN lawyer_profiles lp ON lp.user_id = u.id
             JOIN account_approval a ON a.user_id = u.id WHERE u.npub = $1",
        )
        .bind(npub(&ana))
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(role, "lawyer");
    assert_eq!(name.as_deref(), Some("Atty. Ana Reyes"));
    assert_eq!(roll_hmac, None, "a typed number must not reserve the roll");
    assert_eq!(approval, "approved");
    assert_eq!(account_status(&pool, *account).await, "claimed");
    let kept: Option<String> = sqlx::query_scalar(
        "SELECT unverified_roll_hmac FROM provisioned_lawyer_accounts WHERE id = $1",
    )
    .bind(account)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(kept, roll_number::hmac_hex(&roll));
    cleanup(&pool, batch, &[&ana]).await;
}

#[actix_web::test]
#[ignore]
async fn typed_roll_does_not_block_another_claim() {
    let pool = pool().await;
    let (batch, created) = make_batch(&pool, &["Ana Reyes", "Ben Cruz"]).await;
    let (ana, ben) = (Keys::generate(), Keys::generate());
    let roll = fresh_roll();
    assert_eq!(
        claim(&pool, &created[0].1, &ana, &roll).await.0,
        StatusCode::OK
    );
    let (status, body) = claim(&pool, &created[1].1, &ben, &roll).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "someone else's typed number must not lock the real lawyer out: {body}"
    );
    cleanup(&pool, batch, &[&ana, &ben]).await;
}

#[actix_web::test]
#[ignore]
async fn claim_with_taken_roll_refused_code_still_valid_and_flagged() {
    let pool = pool().await;
    let (batch, created) = make_batch(&pool, &["Ana Reyes", "Ben Cruz"]).await;
    let (ana, ben) = (Keys::generate(), Keys::generate());
    let roll = fresh_roll();
    assert_eq!(
        claim(&pool, &created[0].1, &ana, &roll).await.0,
        StatusCode::OK
    );
    // Only an IBP-verified roll is held on the profile; stand in for Ana proving hers.
    sqlx::query(
        "UPDATE lawyer_profiles SET roll_number_hmac = $1
         WHERE user_id = (SELECT id FROM users WHERE npub = $2)",
    )
    .bind(roll_number::hmac_hex(&roll))
    .bind(npub(&ana))
    .execute(&pool)
    .await
    .unwrap();

    let (status, body) = claim(&pool, &created[1].1, &ben, &roll).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "ROLL_NUMBER_TAKEN");
    let ben_account = created[1].0;
    assert_eq!(account_status(&pool, ben_account).await, "awaiting");
    let flagged: bool = sqlx::query_scalar(
        "SELECT roll_conflict_at IS NOT NULL FROM provisioned_lawyer_accounts WHERE id = $1",
    )
    .bind(ben_account)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(flagged, "the Host sees the conflict");

    let (status, body) = claim(&pool, &created[1].1, &ben, &fresh_roll()).await;
    assert_eq!(status, StatusCode::OK, "the code still works: {body}");
    cleanup(&pool, batch, &[&ana, &ben]).await;
}

#[actix_web::test]
#[ignore]
async fn claim_twice_second_fails() {
    let pool = pool().await;
    let (batch, created) = make_batch(&pool, &["Ana Reyes"]).await;
    let (ana, ben) = (Keys::generate(), Keys::generate());
    assert_eq!(
        claim(&pool, &created[0].1, &ana, &fresh_roll()).await.0,
        StatusCode::OK
    );

    let (status, body) = claim(&pool, &created[0].1, &ben, &fresh_roll()).await;
    assert_ne!(status, StatusCode::OK);
    assert_eq!(body["code"], "CODE_ALREADY_USED");
    cleanup(&pool, batch, &[&ana, &ben]).await;
}

#[actix_web::test]
#[ignore]
async fn expired_code_refused() {
    let pool = pool().await;
    let (batch, created) = make_batch(&pool, &["Ana Reyes"]).await;
    sqlx::query(
        "UPDATE provisioned_lawyer_accounts SET code_expires_at = now() - interval '1 minute'
         WHERE id = $1",
    )
    .bind(created[0].0)
    .execute(&pool)
    .await
    .unwrap();
    let ana = Keys::generate();

    let (status, body) = claim(&pool, &created[0].1, &ana, &fresh_roll()).await;
    assert_ne!(status, StatusCode::OK);
    assert_eq!(body["code"], "CODE_EXPIRED");
    cleanup(&pool, batch, &[&ana]).await;
}

#[actix_web::test]
#[ignore]
async fn revoked_code_refused() {
    let pool = pool().await;
    let (batch, created) = make_batch(&pool, &["Ana Reyes"]).await;
    let (status, body) = read(
        revoke_account(
            host(),
            web::Data::new(pool.clone()),
            web::Path::from(created[0].0),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let ana = Keys::generate();

    let (status, body) = claim(&pool, &created[0].1, &ana, &fresh_roll()).await;
    assert_ne!(status, StatusCode::OK);
    assert_eq!(body["code"], "CODE_REVOKED");
    cleanup(&pool, batch, &[&ana]).await;
}

#[actix_web::test]
#[ignore]
async fn reissue_kills_old_code() {
    let pool = pool().await;
    let (batch, created) = make_batch(&pool, &["Ana Reyes"]).await;
    let (account, old_code) = &created[0];
    let (status, body) = read(
        reissue_accounts(
            host(),
            web::Data::new(pool.clone()),
            web::Json(
                serde_json::from_value(serde_json::json!({ "account_ids": [account] })).unwrap(),
            ),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let new_code = body["reissued"][0]["code"].as_str().unwrap().to_string();
    assert_ne!(&new_code, old_code);
    let ana = Keys::generate();

    let (status, body) = claim(&pool, old_code, &ana, &fresh_roll()).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "CODE_INVALID");
    let (status, body) = claim(&pool, &new_code, &ana, &fresh_roll()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    cleanup(&pool, batch, &[&ana]).await;
}

#[actix_web::test]
#[ignore]
async fn claim_with_registered_npub_refused() {
    let pool = pool().await;
    let (batch, created) = make_batch(&pool, &["Ana Reyes", "Ben Cruz"]).await;
    let ana = Keys::generate();
    assert_eq!(
        claim(&pool, &created[0].1, &ana, &fresh_roll()).await.0,
        StatusCode::OK
    );

    let (status, body) = claim(&pool, &created[1].1, &ana, &fresh_roll()).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "NPUB_IN_USE");
    assert_eq!(account_status(&pool, created[1].0).await, "awaiting");
    cleanup(&pool, batch, &[&ana]).await;
}

#[actix_web::test]
#[ignore]
async fn badge_uses_verified_name() {
    let pool = pool().await;
    let (batch, created) = make_batch(&pool, &["Atty. Ana Reyes"]).await;
    let ana = Keys::generate();
    assert_eq!(
        claim(&pool, &created[0].1, &ana, &fresh_roll()).await.0,
        StatusCode::OK
    );

    let badges: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM account_badges WHERE npub = $1 AND badge_type = 'lawyer'",
    )
    .bind(npub(&ana))
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(badges, 1, "the claim issues a lawyer badge");
    let (name, _) = badge_card_text(&pool, &npub(&ana), "fallback").await;
    assert_eq!(name, "Atty. Ana Reyes");
    cleanup(&pool, batch, &[&ana]).await;
}
