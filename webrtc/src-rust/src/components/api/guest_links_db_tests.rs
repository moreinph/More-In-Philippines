//! DB-backed tests for a lawyer's shared guest link: each person gets their own guest account,
//! the same key rejoins after a reload, and leaving, revoking or ending the meeting signs guests
//! out. Failing here means a guest cannot get back in, or stays in after they should be out.
//!
//! They need a Postgres with the schema loaded and `JWT_SECRET` set:
//! `DATABASE_URL=... JWT_SECRET=... cargo test --bins guest_links_db_tests -- --ignored`

use actix_web::{http::StatusCode, test, web, App};
use nostr::{Keys, ToBech32};
use nostr::secp256k1::Message;
use sha2::{Digest, Sha256};
use sqlx::PgPool;

use crate::components::api::guest_links::{
    close_room_guest_links, leave_guest_session, list_guest_links, redeem_guest_link,
    revoke_guest_link, GUEST_ROLE,
};
use crate::components::services::guest_link::{hash_token, new_token};
use crate::components::structs::auth::{ChallengeStore, Claims};

const CHALLENGE: &str = "guest-link-test-challenge";
// An approved lawyer with a room in the CI fixture.
const ROOM: i32 = 2413;

async fn pool() -> PgPool {
    PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
        .await
        .unwrap()
}

fn login(keys: &Keys) -> serde_json::Value {
    let npub = keys.public_key().to_bech32().unwrap();
    let pubkey = keys.public_key().to_string();
    let tags: Vec<Vec<String>> = Vec::new();
    let serialized =
        serde_json::json!([0, pubkey, 1_700_000_000u64, 42069, tags, CHALLENGE]).to_string();
    let message = Message::from_digest_slice(&Sha256::digest(serialized.as_bytes())).unwrap();
    serde_json::json!({
        "npub": npub,
        "signature": keys.sign_schnorr(&message).to_string(),
        "event": {
            "kind": 42069, "created_at": 1_700_000_000u64, "tags": [],
            "content": CHALLENGE, "pubkey": pubkey,
        },
    })
}

async fn make_link(pool: &PgPool, expires_in: &str) -> (i64, String) {
    let token = new_token();
    let id: i64 = sqlx::query_scalar(&format!(
        "INSERT INTO room_guest_links (room_id, token_hash, created_by, created_at, expires_at)
         VALUES ($1, $2, $1, now() - interval '2 hours', now() + interval '{expires_in}')
         RETURNING id"
    ))
    .bind(ROOM)
    .bind(hash_token(&token))
    .fetch_one(pool)
    .await
    .unwrap();
    (id, token)
}

async fn redeem(pool: &PgPool, token: &str, keys: &Keys) -> (StatusCode, serde_json::Value) {
    let store = web::Data::new(ChallengeStore::new());
    let npub = keys.public_key().to_bech32().unwrap();
    store
        .challenges
        .lock()
        .unwrap()
        .insert(npub, CHALLENGE.to_string());
    let app = test::init_service(
        App::new()
            .app_data(web::Data::new(pool.clone()))
            .app_data(store)
            .route("/guest/redeem", web::post().to(redeem_guest_link)),
    )
    .await;
    let resp = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/guest/redeem")
            .set_json(serde_json::json!({
                "token": token, "display_name": "  Ana  ", "login": login(keys),
            }))
            .to_request(),
    )
    .await;
    let status = resp.status();
    (status, test::read_body_json(resp).await)
}

async fn cleanup(pool: &PgPool, link_id: i64) {
    let guests: Vec<Option<i32>> =
        sqlx::query_scalar("SELECT guest_user_id FROM room_guest_sessions WHERE link_id = $1")
            .bind(link_id)
            .fetch_all(pool)
            .await
            .unwrap();
    sqlx::query("DELETE FROM room_guest_links WHERE id = $1")
        .bind(link_id)
        .execute(pool)
        .await
        .unwrap();
    for id in guests.into_iter().flatten() {
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
    }
}

fn claims(user_id: i32, npub: &str, role: &str) -> Claims {
    Claims {
        sub: npub.to_string(),
        user_id,
        role: role.into(),
        token_type: "access".into(),
        jti: None,
        approval_status: "approved".into(),
        exp: usize::MAX,
    }
}

