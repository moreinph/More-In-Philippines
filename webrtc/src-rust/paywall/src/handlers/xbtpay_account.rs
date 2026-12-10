//! Lets an approved lawyer make their XBTPay login from the "Wallet" tab with "Create my XBTPay
//! account", then set their own password through XBTPay's link. If it fails, the box shows that
//! XBTPay is unreachable or busy, or that the email already has an account. This runs when a
//! lawyer opens the Wallet tab or presses the button.

use actix_web::{get, post, web, HttpRequest, HttpResponse, ResponseError};
use serde_json::json;
use sqlx::Row;

use crate::config::{Config, InviteDelivery};
use crate::database::Database;
use crate::services::btcpay::create_xbtpay_user;

/// Read live, not from the token: a token minted before approval (or before a rejection) still
/// says what it said then.
const APPROVED_LAWYER_SQL: &str = "SELECT EXISTS (
    SELECT 1 FROM users u JOIN account_approval a ON a.user_id = u.id
     WHERE u.id = $1 AND u.role = 'lawyer' AND a.approval_status = 'approved'
) AS approved";

const CREATED_AT_TEXT: &str =
    r#"to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')"#;

/// Never overwrites: two tabs pressing at once can both reach XBTPay (with different emails both
/// succeed there), and the first saved login is the one the lawyer keeps.
const INSERT_ACCOUNT_SQL: &str = r#"INSERT INTO lawyer_xbtpay_accounts (lawyer_id, email, xbtpay_user_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (lawyer_id) DO NOTHING
     RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at"#;

/// The address the lawyer typed, trimmed, if it could be one. XBTPay checks it again; this only
/// spares it obvious typos. Case is kept: XBTPay matches emails without regard to case.
pub(crate) fn normalize_email(raw: &str) -> Option<String> {
    let email = raw.trim();
    if email.is_empty() || email.len() > 254 || email.chars().any(char::is_whitespace) {
        return None;
    }
    let (local, domain) = email.split_once('@')?;
    let domain_ok = !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.');
    (!local.is_empty() && domain_ok).then(|| email.to_string())
}

fn error_response(status: u16, code: &str, message: &str) -> HttpResponse {
    let status = actix_web::http::StatusCode::from_u16(status)
        .unwrap_or(actix_web::http::StatusCode::INTERNAL_SERVER_ERROR);
    HttpResponse::build(status).json(json!({ "error": message, "code": code, "details": {} }))
}

fn created_response(
    email: &str,
    created_at: Option<&str>,
    delivery: InviteDelivery,
    invitation_url: Option<&str>,
) -> HttpResponse {
    let mut body = json!({ "email": email, "created_at": created_at });
    if let (InviteDelivery::Screen, Some(url)) = (delivery, invitation_url) {
        body["invitation_url"] = json!(url);
    }
    HttpResponse::Created().json(body)
}

fn db_error(e: sqlx::Error) -> HttpResponse {
    tracing::error!(error = %e, "xbtpay-account database error");
    error_response(500, "DB_ERROR", "Something went wrong. Try again.")
}

pub(crate) async fn is_approved_lawyer(db: &Database, user_id: i32) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar::<_, bool>(APPROVED_LAWYER_SQL)
        .bind(user_id)
        .fetch_one(&db.pool)
        .await
}

async fn saved_account(
    db: &Database,
    user_id: i32,
) -> Result<Option<(String, String)>, sqlx::Error> {
    let sql = format!(
        "SELECT email, {CREATED_AT_TEXT} AS created_at FROM lawyer_xbtpay_accounts WHERE lawyer_id = $1"
    );
    let row = sqlx::query(&sql)
        .bind(user_id)
        .fetch_optional(&db.pool)
        .await?;
    Ok(row.map(|r| (r.get("email"), r.get("created_at"))))
}

fn feature_available(config: &Config) -> bool {
    config.xbtpay_url.is_some() && config.xbtpay_create_user_key.is_some()
}

/// What the Wallet tab's XBTPay account box shows: hidden, the button, or the saved login.
#[get("/xbtpay-account")]
pub async fn get_xbtpay_account(
    req: HttpRequest,
    config: web::Data<Config>,
    db: web::Data<Database>,
) -> HttpResponse {
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let approved = match is_approved_lawyer(&db, claims.user_id).await {
        Ok(a) => a,
        Err(e) => return db_error(e),
    };
    let account = match saved_account(&db, claims.user_id).await {
        Ok(a) => a,
        Err(e) => return db_error(e),
    };
    HttpResponse::Ok().json(json!({
        "available": feature_available(&config),
        "approved": approved,
        "account": account.map(|(email, created_at)| json!({ "email": email, "created_at": created_at })),
    }))
}

