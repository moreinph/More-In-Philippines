use actix_web::{
    http::StatusCode, web, HttpMessage, HttpRequest, HttpResponse, Responder, ResponseError,
};

use actix_web::cookie::{
    time::{Duration, OffsetDateTime},
    Cookie, SameSite,
};
use chrono::{Duration as ChronoDuration, Utc};
use dotenv::dotenv;
use jsonwebtoken::{
    decode, encode, errors::ErrorKind, DecodingKey, EncodingKey, Header, Validation,
};
use nostr::prelude::*;
use rand::{distributions::Alphanumeric, Rng};
use std::{env, sync::OnceLock};
use tracing::{debug, error, info, warn};
use uuid::Uuid;

use crate::components::enums::auth::TokenType;
use crate::components::services::host_registration::check_https_url;

use crate::components::database::database_query::create_room_for_user;
use crate::components::errors::ApiError;
use crate::components::services::account_lifecycle::ensure_account_active;
use crate::components::structs::auth::{
    ChallengeQuery, ChallengeStore, Claims, LoginClient, NostrEventPayload, RefreshBody,
    SignupRequest, UserInfo, VerifyLoginRequest,
};
use crate::components::structs::roles::is_session_role;
#[cfg(test)]
use moreinlaw_kernel::api::auth::origin_of;
use moreinlaw_kernel::api::auth::{self as kernel_auth, LoginRejection};

static JWT_SECRET: OnceLock<String> = OnceLock::new();

/// Reads JWT_SECRET once and caches it for the life of the process. Panics if unset --
/// a missing signing secret is a startup misconfiguration, not something to silently
/// paper over with a guessable fallback (see CLAUDE.md's fail-loud-on-misconfig rule).
pub fn jwt_secret() -> &'static str {
    JWT_SECRET.get_or_init(|| env::var("JWT_SECRET").expect("JWT_SECRET not set"))
}

/// True when a signup would create an account or make a client an applicant -- the two things a
/// stranger must not be able to do to someone else's key.
fn signup_needs_proof(existing_role: Option<&str>, is_lawyer: bool) -> bool {
    match existing_role {
        None => true,
        Some("client") => is_lawyer,
        Some(_) => false,
    }
}

/// The signed challenge must be this key's own: a login for another key, however valid, is
/// not proof for the npub being registered. Keys are compared parsed, so npub and hex agree.
async fn check_signup_proof(
    store: &ChallengeStore,
    form: &SignupRequest,
    login: &VerifyLoginRequest,
) -> Result<(), ApiError> {
    verify_challenge(store, login).await?;
    let registering = PublicKey::parse(&form.npub).ok();
    let proven = PublicKey::parse(&login.npub).ok();
    if registering.is_none() || registering != proven {
        return Err(ApiError::InvalidSignature("Invalid signature".into()));
    }
    Ok(())
}

/// Answers an unsigned post for an account that already exists, with what an older phone expects
/// back and nothing written beyond a lawyer's missing room (see `register_user`).
async fn unsigned_repeat(pool: &sqlx::PgPool, npub: &str, role: Option<&str>) -> HttpResponse {
    let role = role.unwrap_or("client");
    let failed = |e: sqlx::Error| {
        error!(error = ?e, npub = %npub, "[AUTH] unsigned signup repeat failed");
        HttpResponse::InternalServerError().json(serde_json::json!({
            "error": "Failed to register user.",
            "code": "USER_REGISTER_FAILED"
        }))
    };
    let user_id = match sqlx::query_scalar::<_, i32>("SELECT id FROM users WHERE npub = $1")
        .bind(npub)
        .fetch_one(pool)
        .await
    {
        Ok(id) => id,
        Err(e) => return failed(e),
    };
    if role == "lawyer" {
        if let Err(e) = create_room_for_user(pool, user_id, npub).await {
            return failed(e);
        }
    }
    info!(user_id, npub = %npub, "[AUTH] unsigned signup repeat answered, nothing changed");
    signup_response(user_id, npub, role)
}

fn signup_response(user_id: i32, npub: &str, role: &str) -> HttpResponse {
    let is_lawyer = role == "lawyer";
    HttpResponse::Ok().json(serde_json::json!({
        "message": if is_lawyer {
            "Lawyer registered and room created successfully."
        } else {
            "User registered successfully (no room created)."
        },
        "user_id": user_id,
        "user_name": npub,
        "role": role,
        "is_lawyer": is_lawyer
    }))
}

/// Inserts a new user (npub, role) into the database -- `lawyer` when `is_lawyer` is requested,
/// otherwise `client`.
///
/// If the user is a lawyer, it also creates a dedicated room for them.
/// Returns a JSON response with the user's ID, name, and lawyer status.
///
/// This runs when someone creates an account on the website or the phone app, and when a
/// lawyer's app sends their papers for verification. A person on an app build too old to prove
/// their key, making a new account, sees that they need to update the app or reload the page.
pub async fn register_user(
    pool: web::Data<sqlx::PgPool>,
    store: web::Data<ChallengeStore>,
    form: web::Json<SignupRequest>,
) -> impl Responder {
    // Lawyers land in 'pending' and must be approved by a Super Admin / Paralegal
    // (`approve_lawyer`) before their badge is issued and full access is granted;
    // `verify_lawyer_login` surfaces the pending state to the applicant. Clients
    // are approved on creation. The badge (platform + Nostr) is issued only from
    // the approval chokepoint — never at signup — so no unvetted account is ever
    // attested as a verified lawyer.
    //
    // Lawyers' npubs are public, so naming a key proves nothing: creating an account, or making a
    // client an applicant, needs the key's own signed challenge (`login`), the same one a login
    // sends. A post without it for an account that already exists is still answered, because
    // phone builds that predate the proof resend their signup on every verification submission,
    // but it changes nothing: an approved lawyer is left alone, a rejected one stays rejected,
    // and the profile picture and live-check photo are never touched. Anything looser let a
    // stranger suspend every approved lawyer, undo a Host's rejection, swap their identity-review
    // photo, or open an application in someone else's name, with one request each. Re-opening a
    // rejected application is the job of the rate-limited, authenticated affidavit resubmission
    // endpoint (`create_affidavit_submission`), not this route. The only repair an unsigned
    // repeat may make is creating a lawyer's missing room, which is idempotent and carries nothing
    // from the request. A proved post for an existing account runs the guarded upsert below, so
    // the sign-up wizard can still add its live-check photo to a pending application.
    //
    // `role` holds one value, so only a client (or an existing lawyer) can apply as a lawyer. A
    // paralegal or Host who tries is refused up front with 409 `ROLE_CONFLICT`, before anything
    // is written. Under the old independent flags the application was ORed on instead, and since
    // `approval_status` is one column shared by every persona the 'pending' it set locked the
    // account out of staff login.
    if let Err(e) = crate::components::services::lost_key::ensure_key_not_retired(
        pool.get_ref(),
        &form.npub,
        false,
    )
    .await
    {
        return e.error_response();
    }

    let held = match sqlx::query_scalar!("SELECT role FROM users WHERE npub = $1", form.npub)
        .fetch_optional(pool.get_ref())
        .await
    {
        Ok(held) => held,
        Err(e) => {
            error!(error = ?e, npub = %form.npub, "[AUTH] role lookup failed during registration");
            return HttpResponse::InternalServerError().json(serde_json::json!({
                "error": "Failed to register user.",
                "code": "USER_REGISTER_FAILED"
            }));
        }
    };

    if form.is_lawyer
        && held
            .as_deref()
            .is_some_and(|r| r != "client" && r != "lawyer")
    {
        return error_response(
            StatusCode::CONFLICT,
            "This account already holds a different role and cannot apply as a lawyer",
            "ROLE_CONFLICT",
        );
    }

    match &form.login {
        Some(login) => {
            if let Err(e) = check_signup_proof(&store, &form, login).await {
                return e.error_response();
            }
        }
        None if signup_needs_proof(held.as_deref(), form.is_lawyer) => {
            return ApiError::Coded {
                status: StatusCode::UNAUTHORIZED,
                code: "SIGNUP_PROOF_REQUIRED",
                message: "This sign-up needs a newer version of MoreInLaw. Update the app or reload the page, then try again.".into(),
            }
            .error_response();
        }
        None => return unsigned_repeat(pool.get_ref(), &form.npub, held.as_deref()).await,
    }

    // One transaction for the user, the lawyer's profile row and their approval request.
    //
    // Whether the lawyer is already approved is read first, and the row locked, so an approved
    // lawyer's block below is skipped outright. The upsert itself no longer touches approval_status
    // on conflict -- a rejected or pending resend keeps whatever status it already has -- but
    // skipping still keeps a stray live_check_photo or updated_at bump off an approved lawyer whose
    // photo was never actually submitted. The lock keeps a Host's approval from landing mid-transaction.
    let user_result = async {
        let mut tx = pool.begin().await?;

        let already_approved = sqlx::query_scalar::<_, String>(
            "SELECT lar.approval_status FROM users u
             JOIN lawyer_approval_requests lar ON lar.user_id = u.id
             WHERE u.npub = $1
             FOR UPDATE OF lar",
        )
        .bind(&form.npub)
        .fetch_optional(&mut *tx)
        .await?
        .is_some_and(|status| status == "approved");

        let user = sqlx::query!(
            "
            INSERT INTO users (npub, role, profile_pic_url)
            VALUES ($1, CASE WHEN $2 THEN 'lawyer' ELSE 'client' END, $3)
            ON CONFLICT (npub)
            DO UPDATE SET
                role = CASE
                    WHEN users.role = 'client' AND EXCLUDED.role = 'lawyer' THEN 'lawyer'
                    ELSE users.role
                END
            RETURNING id, npub, role
            ",
            form.npub,
            form.is_lawyer,
            form.profile_pic_url.as_deref()
        )
        .fetch_one(&mut *tx)
        .await?;

        if form.is_lawyer && user.role == "lawyer" && !already_approved {
            // Every lawyer owns a profile row (fee and pro bono limit live there, and the lawyer_id
            // foreign keys point at it) and exactly one approval request.
            sqlx::query!(
                "INSERT INTO lawyer_profiles (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING",
                user.id
            )
            .execute(&mut *tx)
            .await?;

            sqlx::query!(
                "INSERT INTO lawyer_approval_requests (user_id, approval_status, live_check_photo)
                 VALUES ($1, 'pending', $2)
                 ON CONFLICT (user_id) DO UPDATE
                    SET live_check_photo = COALESCE(lawyer_approval_requests.live_check_photo,
                                                    EXCLUDED.live_check_photo),
                        updated_at       = now()",
                user.id,
                form.live_check_photo.as_deref()
            )
            .execute(&mut *tx)
            .await?;
        }

        tx.commit().await?;
        Ok::<_, sqlx::Error>(user)
    }
    .await;

    match user_result {
        Ok(user) => {
            let is_lawyer = user.role == "lawyer";
            if is_lawyer {
                if let Err(e) = create_room_for_user(pool.get_ref(), user.id, &user.npub).await {
                    error!(error = ?e, user_id = user.id, npub = %user.npub, "[AUTH] room creation failed during registration");
                    return HttpResponse::InternalServerError().json(serde_json::json!({
                        "error": "User registered, but failed to create room.",
                        "code": "ROOM_CREATE_FAILED"
                    }));
                }
            }

            // No badge is issued at signup. End-users have no badge at all (removed
            // 2026-07-24: a badge attests role and standing, and self-registration
            // vouches for nothing). Lawyers land 'pending' and receive the lawyer
            // badge only once approved, from the `approve_lawyer` chokepoint.
            info!(user_id = user.id, npub = %user.npub, role = %user.role, "[AUTH] user registered");

            signup_response(user.id, &user.npub, &user.role)
        }
        Err(e) => {
            error!(error = ?e, npub = %form.npub, is_lawyer = form.is_lawyer, "[AUTH] user registration failed");
            HttpResponse::InternalServerError().json(serde_json::json!({
                "error": "Failed to register user.",
                "code": "USER_REGISTER_FAILED"
            }))
        }
    }
}