async fn guest_id(pool: &PgPool, keys: &Keys) -> i32 {
    sqlx::query_scalar("SELECT id FROM users WHERE npub = $1")
        .bind(keys.public_key().to_bech32().unwrap())
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn open_sessions(pool: &PgPool, link_id: i64) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM room_guest_sessions WHERE link_id = $1 AND closed_at IS NULL",
    )
    .bind(link_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn deactivated(pool: &PgPool, user_id: i32) -> bool {
    sqlx::query_scalar::<_, Option<chrono::DateTime<chrono::Utc>>>(
        "SELECT deactivated_at FROM users WHERE id = $1",
    )
    .bind(user_id)
    .fetch_one(pool)
    .await
    .unwrap()
    .is_some()
}

#[actix_web::test]
#[ignore]
async fn two_guests_open_one_link_and_get_different_accounts() {
    let pool = pool().await;
    let (id, token) = make_link(&pool, "1 hour").await;
    let (ana, ben) = (Keys::generate(), Keys::generate());

    let (status, body) = redeem(&pool, &token, &ana).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["room_id"], ROOM);
    assert_eq!(body["display_name"], "Ana");
    let (status, body) = redeem(&pool, &token, &ben).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "a second person may use the same link: {body}"
    );

    assert_ne!(guest_id(&pool, &ana).await, guest_id(&pool, &ben).await);
    let role: String = sqlx::query_scalar("SELECT role FROM users WHERE npub = $1")
        .bind(ana.public_key().to_bech32().unwrap())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(role, "guest");
    assert_eq!(open_sessions(&pool, id).await, 2);
    cleanup(&pool, id).await;
}

#[actix_web::test]
#[ignore]
async fn the_same_key_redeems_again_within_the_window_and_keeps_its_account() {
    let pool = pool().await;
    let (id, token) = make_link(&pool, "1 hour").await;
    let ana = Keys::generate();
    assert_eq!(redeem(&pool, &token, &ana).await.0, StatusCode::OK);
    let first = guest_id(&pool, &ana).await;

    let (status, _) = redeem(&pool, &token, &ana).await;
    assert_eq!(status, StatusCode::OK, "a reload re-opens the link");
    assert_eq!(guest_id(&pool, &ana).await, first);
    assert_eq!(open_sessions(&pool, id).await, 1);
    cleanup(&pool, id).await;
}

#[actix_web::test]
#[ignore]
async fn an_unused_expired_link_and_a_closed_one_are_refused() {
    let pool = pool().await;
    let (expired, token) = make_link(&pool, "-1 minute").await;
    let (status, body) = redeem(&pool, &token, &Keys::generate()).await;
    assert_eq!(status, StatusCode::GONE);
    assert_eq!(body["code"], "GUEST_LINK_EXPIRED");
    cleanup(&pool, expired).await;

    let (closed, token) = make_link(&pool, "1 hour").await;
    sqlx::query(
        "UPDATE room_guest_links SET closed_at = now(), closed_reason = 'revoked' WHERE id = $1",
    )
    .bind(closed)
    .execute(&pool)
    .await
    .unwrap();
    let (status, body) = redeem(&pool, &token, &Keys::generate()).await;
    assert_eq!(status, StatusCode::GONE);
    assert_eq!(body["code"], "GUEST_LINK_CLOSED");
    cleanup(&pool, closed).await;
}

#[actix_web::test]
#[ignore]
async fn a_lapsed_session_is_refused_but_a_fresh_key_on_the_open_link_is_let_in() {
    let pool = pool().await;
    let (id, token) = make_link(&pool, "1 hour").await;
    let ana = Keys::generate();
    assert_eq!(redeem(&pool, &token, &ana).await.0, StatusCode::OK);
    sqlx::query(
        "UPDATE room_guest_sessions SET last_seen_at = now() - interval '16 minutes'
         WHERE link_id = $1",
    )
    .bind(id)
    .execute(&pool)
    .await
    .unwrap();

    let (status, body) = redeem(&pool, &token, &ana).await;
    assert_eq!(status, StatusCode::GONE);
    assert_eq!(body["code"], "GUEST_LINK_CLOSED");
    assert_eq!(
        redeem(&pool, &token, &Keys::generate()).await.0,
        StatusCode::OK
    );
    cleanup(&pool, id).await;
}