type Refusal = (u16, &'static str, &'static str);

const ALREADY_MADE: Refusal = (
    409,
    "XBTPAY_ACCOUNT_EXISTS",
    "You already made your XBTPay account.",
);

/// Every refusal that can be decided before XBTPay is called, in the order the lawyer should
/// hear them; Ok is the email to send.
fn precheck(
    available: bool,
    approved: bool,
    has_account: bool,
    raw_email: &str,
) -> Result<String, Refusal> {
    if !available {
        return Err((
            503,
            "XBTPAY_ACCOUNT_UNAVAILABLE",
            "Making XBTPay accounts isn't set up on this server.",
        ));
    }
    if !approved {
        return Err((
            403,
            "NOT_APPROVED_LAWYER",
            "You can make your XBTPay account once your lawyer application is approved.",
        ));
    }
    if has_account {
        return Err(ALREADY_MADE);
    }
    normalize_email(raw_email).ok_or((400, "INVALID_EMAIL", "Enter a valid email address."))
}

/// What happened to our record after XBTPay made the user.
enum Saved {
    Row(String),
    AlreadyHad,
    Failed,
}

/// XBTPay already has the user here, so a failed save still answers "made" with the link:
/// withholding it would strand the lawyer, since a server without email can't send a reset.
fn after_create(
    saved: Saved,
    email: &str,
    delivery: InviteDelivery,
    invitation_url: Option<&str>,
) -> HttpResponse {
    match saved {
        Saved::Row(created_at) => {
            created_response(email, Some(&created_at), delivery, invitation_url)
        }
        Saved::Failed => created_response(email, None, delivery, invitation_url),
        Saved::AlreadyHad => error_response(ALREADY_MADE.0, ALREADY_MADE.1, ALREADY_MADE.2),
    }
}