/// Builds and signs a JWT for a user.
///
/// The token includes the npub, user_id, role, and token_type.
/// Access tokens expire in 1 hour, while refresh tokens expire in 30 days.
pub fn create_jwt(
    npub: String,
    user_id: i32,
    role: String,
    token_type: TokenType,
    approval_status: String,
) -> Result<String, jsonwebtoken::errors::Error> {
    dotenv().ok();
    let jwt_secret_key = jwt_secret();

    let token_type_label = match token_type {
        TokenType::Access => "access",
        TokenType::Refresh => "refresh",
    };

    let exp_hours = match token_type_label {
        "access" => 1,
        _ => 24 * 30,
    };

    let expiration = chrono::Utc::now()
        .checked_add_signed(chrono::Duration::hours(exp_hours))
        .unwrap()
        .timestamp() as usize;

    let claims = Claims {
        sub: npub,
        user_id,
        role,
        token_type: token_type_label.to_string(),
        jti: match token_type_label {
            "access" => None,
            _ => Some(Uuid::new_v4().to_string()),
        },
        approval_status,
        exp: expiration,
    };

    debug!(
        user_id = claims.user_id,
        role = %claims.role,
        token_type = %claims.token_type,
        has_jti = claims.jti.is_some(),
        exp = claims.exp,
        "[AUTH] jwt claims prepared"
    );

    match encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(jwt_secret_key.as_bytes()),
    ) {
        Ok(token) => {
            info!(user_id = claims.user_id, token_type = %claims.token_type, "[AUTH] jwt token created");
            Ok(token)
        }
        Err(e) => {
            error!(error = ?e, user_id = claims.user_id, token_type = %claims.token_type, "[AUTH] jwt creation failed");
            Err(e)
        }
    }
}

/// Generates a random 32-char challenge, stores it by npub in ChallengeStore, returns `{ "challenge": "..." }`.
pub async fn get_challenge(
    store: web::Data<ChallengeStore>,
    query: web::Query<ChallengeQuery>,
) -> impl Responder {
    let challenge: String = rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect();

    let mut challenges = store.challenges.lock().unwrap();
    challenges.insert(query.npub.clone(), challenge.clone());

    let active_challenges = challenges.len();
    let challenge_keys: Vec<String> = challenges.keys().cloned().collect();
    drop(challenges);

    // Tracked separately from `challenges` so the sweeper can purge abandoned entries
    // (a npub that requests a challenge and never verifies) without verify-side code
    // needing to know this map exists — see the login-challenge DoS write-up.
    let mut created_at = store.created_at.lock().unwrap();
    created_at.insert(query.npub.clone(), Utc::now());
    drop(created_at);

    info!(
        npub = %query.npub,
        challenge_len = challenge.len(),
        active_challenges,
        "[AUTH] login challenge created for npub"
    );
    debug!(npubs = ?challenge_keys, "[AUTH] challenge store snapshot");

    HttpResponse::Ok().json(serde_json::json!({"challenge": challenge}))
}

/// Verifies a Nostr event signature according to NIP-01, by the kernel's rule.
pub fn verify_signature(event: &NostrEventPayload, sig_hex: &str) -> bool {
    let ok = kernel_auth::signature_valid(event, sig_hex);
    if !ok {
        warn!(pubkey = %event.pubkey, "[NOSTR] signature verification failed");
    }
    ok
}

/// Maps a JWT `role` to the refresh-token cookie name set at login for that role.
///
/// Previously `logout_user` only distinguished `lawyer` vs. everything-else-is-`client`,
/// so a Super Admin logout cleared `refresh_token_client` (a no-op) and left
/// `refresh_token_super_admin` behind. Fixed here with an explicit arm per role.
///
/// The `tech_admin` arm was removed with that role (issue #272 / AD-100). A browser that
/// logged in before that removal may still be carrying a stale `refresh_token_tech_admin`
/// cookie -- it's inert (nothing can ever request `X-Auth-Context: tech_admin` anymore, see
/// the allowlist below), so it's left to expire on its own rather than actively cleared.
pub fn refresh_cookie_name_for_role(role: &str) -> &'static str {
    match role {
        "lawyer" => "refresh_token_lawyer",
        // Not a role value: `super_admin` is the browser's frozen context key (the `X-Auth-Context` header
        // it sends) and `refresh_token_super_admin` the cookie name browsers already hold. `host` is the
        // role claim this is called with at the end of a refresh. Both select the same cookie.
        "super_admin" | "host" => "refresh_token_super_admin",
        "paralegal" => "refresh_token_paralegal",
        _ => "refresh_token_client",
    }
}

/// Pulls the `Claims` inserted by `bearer_auth_middleware`. Returns
/// `ApiError::Unauthorized` if the claims aren't present — e.g. if this is
/// ever called for a route not wrapped with `bearer_auth_middleware`. Shared
/// by the `Claims` `FromRequest` impl below and every module whose routes are
/// wrapped with `bearer_auth_middleware` (chat REST handlers, this module's).
pub fn claims_from_req(req: &HttpRequest) -> Result<Claims, ApiError> {
    req.extensions().get::<Claims>().cloned().ok_or_else(|| {
        ApiError::Unauthorized(
            "Claims missing from request extensions — is this route wrapped with bearer_auth_middleware?".into(),
        )
    })
}

/// Lets handlers take `claims: Claims` directly as a parameter instead of
/// taking `req: HttpRequest` and calling `claims_from_req(&req)` manually.
/// Extraction failure short-circuits before the handler body runs, so
/// handlers never need to handle the "missing claims" case themselves.
impl actix_web::FromRequest for Claims {
    type Error = ApiError;
    type Future = std::future::Ready<Result<Self, Self::Error>>;

