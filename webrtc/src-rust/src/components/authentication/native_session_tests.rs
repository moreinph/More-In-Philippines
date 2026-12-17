//! Tests for how a phone keeps its session: it asks for the refresh token in the login body
//! (`"client":"native"`) and sends it back in the refresh body, because it cannot hold the
//! browser's http-only cookie. A phone that fails here signs in from scratch on every call, or
//! is signed out once the five-minute access token expires.
//!
//! They need a Postgres with the schema loaded and `JWT_SECRET` set:
//! `DATABASE_URL=... JWT_SECRET=... cargo test --bins native_session_tests -- --ignored`

use actix_web::{http::StatusCode, test, web, App};
use nostr::{Keys, ToBech32};
use nostr::secp256k1::Message;
use sha2::{Digest, Sha256};
use sqlx::{Connection, PgPool};

use crate::components::api::user_invites::redeem_invite;
use crate::components::authentication::client_auth::verify_login;
use crate::components::authentication::global_auth::{
    get_or_create_user, refresh_token as refresh_handler, register_user,
};
use crate::components::authentication::lawyer_auth::verify_lawyer_login;
use crate::components::authentication::paralegal_auth::verify_paralegal_login;
use crate::components::authentication::super_admin_auth::verify_super_admin_login;
use crate::components::authentication::unified_auth::verify_unified_login;
use crate::components::structs::auth::ChallengeStore;

const CHALLENGE: &str = "native-session-test-challenge";

async fn local_pool() -> PgPool {
    let url = std::env::var("DATABASE_URL").expect("DATABASE_URL for the ignored DB tests");
    PgPool::connect(&url).await.unwrap()
}

fn signed_login_body(keys: &Keys, npub: &str, client: Option<&str>) -> serde_json::Value {
    let pubkey = keys.public_key().to_string();
    let created_at = 1_700_000_000u64;
    let tags: Vec<Vec<String>> = Vec::new();
    let serialized = serde_json::json!([0, pubkey, created_at, 22242, tags, CHALLENGE]).to_string();
    let message = Message::from_digest_slice(&Sha256::digest(serialized.as_bytes())).unwrap();
    let signature = keys.sign_schnorr(&message).to_string();

    let mut body = serde_json::json!({
        "npub": npub,
        "signature": signature,
        "event": {
            "kind": 22242,
            "created_at": created_at,
            "tags": [],
            "content": CHALLENGE,
            "pubkey": pubkey,
        },
    });
    if let Some(client) = client {
        body["client"] = serde_json::json!(client);
    }
    body
}

/// One throwaway account; dropping it deletes it so the local DB is left as found.
struct Fixture {
    pool: PgPool,
    keys: Keys,
    npub: String,
    invite_hash: Option<String>,
}

impl Fixture {
    async fn new() -> Self {
        let fx = Self::without_user().await;
        get_or_create_user(&fx.pool, &fx.npub).await.unwrap();
        fx
    }

    /// Keys only: the account does not exist yet, as for someone redeeming an invite.
    async fn without_user() -> Self {
        let keys = Keys::generate();
        let npub = keys.public_key().to_bech32().unwrap();
        Self {
            pool: local_pool().await,
            keys,
            npub,
            invite_hash: None,
        }
    }

    async fn set_role(&self, role: &str) {
        sqlx::query("UPDATE users SET role = $1 WHERE npub = $2")
            .bind(role)
            .bind(&self.npub)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    async fn add_invite(&mut self, raw_token: &str) {
        let hash = hex::encode(Sha256::digest(raw_token.as_bytes()));
        sqlx::query(
            "INSERT INTO user_invites (token_hash, invited_role, full_name, expires_at) \
             VALUES ($1, 'paralegal', 'Test Paralegal', now() + interval '1 day')",
        )
        .bind(&hash)
        .execute(&self.pool)
        .await
        .unwrap();
        self.invite_hash = Some(hash);
    }
}

impl Drop for Fixture {
    // Runs on a panic too, so a failed assertion no longer leaves the account in the DB. Own
    // runtime and connection: the pool belongs to the test's runtime, which is shutting down.
    fn drop(&mut self) {
        let npub = self.npub.clone();
        let invite_hash = self.invite_hash.take();
        let _ = std::thread::spawn(move || {
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                let url = std::env::var("DATABASE_URL").unwrap();
                let mut conn = sqlx::PgConnection::connect(&url).await.unwrap();
                sqlx::query("DELETE FROM users WHERE npub = $1")
                    .bind(&npub)
                    .execute(&mut conn)
                    .await
                    .unwrap();
                if let Some(h) = invite_hash {
                    sqlx::query("DELETE FROM user_invites WHERE token_hash = $1")
                        .bind(h)
                        .execute(&mut conn)
                        .await
                        .unwrap();
                }
            });
        })
        .join();
    }
}