/// "Create my XBTPay account": makes the lawyer's XBTPay user without a password and records it.
/// The set-password link is returned only in screen mode and is never stored or logged.
#[post("/xbtpay-account")]
pub async fn create_xbtpay_account(
    req: HttpRequest,
    config: web::Data<Config>,
    db: web::Data<Database>,
    body: web::Json<serde_json::Value>,
) -> HttpResponse {
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let (approved, has_account) = if feature_available(&config) {
        let approved = match is_approved_lawyer(&db, claims.user_id).await {
            Ok(a) => a,
            Err(e) => return db_error(e),
        };
        let has_account = match saved_account(&db, claims.user_id).await {
            Ok(a) => a.is_some(),
            Err(e) => return db_error(e),
        };
        (approved, has_account)
    } else {
        (false, false)
    };
    let raw_email = body.get("email").and_then(|v| v.as_str()).unwrap_or("");
    let email = match precheck(feature_available(&config), approved, has_account, raw_email) {
        Ok(email) => email,
        Err((status, code, message)) => return error_response(status, code, message),
    };
    let (Some(base_url), Some(key)) = (&config.xbtpay_url, &config.xbtpay_create_user_key) else {
        return error_response(
            503,
            "XBTPAY_ACCOUNT_UNAVAILABLE",
            "Making XBTPay accounts isn't set up on this server.",
        );
    };

    let delivery = config.xbtpay_invite_delivery;
    let user = match create_xbtpay_user(
        &config.http_client,
        base_url,
        key,
        &email,
        delivery == InviteDelivery::Email,
    )
    .await
    {
        Ok(u) => u,
        Err(e) => {
            tracing::info!(
                lawyer_id = claims.user_id,
                code = e.code,
                "xbtpay account not created"
            );
            return error_response(e.status, e.code, &e.message);
        }
    };

    let saved = match sqlx::query_scalar::<_, String>(INSERT_ACCOUNT_SQL)
        .bind(claims.user_id)
        .bind(&email)
        .bind(&user.id)
        .fetch_optional(&db.pool)
        .await
    {
        Ok(Some(created_at)) => {
            tracing::info!(lawyer_id = claims.user_id, "xbtpay account created");
            Saved::Row(created_at)
        }
        Ok(None) => {
            // The XBTPay id is not secret; the operator needs it to delete the spare user.
            tracing::warn!(
                lawyer_id = claims.user_id,
                xbtpay_user_id = %user.id,
                "spare xbtpay user: the lawyer already had a saved account"
            );
            Saved::AlreadyHad
        }
        Err(e) => {
            tracing::error!(
                lawyer_id = claims.user_id,
                xbtpay_user_id = %user.id,
                error = %e,
                "xbtpay user made but not saved"
            );
            Saved::Failed
        }
    };
    after_create(saved, &email, delivery, user.invitation_url.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::body::to_bytes;
    use actix_web::http::StatusCode;

    async fn body_of(resp: HttpResponse) -> serde_json::Value {
        serde_json::from_slice(&to_bytes(resp.into_body()).await.unwrap()).unwrap()
    }

    #[test]
    fn normalize_email_trims() {
        assert_eq!(normalize_email("  a@b.co "), Some("a@b.co".to_string()));
    }

    #[test]
    fn normalize_email_rejects() {
        for bad in ["", "ab.co", "a@b", "a b@c.co", "a@@b.co", "@b.co", "a@.co"] {
            assert_eq!(normalize_email(bad), None, "{bad}");
        }
    }

    #[test]
    fn approval_sql_reads_the_live_view() {
        for part in ["account_approval", "'approved'", "role = 'lawyer'"] {
            assert!(APPROVED_LAWYER_SQL.contains(part), "missing {part}");
        }
    }

    #[test]
    fn insert_sql_never_overwrites() {
        assert!(INSERT_ACCOUNT_SQL.contains("ON CONFLICT (lawyer_id) DO NOTHING"));
        assert!(!INSERT_ACCOUNT_SQL.contains("DO UPDATE"));
    }

    #[actix_web::test]
    async fn screen_reply_carries_link() {
        let resp = created_response(
            "a@b.co",
            Some("2026-11-25T10:00:00Z"),
            InviteDelivery::Screen,
            Some("http://x/inv"),
        );
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(body_of(resp).await["invitation_url"], "http://x/inv");
    }

    #[actix_web::test]
    async fn email_reply_has_no_link() {
        let resp = created_response(
            "a@b.co",
            Some("2026-11-25T10:00:00Z"),
            InviteDelivery::Email,
            Some("http://x/inv"),
        );
        assert_eq!(resp.status(), StatusCode::CREATED);
        let body = body_of(resp).await;
        assert!(body.get("invitation_url").is_none());
        assert_eq!(body["email"], "a@b.co");
    }

    #[test]
    fn precheck_runs_in_order() {
        let code = |r: Result<String, Refusal>| r.unwrap_err().1;
        assert_eq!(
            code(precheck(false, false, true, "")),
            "XBTPAY_ACCOUNT_UNAVAILABLE"
        );
        assert_eq!(code(precheck(true, false, true, "")), "NOT_APPROVED_LAWYER");
        assert_eq!(
            code(precheck(true, true, true, "")),
            "XBTPAY_ACCOUNT_EXISTS"
        );
        assert_eq!(code(precheck(true, true, false, "nope")), "INVALID_EMAIL");
        assert_eq!(precheck(true, true, false, " a@b.co ").unwrap(), "a@b.co");
    }

    #[actix_web::test]
    async fn saved_account_answers_created() {
        let resp = after_create(
            Saved::Row("2026-11-25T10:00:00Z".into()),
            "a@b.co",
            InviteDelivery::Screen,
            Some("http://x/inv"),
        );
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(body_of(resp).await["invitation_url"], "http://x/inv");
    }

    #[actix_web::test]
    async fn unsaved_account_still_gives_the_link() {
        // XBTPay has the user either way; withholding the link would strand a lawyer whose
        // server can't email a reset.
        let resp = after_create(
            Saved::Failed,
            "a@b.co",
            InviteDelivery::Screen,
            Some("http://x/inv"),
        );
        assert_eq!(resp.status(), StatusCode::CREATED);
        let body = body_of(resp).await;
        assert_eq!(body["invitation_url"], "http://x/inv");
        assert!(body["created_at"].is_null());
    }

    #[actix_web::test]
    async fn second_tab_gets_already_made() {
        let resp = after_create(
            Saved::AlreadyHad,
            "c@d.co",
            InviteDelivery::Screen,
            Some("http://x/inv"),
        );
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        let body = body_of(resp).await;
        assert_eq!(body["code"], "XBTPAY_ACCOUNT_EXISTS");
        assert!(body.get("invitation_url").is_none());
    }

    #[actix_web::test]
    async fn errors_are_coded() {
        let resp = error_response(409, "XBTPAY_EMAIL_TAKEN", "taken");
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        let body = body_of(resp).await;
        assert_eq!(body["code"], "XBTPAY_EMAIL_TAKEN");
        assert_eq!(body["error"], "taken");
        assert!(body["details"].is_object());
    }
}