    fn from_request(req: &HttpRequest, _payload: &mut actix_web::dev::Payload) -> Self::Future {
        std::future::ready(claims_from_req(req))
    }
}

/// Deactivates the user's room and logs them out.
///
/// Extracts user identity from the JWT, sets their room to inactive in the DB,
/// and clears the `refresh_token` cookie.
pub async fn logout_user(req: HttpRequest, pool: web::Data<sqlx::PgPool>) -> impl Responder {
    let claims = match claims_from_req(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };

    if let Err(e) = sqlx::query!(
        "UPDATE rooms SET active = FALSE WHERE room_id = $1",
        claims.user_id
    )
    .execute(pool.get_ref())
    .await
    {
        error!(error = ?e, user_id = claims.user_id, "[AUTH] failed to mark room inactive during logout");
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to update user status.",
            "ROOM_STATUS_UPDATE_FAILED",
        );
    }

    // Offline at once; another open device's next heartbeat brings the lawyer back within 60s.
    if let Err(e) = sqlx::query("UPDATE rooms SET host_last_seen_at = NULL WHERE room_id = $1")
        .bind(claims.user_id)
        .execute(pool.get_ref())
        .await
    {
        error!(error = ?e, user_id = claims.user_id, "[AUTH] failed to clear presence during logout");
    }

    let refresh_cookie_name = refresh_cookie_name_for_role(&claims.role);

    let mut session_jtis = Vec::new();
    for token in refresh_cookie_candidates(&req, refresh_cookie_name) {
        if let Some(jti) = extract_jti(&token).await {
            session_jtis.push(jti);
        }
    }

    // Only this browser's session ends; the account's other devices stay signed in. With no
    // readable refresh cookie nothing identifies this browser's session, so every session ends
    // rather than leaving this one alive.
    let revoked = if session_jtis.is_empty() {
        sqlx::query!(
            "DELETE FROM refresh_tokens WHERE user_id = $1",
            claims.user_id as i64
        )
        .execute(pool.get_ref())
        .await
    } else {
        sqlx::query!(
            "DELETE FROM refresh_tokens WHERE user_id = $1 AND token_hash = ANY($2)",
            claims.user_id as i64,
            &session_jtis[..]
        )
        .execute(pool.get_ref())
        .await
    };

    if let Err(e) = revoked {
        error!(error = ?e, user_id = claims.user_id, "[AUTH] failed to revoke refresh token during logout");
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to clear login session.",
            "SESSION_CLEAR_FAILED",
        );
    }

    info!(user_id = claims.user_id, "[AUTH] user logged out");

    let end_cookie = Cookie::build(refresh_cookie_name, "")
        .path("/")
        .http_only(true)
        .same_site(SameSite::None)
        .secure(true)
        .max_age(Duration::seconds(0))
        .expires(OffsetDateTime::now_utc() - Duration::seconds(1))
        .finish();

    let mut response = HttpResponse::Ok();
    set_refresh_cookie(&mut response, &end_cookie);
    response.json(serde_json::json!({ "message": "Logout successful" }))
}

/// Decodes and validates a raw access-token string into `Claims`.
///
/// Used where the token does not arrive in an `Authorization` header — notably
/// the chat WebSocket upgrade, which carries the access token as a `?token=`
/// query param because browsers cannot set headers on `new WebSocket(...)`.
/// Header-based callers should use [`check_auth_bearer`].
pub fn decode_access_token(token: &str) -> Result<Claims, jsonwebtoken::errors::Error> {
    let secret = jwt_secret();
    decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &Validation::default(),
    )
    .map(|data| data.claims)
}

pub fn check_auth_bearer(req: &HttpRequest) -> Result<Claims, ApiError> {
    if let Some(auth_header) = req.headers().get("Authorization") {
        if let Ok(auth_str) = auth_header.to_str() {
            if auth_str.to_lowercase().starts_with("bearer ") {
                let token = auth_str[7..].trim();
                let secret = jwt_secret();

                match decode::<Claims>(
                    token,
                    &DecodingKey::from_secret(secret.as_bytes()),
                    &Validation::default(),
                ) {
                    Ok(token_data) => {
                        debug!(user_id = token_data.claims.user_id, role = %token_data.claims.role, token_type = %token_data.claims.token_type, "[AUTH] bearer token validated");
                        // Default-deny for guest-link sessions: every route that only checks for a
                        // bearer token would otherwise serve a guest. See services::guest_link.
                        if token_data.claims.role == "guest"
                            && !crate::components::services::guest_link::guest_path_allowed(
                                req.path(),
                            )
                        {
                            warn!(
                                path = req.path(),
                                "[AUTH] guest session refused outside the room"
                            );
                            return Err(ApiError::Forbidden(
                                "Guests can only use the meeting room.".into(),
                            ));
                        }
                        return Ok(token_data.claims);
                    }
                    Err(e) => {
                        match e.kind() {
                            ErrorKind::ExpiredSignature => {
                                warn!(path = req.path(), "[AUTH] bearer token expired");
                            }
                            ErrorKind::InvalidSignature => {
                                warn!(
                                    path = req.path(),
                                    "[AUTH] bearer token has invalid signature"
                                );
                            }
                            ErrorKind::InvalidToken => {
                                warn!(
                                    path = req.path(),
                                    token_len = token.len(),
                                    "[AUTH] bearer token is malformed"
                                );
                            }
                            ErrorKind::InvalidIssuer => {
                                warn!(path = req.path(), "[AUTH] bearer token has invalid issuer");
                            }
                            ErrorKind::InvalidAudience => {
                                warn!(
                                    path = req.path(),
                                    "[AUTH] bearer token has invalid audience"
                                );
                            }
                            ErrorKind::InvalidSubject => {
                                warn!(path = req.path(), "[AUTH] bearer token has invalid subject");
                            }
                            ErrorKind::ImmatureSignature => {
                                warn!(path = req.path(), "[AUTH] bearer token is not yet valid");
                            }
                            ErrorKind::InvalidAlgorithm => {
                                warn!(path = req.path(), "[AUTH] bearer token algorithm mismatch");
                            }
                            ErrorKind::MissingRequiredClaim(claim) => {
                                warn!(path = req.path(), claim = %claim, "[AUTH] bearer token missing required claim");
                            }
                            ErrorKind::Base64(_) => {
                                warn!(path = req.path(), "[AUTH] bearer token base64 decode error");
                            }
                            ErrorKind::Json(e) => {
                                warn!(path = req.path(), error = ?e, "[AUTH] bearer token JSON decode error");
                            }
                            ErrorKind::Utf8(e) => {
                                warn!(path = req.path(), error = ?e, "[AUTH] bearer token UTF-8 decode error");
                            }
                            _ => {
                                warn!(path = req.path(), error = ?e, "[AUTH] bearer token validation failed");
                            }
                        }
                        return Err(ApiError::Unauthorized("Invalid token".into()));
                    }
                }
            } else {
                warn!(header = %auth_str, "[AUTH] Authorization header is not a Bearer token");
            }
        } else {
            warn!("[AUTH] Authorization header contains invalid characters");
        }
    } else {
        warn!("[AUTH] request missing Authorization header");
    }

    Err(ApiError::Unauthorized(
        "Missing Authorization bearer token".into(),
    ))
}

/// `middleware::from_fn` guard for scopes that should require a bearer token.
///
/// Runs `check_auth_bearer` once per request and stores the resulting `Claims`
/// in the request extensions for handlers to read, instead of each handler
/// calling `check_auth_bearer` itself. Short-circuits with the 401 response on
/// failure — `next` is never invoked and no handler code runs.
pub async fn bearer_auth_middleware(
    req: actix_web::dev::ServiceRequest,
    next: actix_web::middleware::Next<impl actix_web::body::MessageBody + 'static>,
) -> Result<actix_web::dev::ServiceResponse<actix_web::body::BoxBody>, actix_web::Error> {
    let claims = match check_auth_bearer(req.request()) {
        Ok(c) => c,
        Err(e) => return Ok(req.into_response(e.error_response()).map_into_boxed_body()),
    };
    req.extensions_mut().insert(claims);
    next.call(req).await.map(|res| res.map_into_boxed_body())
}

/// Actix-web handler to verify a Bearer token.
///
/// Returns a JSON response with user information if the token is valid. `approval_status`
/// is the snapshot carried in the token's claims, exposed so the frontend can route
/// pending/rejected lawyers away from approved-only pages. It is not a security boundary —
/// see [`Claims::approval_status`] and `require_approved_lawyer_role`.
pub async fn verify_bearer(req: HttpRequest) -> impl Responder {
    let claims = match claims_from_req(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };

    HttpResponse::Ok().json(serde_json::json!({
        "message": "Authorized access",
        "user_id": claims.sub,
        "role": claims.role,
        "approval_status": claims.approval_status
    }))
}