macro_rules! test_app {
    ($fx:expr) => {{
        let store = web::Data::new(ChallengeStore::new());
        store
            .challenges
            .lock()
            .unwrap()
            .insert($fx.npub.clone(), CHALLENGE.to_string());
        test::init_service(
            App::new()
                .app_data(web::Data::new($fx.pool.clone()))
                .app_data(store)
                .route(
                    "/login/verify_unified",
                    web::post().to(verify_unified_login),
                )
                .route("/login/verify", web::post().to(verify_login))
                .route("/login/verify_lawyer", web::post().to(verify_lawyer_login))
                .route(
                    "/login/verify_super_admin",
                    web::post().to(verify_super_admin_login),
                )
                .route(
                    "/login/verify_paralegal",
                    web::post().to(verify_paralegal_login),
                )
                .route("/invites/redeem", web::post().to(redeem_invite))
                .route("/login/refresh", web::post().to(refresh_handler)),
        )
        .await
    }};
}

fn refresh_cookie_value(resp: &actix_web::dev::ServiceResponse) -> Option<String> {
    resp.response()
        .cookies()
        .find(|c| c.name().starts_with("refresh_token_") && !c.value().is_empty())
        .map(|c| c.value().to_string())
}

#[actix_web::test]
#[ignore]
async fn native_login_returns_refresh_token_in_body() {
    let fx = Fixture::new().await;
    let app = test_app!(fx);

    let resp = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/login/verify_unified")
            .set_json(signed_login_body(&fx.keys, &fx.npub, Some("native")))
            .to_request(),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let cookie = refresh_cookie_value(&resp).expect("cookie is still set for native clients");
    let body: serde_json::Value = test::read_body_json(resp).await;

    assert_eq!(body["refresh_token"].as_str(), Some(cookie.as_str()));
}

#[actix_web::test]
#[ignore]
async fn web_login_omits_refresh_token_in_body() {
    let fx = Fixture::new().await;
    let app = test_app!(fx);

    let resp = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/login/verify_unified")
            .set_json(signed_login_body(&fx.keys, &fx.npub, None))
            .to_request(),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(refresh_cookie_value(&resp).is_some());
    let body: serde_json::Value = test::read_body_json(resp).await;

    assert!(body.get("refresh_token").is_none(), "{body}");
}

#[actix_web::test]
#[ignore]
async fn refresh_accepts_body_token_and_rotates() {
    let fx = Fixture::new().await;
    let app = test_app!(fx);

    let login = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/login/verify_unified")
            .set_json(signed_login_body(&fx.keys, &fx.npub, Some("native")))
            .to_request(),
    )
    .await;
    let login: serde_json::Value = test::read_body_json(login).await;
    let old = login["refresh_token"].as_str().unwrap().to_string();

    let refreshed = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/login/refresh")
            .set_json(serde_json::json!({ "refresh_token": old }))
            .to_request(),
    )
    .await;
    assert_eq!(refreshed.status(), StatusCode::OK);
    assert_eq!(
        refreshed.headers().get_all("set-cookie").count(),
        0,
        "a body refresh must not set cookies"
    );
    let refreshed: serde_json::Value = test::read_body_json(refreshed).await;
    assert!(refreshed["token"].as_str().is_some());
    let new = refreshed["refresh_token"].as_str().unwrap();
    assert_ne!(new, old);

    let replayed = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/login/refresh")
            .set_json(serde_json::json!({ "refresh_token": old }))
            .to_request(),
    )
    .await;
    assert_eq!(replayed.status(), StatusCode::UNAUTHORIZED);
}