#[actix_web::test]
#[ignore]
async fn leaving_closes_only_that_guests_session() {
    let pool = pool().await;
    let (id, token) = make_link(&pool, "1 hour").await;
    let (ana, ben) = (Keys::generate(), Keys::generate());
    redeem(&pool, &token, &ana).await;
    redeem(&pool, &token, &ben).await;
    let ana_claims = claims(
        guest_id(&pool, &ana).await,
        &ana.public_key().to_bech32().unwrap(),
        GUEST_ROLE,
    );

    let resp = leave_guest_session(ana_claims.clone(), web::Data::new(pool.clone()))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    assert_eq!(open_sessions(&pool, id).await, 1, "Ben is still in");
    assert!(deactivated(&pool, ana_claims.user_id).await);
    assert!(!deactivated(&pool, guest_id(&pool, &ben).await).await);

    let again = leave_guest_session(ana_claims, web::Data::new(pool.clone()))
        .await
        .unwrap();
    assert_eq!(
        again.status(),
        StatusCode::NO_CONTENT,
        "leaving twice is harmless"
    );
    cleanup(&pool, id).await;
}

#[actix_web::test]
#[ignore]
async fn revoking_the_link_closes_every_session() {
    let pool = pool().await;
    let (id, token) = make_link(&pool, "1 hour").await;
    let (ana, ben) = (Keys::generate(), Keys::generate());
    redeem(&pool, &token, &ana).await;
    redeem(&pool, &token, &ben).await;
    let lawyer = claims(ROOM, "npub-test-lawyer", "lawyer");

    let resp = revoke_guest_link(lawyer, web::Data::new(pool.clone()), web::Path::from(id))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    assert_eq!(open_sessions(&pool, id).await, 0);
    assert!(deactivated(&pool, guest_id(&pool, &ana).await).await);
    assert!(deactivated(&pool, guest_id(&pool, &ben).await).await);
    let (status, _) = redeem(&pool, &token, &ana).await;
    assert_eq!(status, StatusCode::GONE);
    cleanup(&pool, id).await;
}

#[actix_web::test]
#[ignore]
async fn ending_the_meeting_closes_the_link_and_every_session() {
    let pool = pool().await;
    let (id, token) = make_link(&pool, "1 hour").await;
    let (ana, ben) = (Keys::generate(), Keys::generate());
    redeem(&pool, &token, &ana).await;
    redeem(&pool, &token, &ben).await;

    close_room_guest_links(&pool, ROOM).await.unwrap();
    assert_eq!(open_sessions(&pool, id).await, 0);
    let reason: Option<String> =
        sqlx::query_scalar("SELECT closed_reason FROM room_guest_links WHERE id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(reason.as_deref(), Some("session_ended"));
    assert!(deactivated(&pool, guest_id(&pool, &ben).await).await);
    let (status, _) = redeem(&pool, &token, &Keys::generate()).await;
    assert_eq!(status, StatusCode::GONE);
    cleanup(&pool, id).await;
}

#[actix_web::test]
#[ignore]
async fn an_expired_link_with_a_guest_still_inside_stays_listed_so_it_can_be_cancelled() {
    let pool = pool().await;
    let (id, token) = make_link(&pool, "1 hour").await;
    redeem(&pool, &token, &Keys::generate()).await;
    sqlx::query(
        "UPDATE room_guest_links SET expires_at = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(id)
    .execute(&pool)
    .await
    .unwrap();

    let resp = list_guest_links(
        claims(ROOM, "npub-test-lawyer", "lawyer"),
        web::Data::new(pool.clone()),
    )
    .await
    .unwrap();
    let body: serde_json::Value =
        serde_json::from_slice(&actix_web::body::to_bytes(resp.into_body()).await.unwrap())
            .unwrap();
    let listed = body["links"].as_array().unwrap();
    let row = listed.iter().find(|l| l["id"] == id).expect("still listed");
    assert_eq!(row["guests_inside"], 1);
    cleanup(&pool, id).await;
}