/// Decodes JWT and returns the `jti` claim if present (used for refresh token rotation).
pub async fn extract_jti(token: &str) -> Option<String> {
    debug!(token_len = token.len(), "[AUTH] extracting jti from token");

    let secret = jwt_secret();

    // Attempt to decode the JWT
    let decoded = decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()), // Ensure this matches the key used to sign the token
        &Validation::default(),
    );

    match decoded {
        Ok(token_data) => {
            debug!(
                user_id = token_data.claims.user_id,
                has_jti = token_data.claims.jti.is_some(),
                exp = token_data.claims.exp,
                "[AUTH] token decoded for jti extraction"
            );
            token_data.claims.jti
        }
        Err(e) => {
            error!(error = ?e, token_len = token.len(), "[AUTH] failed to decode token for jti extraction");
            None
        }
    }
}

/// Checks one refresh-token string end to end: signature and expiry, token type, that the account
/// is still active, and that its jti is the one stored for the user and not expired.
async fn validate_refresh_token(pool: &sqlx::PgPool, token_str: &str) -> Result<Claims, ApiError> {
    info!(
        token_len = token_str.len(),
        "[AUTH] refresh token request received"
    );

    // Decode the token and validate
    let secret = jwt_secret();

    let token_data = match decode::<Claims>(
        token_str,
        &DecodingKey::from_secret(secret.as_bytes()),
        &Validation::default(),
    ) {
        Ok(td) => td,
        Err(e) => {
            warn!(error = ?e, "[AUTH] invalid refresh token");
            return Err(ApiError::Unauthorized("Invalid refresh token".into()));
        }
    };

    let claims = token_data.claims;

    // Ensure this is a refresh token
    if claims.token_type != "refresh" {
        warn!(user_id = claims.user_id, token_type = %claims.token_type, "[AUTH] non-refresh token used on refresh endpoint");
        return Err(ApiError::Unauthorized("Not a refresh token".into()));
    }

    // A token minted before the Host rename finished (migration 105) still says `super_admin`, which is
    // no longer a role. It is refused here, per candidate, so a stale cookie of this name can never mask a
    // valid `host` one; the browser treats the 401 as "signed out" and one sign-in mints a `host` token.
    if !is_session_role(&claims.role) {
        warn!(user_id = claims.user_id, role = %claims.role, "[AUTH] refresh token carries a retired role; sign in again");
        return Err(ApiError::Unauthorized(
            "Your session has expired. Please sign in again.".into(),
        ));
    }

    let user_id = claims.user_id;

    // Everything below validates the *token*; nothing validates the *account*. Without this
    // check a deleted or deactivated user keeps rotating fresh access tokens for the remaining
    // 30-day refresh window, because `refresh_tokens` is consulted by user_id and jti alone and
    // the `users` row is never re-read. Deleting the account now cascades its refresh_tokens rows
    // away (migration 022), so this is belt-and-braces for the delete case and the primary
    // enforcement point for deactivation.
    ensure_account_active(pool, user_id).await?;

    // Ensure JTI exists in token
    let jti = match claims.jti.clone() {
        Some(j) => j,
        None => {
            warn!(user_id, "[AUTH] refresh token missing jti");
            return Err(ApiError::Unauthorized("Missing JTI in token".into()));
        }
    };

    // Fetch expires_at as epoch seconds (bigint) to avoid numeric mapping issues
    let expires_epoch: Option<i64> = sqlx::query_scalar!(
        r#"SELECT (EXTRACT(EPOCH FROM expires_at))::bigint AS "expires_epoch!" FROM refresh_tokens WHERE user_id = $1 AND token_hash = $2"#,
        user_id as i64,
        jti
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "[AUTH] db error while checking refresh token");
        ApiError::Db(e)
    })?;

    let Some(exp_secs) = expires_epoch else {
        warn!(user_id, "[AUTH] refresh token mismatch");
        return Err(ApiError::Unauthorized("Refresh token mismatch".into()));
    };

    if exp_secs < chrono::Utc::now().timestamp() {
        warn!(user_id, "[AUTH] refresh token expired");
        return Err(ApiError::Unauthorized("Refresh token expired".into()));
    }

    Ok(claims)
}

/// The refresh tokens a browser sent, in header order.
///
/// `X-Auth-Context` only selects *which* cookie to read -- it carries no authority of its
/// own. The role that actually gets minted comes from `claims.role`, decoded out of whichever
/// cookie this picks, and the *response* cookie name is re-derived from that same
/// `claims.role` at the end of `refresh_token`. (`super_admin` here is the browser's frozen
/// context key, not a role value; it still selects the Host's cookie.) Sending
/// `X-Auth-Context: super_admin` with only a `client` cookie set fails at the "No refresh
/// token cookie" check below -- there is no escalation surface here, only a lookup key. Kept
/// as an explicit allowlist (rather than passing the header straight to
/// `refresh_cookie_name_for_role`, whose `_ =>` fallback would otherwise map garbage silently
/// to `refresh_token_client`) so this fails loud on an unrecognized role instead of guessing.
fn refresh_tokens_from_cookies(req: &HttpRequest) -> Result<Vec<String>, ApiError> {
    let auth_context = req
        .headers()
        .get("X-Auth-Context")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_lowercase());

    let refresh_cookie_name = match auth_context.as_deref() {
        Some(role @ ("lawyer" | "client" | "super_admin" | "host" | "paralegal")) => {
            refresh_cookie_name_for_role(role)
        }
        _ => {
            warn!("[AUTH] refresh request missing or invalid X-Auth-Context header");
            return Err(ApiError::Unauthorized("Missing auth context".into()));
        }
    };

    let candidates = refresh_cookie_candidates(req, refresh_cookie_name);
    if candidates.is_empty() {
        warn!(
            cookie = refresh_cookie_name,
            "[AUTH] refresh cookie missing"
        );
        return Err(ApiError::Unauthorized("No refresh token cookie".into()));
    }
    Ok(candidates)
}

/// `{}` (what the browser sends) or an empty body means "use the cookie". Anything else must be
/// `{"refresh_token": "<token>"}`, so a broken phone request is a clear 400 rather than the
/// cookie path's "Missing auth context".
fn refresh_token_from_body(body: &[u8]) -> Result<Option<String>, ApiError> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(None);
    }
    let bad = || ApiError::Coded {
        status: StatusCode::BAD_REQUEST,
        code: "INVALID_REFRESH_BODY",
        message: "Expected {\"refresh_token\": \"<token>\"}".into(),
    };
    let value: serde_json::Value = serde_json::from_slice(body).map_err(|_| bad())?;
    // Serde would read `[]` as a struct with every field defaulted, i.e. "use the cookie".
    if !value.is_object() {
        return Err(bad());
    }
    let parsed: RefreshBody = serde_json::from_value(value).map_err(|_| bad())?;
    match parsed.refresh_token {
        Some(t) if t.trim().is_empty() => Err(bad()),
        other => Ok(other),
    }
}