#[actix_web::test]
#[ignore]
async fn native_login_returns_refresh_token_on_every_login_path() {
    for (path, role) in [
        ("/login/verify_lawyer", None),
        ("/login/verify_super_admin", Some("host")),
        ("/login/verify_paralegal", Some("paralegal")),
        ("/login/verify", None),
    ] {
        let fx = Fixture::new().await;
        if let Some(role) = role {
            fx.set_role(role).await;
        }
        let app = test_app!(fx);

        let resp = test::call_service(
            &app,
            test::TestRequest::post()
                .uri(path)
                .set_json(signed_login_body(&fx.keys, &fx.npub, Some("native")))
                .to_request(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK, "{path}");
        let cookie = refresh_cookie_value(&resp).unwrap_or_else(|| panic!("{path}: no cookie"));
        let body: serde_json::Value = test::read_body_json(resp).await;

        assert_eq!(
            body["refresh_token"].as_str(),
            Some(cookie.as_str()),
            "{path}"
        );
    }
}

#[actix_web::test]
#[ignore]
async fn native_invite_redeem_returns_refresh_token_in_body() {
    let mut fx = Fixture::without_user().await;
    let raw = format!("native-invite-{}", fx.npub);
    fx.add_invite(&raw).await;
    let app = test_app!(fx);

    let resp = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/invites/redeem")
            .set_json(serde_json::json!({
                "token": raw,
                "npub": fx.npub,
                "client": "native",
            }))
            .to_request(),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let cookie = refresh_cookie_value(&resp).expect("cookie is still set for native clients");
    let body: serde_json::Value = test::read_body_json(resp).await;

    assert_eq!(body["refresh_token"].as_str(), Some(cookie.as_str()));
}

#[actix_web::test]
#[ignore]
async fn unknown_client_value_is_a_400() {
    let fx = Fixture::new().await;
    let app = test_app!(fx);

    let resp = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/login/verify_unified")
            .set_json(signed_login_body(&fx.keys, &fx.npub, Some("ios")))
            .to_request(),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

#[actix_web::test]
#[ignore]
async fn a_malformed_refresh_body_is_a_400_not_a_missing_auth_context() {
    let fx = Fixture::new().await;
    let app = test_app!(fx);

    let resp = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/login/refresh")
            .set_payload("{not json")
            .to_request(),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let body: serde_json::Value = test::read_body_json(resp).await;
    assert_eq!(body["code"], "INVALID_REFRESH_BODY");
}

/// A signed login for `spelling` of the key (npub, hex or uppercase); the challenge is stored
/// under that same text because the server looks it up by what the client sent.
async fn unified_login(
    fx: &Fixture,
    spelling: &str,
    register_if_new: bool,
) -> (StatusCode, serde_json::Value) {
    let store = web::Data::new(ChallengeStore::new());
    store
        .challenges
        .lock()
        .unwrap()
        .insert(spelling.to_string(), CHALLENGE.to_string());
    let app = test::init_service(
        App::new()
            .app_data(web::Data::new(fx.pool.clone()))
            .app_data(store)
            .route(
                "/login/verify_unified",
                web::post().to(verify_unified_login),
            ),
    )
    .await;

    let mut body = signed_login_body(&fx.keys, spelling, None);
    body["register_if_new"] = serde_json::json!(register_if_new);
    let resp = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/login/verify_unified")
            .set_json(body)
            .to_request(),
    )
    .await;
    (resp.status(), test::read_body_json(resp).await)
}

async fn account_rows(fx: &Fixture) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE lower(npub) = $1")
        .bind(&fx.npub)
        .fetch_one(&fx.pool)
        .await
        .unwrap()
}

#[actix_web::test]
#[ignore]
async fn an_unknown_key_without_the_flag_is_refused_and_not_registered() {
    let fx = Fixture::without_user().await;

    let (status, body) = unified_login(&fx, &fx.npub, false).await;

    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "USER_NOT_FOUND");
    assert_eq!(account_rows(&fx).await, 0);
}

#[actix_web::test]
#[ignore]
async fn register_if_new_creates_an_approved_client_once() {
    let fx = Fixture::without_user().await;

    let (status, body) = unified_login(&fx, &fx.npub, true).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["role"], "client");
    assert_eq!(body["approval_status"], "approved");
    assert_eq!(account_rows(&fx).await, 1);

    let (status, _) = unified_login(&fx, &fx.npub, true).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(account_rows(&fx).await, 1);
}

#[actix_web::test]
#[ignore]
async fn a_hex_or_uppercase_spelling_logs_into_the_same_account() {
    let fx = Fixture::new().await;

    for spelling in [fx.keys.public_key().to_hex(), fx.npub.to_uppercase()] {
        let (status, body) = unified_login(&fx, &spelling, true).await;
        assert_eq!(status, StatusCode::OK, "{spelling}");
        assert_eq!(body["npub"], fx.npub);
    }
    assert_eq!(account_rows(&fx).await, 1);
    let hex_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE npub = $1")
        .bind(fx.keys.public_key().to_hex())
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(hex_rows, 0);
}

/// `/signup` needs the key's signed challenge to create an account or make a client an applicant;
/// an unsigned post for an account that already exists is still answered (older phone builds
/// resend on every submission) but may change nothing. These tests pin both halves.
async fn post_signup(
    fx: &Fixture,
    mut body: serde_json::Value,
    login: Option<serde_json::Value>,
) -> (StatusCode, serde_json::Value) {
    if let Some(login) = login {
        body["login"] = login;
    }
    let store = web::Data::new(ChallengeStore::new());
    store
        .challenges
        .lock()
        .unwrap()
        .insert(fx.npub.clone(), CHALLENGE.to_string());
    let app = test::init_service(
        App::new()
            .app_data(web::Data::new(fx.pool.clone()))
            .app_data(store)
            .route("/signup", web::post().to(register_user)),
    )
    .await;
    let resp = test::call_service(
        &app,
        test::TestRequest::post()
            .uri("/signup")
            .set_json(body)
            .to_request(),
    )
    .await;
    (resp.status(), test::read_body_json(resp).await)
}

/// A post as an older phone sends it: no proof of the key.
async fn signup(fx: &Fixture, body: serde_json::Value) -> StatusCode {
    post_signup(fx, body, None).await.0
}

/// A post as the website and the current phone send it: with this key's signed challenge.
async fn signed_signup(fx: &Fixture, body: serde_json::Value) -> StatusCode {
    let login = signed_login_body(&fx.keys, &fx.npub, None);
    post_signup(fx, body, Some(login)).await.0
}

async fn lawyer_state(fx: &Fixture) -> (String, Option<String>, Option<String>) {
    sqlx::query_as(
        "SELECT lar.approval_status, lar.live_check_photo, u.profile_pic_url \
         FROM users u JOIN lawyer_approval_requests lar ON lar.user_id = u.id \
         WHERE u.npub = $1",
    )
    .bind(&fx.npub)
    .fetch_one(&fx.pool)
    .await
    .unwrap()
}

async fn role_of(fx: &Fixture) -> String {
    sqlx::query_scalar("SELECT role FROM users WHERE npub = $1")
        .bind(&fx.npub)
        .fetch_one(&fx.pool)
        .await
        .unwrap()
}

#[actix_web::test]
#[ignore]
async fn signup_does_not_reset_an_approved_lawyer() {
    let fx = Fixture::new().await;
    let npub = &fx.npub;
    assert_eq!(
        signed_signup(&fx, serde_json::json!({ "npub": npub, "is_lawyer": true })).await,
        StatusCode::OK
    );
    sqlx::query(
        "UPDATE lawyer_approval_requests SET approval_status = 'approved', \
         live_check_photo = 'original-photo' \
         WHERE user_id = (SELECT id FROM users WHERE npub = $1)",
    )
    .bind(npub)
    .execute(&fx.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE users SET profile_pic_url = 'https://example.test/original.png' WHERE npub = $1",
    )
    .bind(npub)
    .execute(&fx.pool)
    .await
    .unwrap();

    let status = signup(
        &fx,
        serde_json::json!({
            "npub": npub,
            "is_lawyer": true,
            "profile_pic_url": "https://example.invalid/attacker.png",
            "live_check_photo": "attacker-photo",
        }),
    )
    .await;

    assert_eq!(status, StatusCode::OK);
    let (approval, live_photo, picture) = lawyer_state(&fx).await;
    assert_eq!(approval, "approved");
    assert_eq!(live_photo.as_deref(), Some("original-photo"));
    assert_eq!(
        picture.as_deref(),
        Some("https://example.test/original.png")
    );
}