/// Handler for token refresh requests.
///
/// Validates the refresh token, checks its JTI against the database, issues a new pair of
/// access and refresh tokens (rotation), and updates the DB. The token comes from the
/// `refresh_token` cookie, or from the JSON body for the phone app, which has no cookie jar;
/// a phone that is refused here falls back to signing in again, which it cannot do without
/// the user's key, so the user is signed out of the app.
pub async fn refresh_token(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    body: web::Bytes,
) -> Result<HttpResponse, ApiError> {
    let body_token = refresh_token_from_body(&body)?;
    let from_body = body_token.is_some();
    let candidates = match body_token {
        Some(t) => vec![t],
        None => refresh_tokens_from_cookies(&req)?,
    };

    // A browser can hold two cookies of this name (see `refresh_cookie_set_cookie_values`), and
    // the stale one may come first. Each candidate is fully validated, so trying them all can only
    // find the one real session, never accept a bad one.
    let mut last_err = None;
    let mut validated = None;
    for token_str in &candidates {
        match validate_refresh_token(pool.get_ref(), token_str).await {
            Ok(claims) => {
                validated = Some(claims);
                break;
            }
            Err(e) => last_err = Some(e),
        }
    }
    let claims = match validated {
        Some(c) => c,
        None => return Err(last_err.expect("candidates is non-empty")),
    };
    let user_id = claims.user_id;

    // At this point, the refresh token is valid. Issue a new access token (and rotate refresh token).
    let npub = claims.sub.clone();
    let role = claims.role.clone();

    // Re-read approval_status fresh from the DB (rather than carrying over the old token's
    // value) so it doesn't stay stale for a full refresh-token lifetime (30 days) when it can
    // instead be refreshed every access-token rotation.
    let row = sqlx::query!(
        "SELECT approval_status AS \"approval_status!\" FROM account_approval WHERE user_id = $1",
        user_id
    )
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "[AUTH] db error while refreshing approval status");
        ApiError::Db(e)
    })?;

    let approval_status = row
        .map(|r| r.approval_status)
        .unwrap_or_else(|| claims.approval_status.clone());

    let new_access = create_jwt(
        npub.clone(),
        user_id,
        role.clone(),
        crate::components::enums::auth::TokenType::Access,
        approval_status.clone(),
    )
    .map_err(|e| {
        error!(error = ?e, user_id, "[AUTH] failed to create access token");
        ApiError::Internal("Failed to create access token".into())
    })?;

    // Rotate refresh token: create new refresh JWT with new JTI
    let new_refresh = create_jwt(
        npub.clone(),
        user_id,
        role.clone(),
        crate::components::enums::auth::TokenType::Refresh,
        approval_status,
    )
    .map_err(|e| {
        error!(error = ?e, user_id, "[AUTH] failed to create refresh token");
        ApiError::Internal("Failed to create refresh token".into())
    })?;

    let new_jti = match extract_jti(&new_refresh).await {
        Some(j) => j,
        None => {
            error!(
                user_id,
                "[AUTH] failed to extract jti from new refresh token"
            );
            return Err(ApiError::Internal("Failed to create refresh token".into()));
        }
    };

    let old_jti = claims
        .jti
        .clone()
        .ok_or_else(|| ApiError::Unauthorized("Missing JTI in token".into()))?;
    let expiration = chrono::Utc::now() + chrono::Duration::days(30);
    let created_at = chrono::Utc::now();

    // Matching on the old jti, not just the user, rotates only this session, and makes two
    // refreshes racing with the same cookie fail one of them instead of both "succeeding".
    let rotated = sqlx::query!(
        "UPDATE refresh_tokens SET token_hash = $3, created_at = $4, expires_at = $5 WHERE user_id = $1 AND token_hash = $2",
        user_id as i64,
        old_jti,
        new_jti,
        created_at,
        expiration
    )
    .execute(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "[AUTH] failed to update refresh token in db");
        ApiError::Db(e)
    })?;

    if rotated.rows_affected() == 0 {
        warn!(
            user_id,
            "[AUTH] refresh token was rotated or revoked by a concurrent request"
        );
        return Err(ApiError::Unauthorized("Refresh token mismatch".into()));
    }

    info!(user_id, "[AUTH] refresh token rotated successfully");

    let mut response = HttpResponse::Ok();
    let mut payload = serde_json::json!({"token": new_access});
    if from_body {
        payload["refresh_token"] = serde_json::json!(new_refresh);
    } else {
        let cookie = build_refresh_cookie(new_refresh, refresh_cookie_name_for_role(&role));
        set_refresh_cookie(&mut response, &cookie);
    }
    Ok(response.json(payload))
}

/// Builds a `{error, code}` JSON response for handlers that don't go through `ApiError`.
pub fn error_response(status: StatusCode, error: &str, code: &str) -> HttpResponse {
    HttpResponse::build(status).json(serde_json::json!({
        "error": error,
        "code": code,
    }))
}

/// `LOGIN_REQUIRE_SERVER_TAG` parsing. Off unless asked for by name: older phone builds sign
/// no `server` tag, so turning this on early locks them out (that switch is the last step of
/// the rollout). While off, `HOST_ORG_URL` is neither compared nor validated for logins.
pub fn parse_login_require_server_tag(raw: Option<&str>) -> bool {
    matches!(
        raw.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("true") | Some("1")
    )
}

/// Refuses a login signed for a different organization, only while `required` is on. Gated by
/// the flag so a wrong `HOST_ORG_URL` can never block web logins before enforcement is
/// switched on. The rule itself is the kernel's (`check_server_tag`); logins go through
/// `verify_challenge`, so only the tests call this to pin the HTTP answer.
#[cfg(test)]
pub fn check_server_tag(
    event: &NostrEventPayload,
    expected_origin: Option<&str>,
    required: bool,
) -> Result<(), ApiError> {
    kernel_auth::check_server_tag(event, expected_origin, required)
        .map_err(|r| login_error(r, &event.pubkey))
}

/// The HTTP answer for each way the kernel refuses a login.
fn login_error(rejection: LoginRejection, pubkey: &str) -> ApiError {
    match rejection {
        LoginRejection::ChallengeMismatch => {
            ApiError::ChallengeMismatch("Challenge mismatch".into())
        }
        LoginRejection::InvalidSignature => ApiError::InvalidSignature("Invalid signature".into()),
        LoginRejection::ServerMismatch => {
            warn!(
                pubkey = %pubkey,
                "[AUTH] SERVER_MISMATCH: login names a different organization"
            );
            ApiError::Coded {
                status: StatusCode::FORBIDDEN,
                code: "SERVER_MISMATCH",
                message:
                    "This sign-in was made for a different organization. Please sign in again."
                        .into(),
            }
        }
    }
}

struct LoginServerPolicy {
    origin: Option<String>,
    required: bool,
}

fn login_server_policy() -> &'static LoginServerPolicy {
    static POLICY: OnceLock<LoginServerPolicy> = OnceLock::new();
    POLICY.get_or_init(|| LoginServerPolicy {
        origin: env::var("HOST_ORG_URL")
            .ok()
            .filter(|v| !v.trim().is_empty()),
        required: parse_login_require_server_tag(
            env::var("LOGIN_REQUIRE_SERVER_TAG").ok().as_deref(),
        ),
    })
}

/// Startup check: demanding a server tag with no origin to compare it to would silently
/// accept everything, which is worse than refusing to boot. Only enforced while the switch is
/// on, so a placeholder `HOST_ORG_URL` cannot stop a Host that has not enabled it.
fn unrecognised_server_tag_switch(raw: Option<&str>) -> bool {
    !matches!(
        raw.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        None | Some("") | Some("true") | Some("1") | Some("false") | Some("0")
    )
}

pub fn validate_login_server_policy() -> Result<(), String> {
    let raw = env::var("LOGIN_REQUIRE_SERVER_TAG").ok();
    if unrecognised_server_tag_switch(raw.as_deref()) {
        warn!(
            value = ?raw,
            "[AUTH] LOGIN_REQUIRE_SERVER_TAG is not true/1/false/0; treating it as off"
        );
    }
    let policy = login_server_policy();
    validate_server_policy(policy.origin.as_deref(), policy.required)?;
    info!(
        enforced = policy.required,
        origin = ?policy.origin,
        "[AUTH] login server-tag enforcement is {}",
        if policy.required { "on" } else { "off" }
    );
    Ok(())
}

fn validate_server_policy(origin: Option<&str>, required: bool) -> Result<(), String> {
    match (origin, required) {
        (_, false) => Ok(()),
        (None, true) => Err("LOGIN_REQUIRE_SERVER_TAG is on but HOST_ORG_URL is not set".into()),
        (Some(url), true) => check_https_url("HOST_ORG_URL", url, false),
    }
}

/// Signature first, so a forged event never reaches the tag comparison. Test-only: logins go
/// through `verify_challenge`.
#[cfg(test)]
fn verify_login_event(
    event: &NostrEventPayload,
    signature: &str,
    expected_origin: Option<&str>,
    required: bool,
) -> Result<(), ApiError> {
    if !verify_signature(event, signature) {
        return Err(ApiError::InvalidSignature("Invalid signature".into()));
    }
    check_server_tag(event, expected_origin, required)
}

// Verify Challenge
pub async fn verify_challenge(
    store: &ChallengeStore,
    form: &VerifyLoginRequest,
) -> Result<(), ApiError> {
    println!("Verifying challenge for npub: {}", form.npub);

    let mut challenges = store
        .challenges
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let challenge = challenges
        .remove(&form.npub)
        .ok_or_else(|| ApiError::ChallengeNotFound("No challenge found or expired".into()))?;

    // Taken out above, so each challenge is good for one attempt; every check after that is the
    // kernel's, including that the signer is the npub the caller names.
    let policy = login_server_policy();
    kernel_auth::verify_login(form, &challenge, policy.origin.as_deref(), policy.required)
        .map_err(|r| login_error(r, &form.event.pubkey))
}

// Try lookup user by npub
pub async fn get_or_create_user(pool: &sqlx::PgPool, npub: &str) -> Result<UserInfo, ApiError> {
    if let Some(user) = sqlx::query_as!(
        UserInfo,
        "SELECT u.id, u.npub, u.role, u.role = 'lawyer' AS \"is_lawyer!\", aa.approval_status AS \"approval_status!\", u.role = 'host' AS \"is_super_admin!\", aa.rejection_feedback, u.profile_pic_url, u.lightning_contact, lp.consultation_fee_sats, lpm.onchain_address FROM users u JOIN account_approval aa ON aa.user_id = u.id LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id LEFT JOIN lawyer_payment_methods lpm ON lpm.user_id = u.id WHERE u.npub = $1",
        npub
    )
    .fetch_optional(pool)
    .await?
    {
        return Ok(user);
    }

    // A key that moved to a new account must not be able to start over as a fresh one. Both
    // callers verify the challenge signature first, so the new key may be named.
    crate::components::services::lost_key::ensure_key_not_retired(pool, npub, true).await?;

    // Create new user if non existent
    let new_user = sqlx::query_as!(
        UserInfo,
        "INSERT INTO users (npub) VALUES ($1) RETURNING id, npub, role, role = 'lawyer' AS \"is_lawyer!\", 'approved'::text AS \"approval_status!\", role = 'host' AS \"is_super_admin!\", NULL::text AS \"rejection_feedback?\", profile_pic_url, lightning_contact, NULL::int4 AS \"consultation_fee_sats?\", NULL::text AS \"onchain_address?\"",
        npub
    )
    .fetch_one(pool)
    .await?;

    Ok(new_user)
}

/// Records a new refresh session for a sign-in. Each sign-in gets its own row, so signing in on a
/// second browser or device no longer signs the first one out when its access token next renews.
///
/// While a database still has the old one-row-per-user `refresh_tokens_unique` constraint
/// (before migration 112), the insert does nothing and the user's single row is replaced, as
/// before. That keeps this build working on a database that has not applied 112 yet, such as
/// the shared dev DB, which is caught up by hand.
pub async fn store_refresh_session(
    pool: &sqlx::PgPool,
    user_id: i32,
    jti: &str,
) -> Result<(), sqlx::Error> {
    let created_at = Utc::now();
    let expires_at = created_at + ChronoDuration::days(30);

    sqlx::query!(
        "DELETE FROM refresh_tokens WHERE user_id = $1 AND expires_at < now()",
        user_id as i64
    )
    .execute(pool)
    .await?;

    let inserted = sqlx::query!(
        "INSERT INTO refresh_tokens (user_id, token_hash, created_at, expires_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING",
        user_id as i64,
        jti,
        created_at,
        expires_at
    )
    .execute(pool)
    .await?;

    if inserted.rows_affected() == 0 {
        sqlx::query!(
            "UPDATE refresh_tokens SET token_hash = $2, created_at = $3, expires_at = $4 WHERE user_id = $1",
            user_id as i64,
            jti,
            created_at,
            expires_at
        )
        .execute(pool)
        .await?;
    }

    Ok(())
}

pub async fn issue_token(
    pool: &sqlx::PgPool,
    user: &UserInfo,
    role: &str,
) -> Result<(String, String), ApiError> {
    let access_token = create_jwt(
        user.npub.clone(),
        user.id,
        role.to_string(),
        TokenType::Access,
        user.approval_status.clone(),
    )
    .map_err(|_| ApiError::TokenCreation("Failed to create access token".into()))?;

    let refresh_token = create_jwt(
        user.npub.clone(),
        user.id,
        role.to_string(),
        TokenType::Refresh,
        user.approval_status.clone(),
    )
    .map_err(|_| ApiError::TokenCreation("Failed to create refresh token".into()))?;

    let jti = extract_jti(&refresh_token)
        .await
        .ok_or_else(|| ApiError::TokenCreation("Failed to extract JTI".into()))?;

    store_refresh_session(pool, user.id, &jti).await?;

    // Login-activity stamp, used by the inactive-account cleanup tool. Best-effort:
    // a failure here must not fail an otherwise successful login (§7.1) -- matches
    // lawyer_auth.rs::promote_user's log-and-continue on create_room_for_user.
    if let Err(e) = sqlx::query!(
        "UPDATE users SET last_login_at = NOW() WHERE id = $1",
        user.id
    )
    .execute(pool)
    .await
    {
        tracing::warn!(user_id = user.id, error = %e, "failed to stamp last_login_at");
    }

    Ok((access_token, refresh_token))
}

/// Builds the refresh token cookie
pub fn build_refresh_cookie(refresh_token: String, refresh_cookie_name: &str) -> Cookie<'static> {
    Cookie::build(refresh_cookie_name.to_owned(), refresh_token)
        .path("/")
        .http_only(true)
        .same_site(SameSite::None)
        .secure(true)
        // Also `Partitioned` (CHIPS), but not from here: actix-web's vendored `cookie` crate
        // (0.16) has no builder method for it. Send the cookie through `set_refresh_cookie`,
        // which adds it (and retires the unpartitioned copy), never as a bare header.
        //
        // Why: inside another site's iframe (MoreInLaw - Offline's in-app browser), Android's WebView
        // drops a third-party cookie unless it is `Partitioned`, so every reload signed the user
        // out. Opened directly, nothing changes.
        .expires(OffsetDateTime::now_utc() + Duration::hours(24 * 30))
        .finish()
}

/// The phone app has no cookie jar, so it gets the refresh token in the login body too. The
/// cookie is still set, because the app's in-app pages are ordinary web sessions.
pub fn add_native_refresh_token(
    body: &mut serde_json::Value,
    client: LoginClient,
    cookie: Option<&Cookie<'_>>,
) {
    if let (LoginClient::Native, Some(c)) = (client, cookie) {
        body["refresh_token"] = serde_json::json!(c.value());
    }
}

/// The `Set-Cookie` values for a refresh cookie: first a clearing header for the *unpartitioned*
/// copy, then the real cookie, `Partitioned`.
///
/// Chrome keys a partitioned cookie separately from an unpartitioned one of the same name, so a
/// browser that signed in before cookies became `Partitioned` still holds the old copy, which
/// nothing else ever replaces or clears. It rides along on every request, ahead of the new one,
/// and a reload then presented a stale token and landed back on the login page. Clearing it here
/// retires it on the next login, refresh or logout. The order is load-bearing: a browser that
/// ignores `Partitioned` sees "clear, then set" for one cookie and keeps the new one.
pub fn refresh_cookie_set_cookie_values(cookie: &Cookie<'_>) -> [String; 2] {
    let legacy = Cookie::build(cookie.name().to_owned(), "")
        .path("/")
        .http_only(true)
        .same_site(SameSite::None)
        .secure(true)
        .max_age(Duration::seconds(0))
        .expires(OffsetDateTime::now_utc() - Duration::seconds(1))
        .finish();
    [legacy.to_string(), format!("{cookie}; Partitioned")]
}

/// Adds the refresh cookie headers from [`refresh_cookie_set_cookie_values`]. Uses `append_header`:
/// `insert_header` replaces, which would silently drop the clearing header.
pub fn set_refresh_cookie(response: &mut actix_web::HttpResponseBuilder, cookie: &Cookie<'_>) {
    for value in refresh_cookie_set_cookie_values(cookie) {
        response.append_header(("Set-Cookie", value));
    }
}

/// Every value the browser sent under `name`, in header order. Duplicates exist when a stale
/// unpartitioned copy sits beside a partitioned one; `HttpRequest::cookie` would return only the
/// first.
pub fn refresh_cookie_candidates(req: &HttpRequest, name: &str) -> Vec<String> {
    match req.cookies() {
        Ok(cookies) => cookies
            .iter()
            .filter(|c| c.name() == name)
            .map(|c| c.value().to_owned())
            .collect(),
        Err(_) => Vec::new(),
    }
}

#[cfg(test)]
mod role_tests {
    use super::*;

    #[test]
    fn the_hosts_refresh_cookie_keeps_its_name_for_both_the_context_key_and_the_role() {
        // The cookie name and the `X-Auth-Context` value are wire values browsers already hold; renaming
        // the role must not rename them.
        assert_eq!(
            refresh_cookie_name_for_role("super_admin"),
            "refresh_token_super_admin"
        );
        assert_eq!(
            refresh_cookie_name_for_role("host"),
            "refresh_token_super_admin"
        );
    }

    #[test]
    fn other_roles_keep_their_own_refresh_cookies() {
        assert_eq!(
            refresh_cookie_name_for_role("lawyer"),
            "refresh_token_lawyer"
        );
        assert_eq!(
            refresh_cookie_name_for_role("paralegal"),
            "refresh_token_paralegal"
        );
        assert_eq!(
            refresh_cookie_name_for_role("client"),
            "refresh_token_client"
        );
    }

    #[test]
    fn refresh_carries_session_roles_forward_and_refuses_the_retired_host_name() {
        for r in ["client", "lawyer", "paralegal", "host"] {
            assert!(is_session_role(r), "{r} must refresh");
        }
        assert!(!is_session_role("super_admin"));
    }
}

#[cfg(test)]
mod refresh_cookie_tests {
    use super::*;