#[actix_web::test]
#[ignore]
async fn signup_attaches_live_check_photo_to_a_pending_lawyer_once() {
    let fx = Fixture::new().await;
    let npub = &fx.npub;
    signed_signup(&fx, serde_json::json!({ "npub": npub, "is_lawyer": true })).await;
    assert_eq!(lawyer_state(&fx).await.1, None);

    // The sign-up wizard posts again for the same key to save the liveness photo.
    let status = signed_signup(
        &fx,
        serde_json::json!({ "npub": npub, "is_lawyer": true, "live_check_photo": "first" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (approval, live_photo, _) = lawyer_state(&fx).await;
    assert_eq!(approval, "pending");
    assert_eq!(live_photo.as_deref(), Some("first"));

    signed_signup(
        &fx,
        serde_json::json!({ "npub": npub, "is_lawyer": true, "live_check_photo": "second" }),
    )
    .await;
    assert_eq!(lawyer_state(&fx).await.1.as_deref(), Some("first"));
}

#[actix_web::test]
#[ignore]
async fn signup_still_upgrades_a_client_to_a_pending_lawyer() {
    let fx = Fixture::new().await;
    let body = serde_json::json!({ "npub": fx.npub, "is_lawyer": true });
    assert_eq!(role_of(&fx).await, "client");

    assert_eq!(signed_signup(&fx, body.clone()).await, StatusCode::OK);
    assert_eq!(role_of(&fx).await, "lawyer");
    assert_eq!(lawyer_state(&fx).await.0, "pending");

    // A phone build that predates the proof posts this blindly on every retry; it must stay a
    // quiet success.
    assert_eq!(signup(&fx, body).await, StatusCode::OK);
    assert_eq!(account_rows(&fx).await, 1);
    assert_eq!(lawyer_state(&fx).await.0, "pending");
}

#[actix_web::test]
#[ignore]
async fn signup_never_changes_the_picture_of_an_existing_account() {
    async fn picture_of(fx: &Fixture) -> Option<String> {
        sqlx::query_scalar("SELECT profile_pic_url FROM users WHERE npub = $1")
            .bind(&fx.npub)
            .fetch_one(&fx.pool)
            .await
            .unwrap()
    }
    let attacker = "https://example.invalid/attacker.png";

    // An account with no picture must not gain one from a stranger's post.
    let fx = Fixture::new().await;
    let body =
        serde_json::json!({ "npub": fx.npub, "is_lawyer": false, "profile_pic_url": attacker });
    assert_eq!(signup(&fx, body).await, StatusCode::OK);
    assert_eq!(picture_of(&fx).await, None);

    // A picture given when the account is created is kept against any later post.
    let fx = Fixture::without_user().await;
    let first = serde_json::json!({
        "npub": fx.npub, "is_lawyer": false, "profile_pic_url": "https://example.test/first.png"
    });
    assert_eq!(signed_signup(&fx, first).await, StatusCode::OK);
    let later =
        serde_json::json!({ "npub": fx.npub, "is_lawyer": false, "profile_pic_url": attacker });
    assert_eq!(signup(&fx, later).await, StatusCode::OK);
    assert_eq!(
        picture_of(&fx).await.as_deref(),
        Some("https://example.test/first.png")
    );
}

/// H-01's other leftover: `fca99a22` stopped a resend from resetting an *approved* lawyer, but
/// the same upsert still forced a *rejected* one back to 'pending', letting a stranger undo a
/// Host's rejection with one more post. Re-opening a rejected application is the job of the
/// rate-limited, authenticated affidavit resubmission endpoint, not an anonymous resend.
#[actix_web::test]
#[ignore]
async fn signup_does_not_reopen_a_rejected_lawyer() {
    let fx = Fixture::new().await;
    let npub = &fx.npub;
    assert_eq!(
        signed_signup(&fx, serde_json::json!({ "npub": npub, "is_lawyer": true })).await,
        StatusCode::OK
    );
    sqlx::query(
        "UPDATE lawyer_approval_requests SET approval_status = 'rejected', \
         rejection_feedback = 'does not meet requirements' \
         WHERE user_id = (SELECT id FROM users WHERE npub = $1)",
    )
    .bind(npub)
    .execute(&fx.pool)
    .await
    .unwrap();

    let status = signup(&fx, serde_json::json!({ "npub": npub, "is_lawyer": true })).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(account_rows(&fx).await, 1);
    assert_eq!(lawyer_state(&fx).await.0, "rejected");
}

#[actix_web::test]
#[ignore]
async fn an_unsigned_signup_for_a_new_key_is_refused_and_creates_nothing() {
    for is_lawyer in [true, false] {
        let fx = Fixture::without_user().await;
        let (status, body) = post_signup(
            &fx,
            serde_json::json!({ "npub": fx.npub, "is_lawyer": is_lawyer }),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["code"], "SIGNUP_PROOF_REQUIRED");
        assert_eq!(account_rows(&fx).await, 0);
    }
}

#[actix_web::test]
#[ignore]
async fn an_unsigned_signup_cannot_turn_a_client_into_a_lawyer() {
    let fx = Fixture::new().await;
    let (status, body) = post_signup(
        &fx,
        serde_json::json!({ "npub": fx.npub, "is_lawyer": true }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], "SIGNUP_PROOF_REQUIRED");
    assert_eq!(role_of(&fx).await, "client");
    let requests: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM lawyer_approval_requests \
         WHERE user_id = (SELECT id FROM users WHERE npub = $1)",
    )
    .bind(&fx.npub)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(requests, 0);
}

#[actix_web::test]
#[ignore]
async fn an_unsigned_repeat_for_a_lawyer_still_succeeds_and_changes_nothing() {
    let fx = Fixture::new().await;
    let npub = &fx.npub;
    signed_signup(&fx, serde_json::json!({ "npub": npub, "is_lawyer": true })).await;
    let before: (chrono::DateTime<chrono::Utc>,) = sqlx::query_as(
        "SELECT lar.updated_at FROM lawyer_approval_requests lar \
         JOIN users u ON u.id = lar.user_id WHERE u.npub = $1",
    )
    .bind(npub)
    .fetch_one(&fx.pool)
    .await
    .unwrap();

    let (status, body) = post_signup(
        &fx,
        serde_json::json!({
            "npub": npub, "is_lawyer": true, "live_check_photo": "attacker-photo",
            "profile_pic_url": "https://example.invalid/attacker.png",
        }),
        None,
    )
    .await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["role"], "lawyer");
    assert_eq!(body["is_lawyer"], true);
    let (approval, live_photo, picture) = lawyer_state(&fx).await;
    assert_eq!(
        (approval.as_str(), live_photo, picture),
        ("pending", None, None)
    );
    let after: (chrono::DateTime<chrono::Utc>,) = sqlx::query_as(
        "SELECT lar.updated_at FROM lawyer_approval_requests lar \
         JOIN users u ON u.id = lar.user_id WHERE u.npub = $1",
    )
    .bind(npub)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(before.0, after.0);
}

#[actix_web::test]
#[ignore]
async fn a_signed_signup_creates_a_pending_lawyer() {
    let fx = Fixture::without_user().await;
    let status = signed_signup(
        &fx,
        serde_json::json!({ "npub": fx.npub, "is_lawyer": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(role_of(&fx).await, "lawyer");
    assert_eq!(lawyer_state(&fx).await.0, "pending");
}

#[actix_web::test]
#[ignore]
async fn a_refused_signup_proof_writes_nothing() {
    let fx = Fixture::without_user().await;
    let stranger = Keys::generate();
    let login = signed_login_body(&stranger, &fx.npub, None);
    let (status, body) = post_signup(
        &fx,
        serde_json::json!({ "npub": fx.npub, "is_lawyer": true }),
        Some(login),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], "INVALID_SIGNATURE");
    assert_eq!(account_rows(&fx).await, 0);
}

/// Naming an ownerless submission at signup once attached a stranger's identity papers to the
/// caller, who could then list them and download the ID card.
#[actix_web::test]
#[ignore]
async fn signup_does_not_link_a_submission_it_names() {
    let fx = Fixture::without_user().await;
    let submission: i64 = sqlx::query_scalar(
        "INSERT INTO affidavit_screening_submissions
            (lawyer_id, affidavit_key, id_card_key, full_name, country, address, status)
         VALUES (NULL, 'test/affidavit', 'test/id-card', 'Someone Else', 'PH', 'Manila', 'pending')
         RETURNING id",
    )
    .fetch_one(&fx.pool)
    .await
    .unwrap();

    let status = signed_signup(
        &fx,
        serde_json::json!({ "npub": fx.npub, "is_lawyer": true, "submission_id": submission }),
    )
    .await;

    let owner: Option<i32> =
        sqlx::query_scalar("SELECT lawyer_id FROM affidavit_screening_submissions WHERE id = $1")
            .bind(submission)
            .fetch_one(&fx.pool)
            .await
            .unwrap();
    sqlx::query("DELETE FROM affidavit_screening_submissions WHERE id = $1")
        .bind(submission)
        .execute(&fx.pool)
        .await
        .unwrap();
    assert_eq!(status, StatusCode::OK);
    assert_eq!(owner, None);
}