    fn live_cookie() -> Cookie<'static> {
        build_refresh_cookie("tok".into(), "refresh_token_client")
    }

    #[test]
    fn a_refresh_cookie_is_sent_with_a_clearing_header_for_the_legacy_copy_first() {
        let values = refresh_cookie_set_cookie_values(&live_cookie());
        assert_eq!(values.len(), 2);

        let (legacy, live) = (&values[0], &values[1]);
        assert!(legacy.starts_with("refresh_token_client=;"), "{legacy}");
        assert!(legacy.contains("Max-Age=0"), "{legacy}");
        assert!(!legacy.contains("Partitioned"), "{legacy}");

        assert!(live.starts_with("refresh_token_client=tok;"), "{live}");
        assert!(live.ends_with("; Partitioned"), "{live}");
    }

    #[actix_web::test]
    async fn every_same_name_cookie_is_a_refresh_candidate_in_header_order() {
        let req = actix_web::test::TestRequest::default()
            .insert_header((
                "Cookie",
                "a=1; refresh_token_client=old; refresh_token_client=new; refresh_token_lawyer=x",
            ))
            .to_http_request();
        assert_eq!(
            refresh_cookie_candidates(&req, "refresh_token_client"),
            vec!["old".to_string(), "new".to_string()]
        );
        assert!(refresh_cookie_candidates(&req, "refresh_token_paralegal").is_empty());
    }
}

#[cfg(test)]
mod server_tag_tests {
    use super::*;

    const ORIGIN: &str = "https://morein.ph";

    fn event_with(tags: Vec<Vec<&str>>) -> NostrEventPayload {
        NostrEventPayload {
            kind: 42069,
            created_at: 1_700_000_000,
            tags: tags
                .into_iter()
                .map(|t| t.into_iter().map(String::from).collect())
                .collect(),
            content: "challenge".into(),
            pubkey: "00".repeat(32),
        }
    }

    fn server(origin: &str) -> NostrEventPayload {
        event_with(vec![vec!["server", origin]])
    }

    fn code_of(err: ApiError) -> &'static str {
        match err {
            ApiError::Coded { code, .. } => code,
            other => panic!("expected a coded error, got {other:?}"),
        }
    }

    #[test]
    fn login_accepts_matching_server_tag() {
        assert!(check_server_tag(&server(ORIGIN), Some(ORIGIN), false).is_ok());
        assert!(check_server_tag(&server(ORIGIN), Some(ORIGIN), true).is_ok());
    }

    #[test]
    fn login_rejects_mismatched_server_tag_when_required() {
        let err = check_server_tag(&server("https://evil.example"), Some(ORIGIN), true)
            .expect_err("another organization's origin must be refused");
        assert_eq!(code_of(err), "SERVER_MISMATCH");
    }

    #[test]
    fn nothing_is_checked_while_enforcement_is_off() {
        assert!(check_server_tag(&server("https://evil.example"), Some(ORIGIN), false).is_ok());
        assert!(check_server_tag(&event_with(vec![]), Some(ORIGIN), false).is_ok());
        assert!(check_server_tag(&server(ORIGIN), Some("not a url"), false).is_ok());
    }

    #[test]
    fn login_rejects_missing_server_tag_when_required() {
        let err = check_server_tag(&event_with(vec![]), Some(ORIGIN), true)
            .expect_err("a required tag must be present");
        assert_eq!(code_of(err), "SERVER_MISMATCH");
    }

    #[test]
    fn origins_compare_by_scheme_host_and_port_not_by_url() {
        for same in [
            "https://morein.ph/",
            "https://morein.ph/some/path?q=1",
            "https://MOREIN.PH",
            "https://morein.ph:443",
        ] {
            assert!(
                check_server_tag(&server(same), Some(ORIGIN), true).is_ok(),
                "{same} is the same origin"
            );
        }
        for other in [
            "http://morein.ph",
            "https://morein.ph:8443",
            "https://www.morein.ph",
            "https://morein.ph.evil.example",
            "not a url",
            "",
        ] {
            assert!(
                check_server_tag(&server(other), Some(ORIGIN), true).is_err(),
                "{other:?} is not this origin"
            );
        }
    }

    #[test]
    fn only_http_and_https_count_as_an_origin() {
        assert_eq!(
            origin_of("http://morein.ph"),
            Some("http://morein.ph".into())
        );
        assert_eq!(
            origin_of("https://morein.ph"),
            Some("https://morein.ph".into())
        );
        for other in [
            "ws://morein.ph",
            "wss://morein.ph",
            "ftp://morein.ph",
            "file:///etc",
        ] {
            assert_eq!(origin_of(other), None, "{other}");
        }
        assert!(check_server_tag(&server("wss://morein.ph"), Some(ORIGIN), true).is_err());
    }

    #[test]
    fn a_configured_origin_with_a_trailing_slash_or_path_still_matches() {
        assert!(check_server_tag(&server(ORIGIN), Some("https://morein.ph/"), true).is_ok());
    }

    #[test]
    fn every_server_tag_must_match_not_just_the_first() {
        let ev = event_with(vec![
            vec!["server", ORIGIN],
            vec!["server", "https://evil.example"],
        ]);
        assert!(check_server_tag(&ev, Some(ORIGIN), true).is_err());
    }

    #[test]
    fn other_tags_and_a_bare_server_tag_are_not_a_server_claim() {
        let ev = event_with(vec![vec!["p", "abc"], vec!["server"]]);
        assert!(check_server_tag(&ev, Some(ORIGIN), true).is_err());
    }

    #[test]
    fn enforcement_fails_closed_when_this_instance_has_no_origin_configured() {
        assert!(check_server_tag(&server("https://evil.example"), None, true).is_err());
        assert!(check_server_tag(&event_with(vec![]), None, true).is_err());
    }

    #[test]
    fn a_bad_origin_cannot_stop_the_boot_while_enforcement_is_off() {
        assert!(validate_server_policy(Some("https://<host-domain>"), false).is_ok());
        assert!(validate_server_policy(Some("not a url"), false).is_ok());
        assert!(validate_server_policy(None, false).is_ok());
    }

    #[test]
    fn enforcement_needs_an_origin_publish_registration_would_accept() {
        assert!(validate_server_policy(Some(ORIGIN), true).is_ok());
        for bad in [
            None,
            Some("not a url"),
            Some("wss://morein.ph"),
            Some("http://morein.ph"),
            Some("https://morein.ph/"),
            Some("https://morein.ph/backend"),
            Some("https://MOREIN.ph"),
        ] {
            assert!(validate_server_policy(bad, true).is_err(), "{bad:?}");
        }
    }

    fn signed_login(tags: Vec<Tag>) -> (NostrEventPayload, String) {
        let keys = Keys::generate();
        let ev = EventBuilder::new(Kind::Custom(42069), "challenge")
            .tags(tags)
            .sign_with_keys(&keys)
            .expect("event signs");
        let payload = NostrEventPayload {
            kind: 42069,
            created_at: ev.created_at.as_secs(),
            tags: ev.tags.iter().map(|t| t.as_slice().to_vec()).collect(),
            content: ev.content.clone(),
            pubkey: ev.pubkey.to_string(),
        };
        (payload, ev.sig.to_string())
    }

    fn server_tag(origin: &str) -> Tag {
        Tag::parse(["server", origin]).unwrap()
    }

    #[test]
    fn a_forged_signature_is_refused_as_invalid_before_the_tag_is_read() {
        let (event, _) = signed_login(vec![server_tag("https://evil.example")]);
        let err = verify_login_event(&event, &"00".repeat(64), Some(ORIGIN), true)
            .expect_err("a forged signature must be refused");
        assert!(matches!(err, ApiError::InvalidSignature(_)), "{err:?}");
    }

    #[test]
    fn a_validly_signed_login_for_another_organization_is_a_server_mismatch() {
        let (event, sig) = signed_login(vec![server_tag("https://evil.example")]);
        let err = verify_login_event(&event, &sig, Some(ORIGIN), true)
            .expect_err("another organization's login must be refused");
        assert_eq!(code_of(err), "SERVER_MISMATCH");
    }

    #[test]
    fn a_validly_signed_login_for_this_organization_passes() {
        let (event, sig) = signed_login(vec![server_tag(ORIGIN)]);
        assert!(verify_login_event(&event, &sig, Some(ORIGIN), true).is_ok());
    }

    #[test]
    fn the_enforcement_switch_is_off_unless_asked_for_by_name() {
        for off in [None, Some(""), Some("false"), Some("0"), Some("yes")] {
            assert!(!parse_login_require_server_tag(off), "{off:?}");
        }
        for on in [Some("true"), Some("TRUE"), Some(" 1 ")] {
            assert!(parse_login_require_server_tag(on), "{on:?}");
        }
    }

    #[test]
    fn a_server_mismatch_is_403_so_the_client_does_not_refresh_and_retry() {
        let err =
            check_server_tag(&server("https://evil.example"), Some(ORIGIN), true).unwrap_err();
        assert!(
            matches!(err, ApiError::Coded { status, code: "SERVER_MISMATCH", .. } if status == StatusCode::FORBIDDEN),
            "{err:?}"
        );
    }

    #[test]
    fn only_unset_true_1_false_0_are_recognised_values_of_the_switch() {
        for ok in [
            None,
            Some(""),
            Some("true"),
            Some(" TRUE "),
            Some("1"),
            Some("false"),
            Some("0"),
        ] {
            assert!(!unrecognised_server_tag_switch(ok), "{ok:?}");
        }
        for bad in [Some("yes"), Some("on"), Some("ture")] {
            assert!(unrecognised_server_tag_switch(bad), "{bad:?}");
        }
    }
}

#[cfg(test)]
mod npub_binding_tests {
    use super::*;
    use crate::components::structs::auth::ChallengeStore;

    fn login_signed_by(keys: &Keys, claimed_npub: &str) -> (ChallengeStore, VerifyLoginRequest) {
        let ev = EventBuilder::new(Kind::Custom(42069), "challenge")
            .sign_with_keys(keys)
            .expect("event signs");
        let store = ChallengeStore::new();
        store
            .challenges
            .lock()
            .unwrap()
            .insert(claimed_npub.to_string(), "challenge".to_string());
        let form = VerifyLoginRequest {
            npub: claimed_npub.to_string(),
            signature: ev.sig.to_string(),
            event: NostrEventPayload {
                kind: 42069,
                created_at: ev.created_at.as_secs(),
                tags: vec![],
                content: ev.content.clone(),
                pubkey: ev.pubkey.to_string(),
            },
            client: Default::default(),
            register_if_new: false,
        };
        (store, form)
    }

    #[tokio::test]
    async fn login_rejects_pubkey_not_matching_npub() {
        let victim = Keys::generate();
        let attacker = Keys::generate();
        let (store, form) = login_signed_by(&attacker, &victim.public_key().to_bech32().unwrap());
        let err = verify_challenge(&store, &form)
            .await
            .expect_err("a login signed by another key must not pass as the claimed npub");
        assert!(matches!(err, ApiError::InvalidSignature(_)), "{err:?}");
    }

    #[tokio::test]
    async fn login_accepts_pubkey_matching_npub() {
        let user = Keys::generate();
        let (store, form) = login_signed_by(&user, &user.public_key().to_bech32().unwrap());
        assert!(verify_challenge(&store, &form).await.is_ok());
    }

    #[tokio::test]
    async fn login_rejects_unparseable_npub() {
        let user = Keys::generate();
        let (store, form) = login_signed_by(&user, "not-an-npub");
        let err = verify_challenge(&store, &form)
            .await
            .expect_err("an npub that does not parse cannot be matched to a signer");
        assert!(matches!(err, ApiError::InvalidSignature(_)), "{err:?}");
    }

    fn signup_for(npub: &str) -> SignupRequest {
        SignupRequest {
            npub: npub.to_string(),
            is_lawyer: true,
            profile_pic_url: None,
            live_check_photo: None,
            login: None,
        }
    }

    #[test]
    fn only_creating_an_account_or_becoming_a_lawyer_needs_proof() {
        assert!(signup_needs_proof(None, true));
        assert!(signup_needs_proof(None, false));
        assert!(signup_needs_proof(Some("client"), true));
        assert!(!signup_needs_proof(Some("client"), false));
        assert!(!signup_needs_proof(Some("lawyer"), true));
        assert!(!signup_needs_proof(Some("lawyer"), false));
        assert!(!signup_needs_proof(Some("paralegal"), true));
        assert!(!signup_needs_proof(Some("host"), true));
    }

    #[tokio::test]
    async fn a_valid_signup_proof_passes() {
        let user = Keys::generate();
        let npub = user.public_key().to_bech32().unwrap();
        let (store, login) = login_signed_by(&user, &npub);
        assert!(check_signup_proof(&store, &signup_for(&npub), &login)
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn a_signup_proof_for_another_key_is_refused() {
        let victim = Keys::generate();
        let attacker = Keys::generate();
        let (store, login) =
            login_signed_by(&attacker, &attacker.public_key().to_bech32().unwrap());
        let err = check_signup_proof(
            &store,
            &signup_for(&victim.public_key().to_bech32().unwrap()),
            &login,
        )
        .await
        .expect_err("the attacker's own proof must not register the victim's key");
        assert!(matches!(err, ApiError::InvalidSignature(_)), "{err:?}");
    }

    #[tokio::test]
    async fn a_signup_proof_spelled_as_hex_still_matches_the_npub() {
        let user = Keys::generate();
        let hex = user.public_key().to_hex();
        let (store, login) = login_signed_by(&user, &hex);
        let npub = user.public_key().to_bech32().unwrap();
        assert!(check_signup_proof(&store, &signup_for(&npub), &login)
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn a_signup_proof_for_the_wrong_challenge_is_refused() {
        let user = Keys::generate();
        let npub = user.public_key().to_bech32().unwrap();
        let (store, login) = login_signed_by(&user, &npub);
        store
            .challenges
            .lock()
            .unwrap()
            .insert(npub.clone(), "a different challenge".to_string());
        let err = check_signup_proof(&store, &signup_for(&npub), &login)
            .await
            .expect_err("a proof for another challenge must not pass");
        assert!(matches!(err, ApiError::ChallengeMismatch(_)), "{err:?}");
    }

    #[tokio::test]
    async fn a_signup_proof_is_single_use() {
        let user = Keys::generate();
        let npub = user.public_key().to_bech32().unwrap();
        let (store, login) = login_signed_by(&user, &npub);
        assert!(check_signup_proof(&store, &signup_for(&npub), &login)
            .await
            .is_ok());
        let err = check_signup_proof(&store, &signup_for(&npub), &login)
            .await
            .expect_err("a replayed proof must not pass");
        assert!(matches!(err, ApiError::ChallengeNotFound(_)), "{err:?}");
    }

    #[tokio::test]
    async fn a_refused_login_still_uses_up_the_challenge() {
        let victim = Keys::generate();
        let attacker = Keys::generate();
        let npub = victim.public_key().to_bech32().unwrap();
        let (store, form) = login_signed_by(&attacker, &npub);
        let _ = verify_challenge(&store, &form).await;
        assert!(!store.challenges.lock().unwrap().contains_key(&npub));
    }
}

#[cfg(test)]
mod native_client_tests {
    use super::*;

    #[test]
    fn login_client_is_web_unless_native_and_refuses_anything_else() {
        use serde_json::json;
        let parse = |v| serde_json::from_value::<LoginClient>(v);
        assert_eq!(parse(json!("web")).unwrap(), LoginClient::Web);
        assert_eq!(parse(json!("native")).unwrap(), LoginClient::Native);
        for bad in [json!("Native"), json!("ios"), json!(""), json!(1)] {
            assert!(parse(bad.clone()).is_err(), "{bad}");
        }
        let req: VerifyLoginRequest = serde_json::from_value(json!({
            "npub": "n", "signature": "s",
            "event": {"kind": 1, "created_at": 0, "tags": [], "content": "c", "pubkey": "p"}
        }))
        .unwrap();
        assert_eq!(req.client, LoginClient::Web);
    }

    #[test]
    fn the_refresh_token_goes_in_the_body_only_for_a_native_login_with_a_session() {
        let cookie = build_refresh_cookie("tok".into(), "refresh_token_client");
        let mut body = serde_json::json!({});
        add_native_refresh_token(&mut body, LoginClient::Web, Some(&cookie));
        assert!(body.get("refresh_token").is_none());
        add_native_refresh_token(&mut body, LoginClient::Native, None);
        assert!(body.get("refresh_token").is_none());
        add_native_refresh_token(&mut body, LoginClient::Native, Some(&cookie));
        assert_eq!(body["refresh_token"], "tok");
    }

    #[test]
    fn an_empty_refresh_body_uses_the_cookie_and_a_broken_one_is_a_400() {
        for cookie_path in [&b""[..], b"  ", b"{}"] {
            assert_eq!(refresh_token_from_body(cookie_path).unwrap(), None);
        }
        assert_eq!(
            refresh_token_from_body(br#"{"refresh_token":"abc"}"#)
                .unwrap()
                .as_deref(),
            Some("abc")
        );
        for bad in [
            &b"{not json"[..],
            br#"{"refresh_token":5}"#,
            br#"{"refresh_token":""}"#,
            b"[]",
        ] {
            let err = refresh_token_from_body(bad).unwrap_err();
            assert!(
                matches!(err, ApiError::Coded { code: "INVALID_REFRESH_BODY", status, .. } if status == StatusCode::BAD_REQUEST),
                "{err:?}"
            );
        }
    }
}
