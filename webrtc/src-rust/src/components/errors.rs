//! Unified handler error type. See `.ngit/instructions/error-handling.md`
//! for the required `{ "error", "code", "details" }` response contract.

use actix_web::{http::StatusCode, HttpResponse, ResponseError};
use thiserror::Error;

use crate::components::services::bug_log;

/// Names the incident of an unexpected server fault. The same id is on the `[bug]` log line, so a
/// reporter's id finds that line in Cloud Logging.
pub const BUG_INCIDENT_HEADER: &str = "x-bug-incident";

#[derive(Debug, Error)]
pub enum ApiError {
    #[error("Database error")]
    Db(#[from] sqlx::Error),

    #[error("{0}")]
    Unauthorized(String),

    /// Nostr challenge-response login: no matching (or expired) challenge for this npub.
    #[error("{0}")]
    ChallengeNotFound(String),

    /// Nostr challenge-response login: challenge value did not match what was issued.
    #[error("{0}")]
    ChallengeMismatch(String),

    /// Nostr challenge-response login: signature failed verification against the pubkey.
    #[error("{0}")]
    InvalidSignature(String),

    #[error("{0}")]
    Forbidden(String),

    #[error("{0}")]
    NotFound(String),

    #[error("{0}")]
    BadRequest(String),

    #[error("{0}")]
    Conflict(String),

    #[error("{0}")]
    ConflictWithCode(String, &'static str),

    #[error("{0}")]
    Upstream(String),

    #[error("{0}")]
    Internal(String),

    /// A dependency the service needs to function (currently: Postgres) isn't reachable.
    /// Used by `/health` so Docker's healthcheck actually reflects backend readiness.
    #[error("{0}")]
    ServiceUnavailable(String),

    #[error("Not a super admin")]
    NotSuperAdmin,

    #[error("Token creation failed: {0}")]
    TokenCreation(String),

    /// Carries a bespoke machine-readable `code` alongside the status. The variants above
    /// derive their code from the variant name, which is fine for generic failures but too
    /// coarse when the frontend has to branch on *why* (e.g. a 409 that means "deactivate this
    /// account instead of deleting it" vs. any other conflict). Prefer the plain variants;
    /// reach for this only when a caller genuinely needs to distinguish the case.
    #[error("{message}")]
    Coded {
        status: StatusCode,
        code: &'static str,
        message: String,
    },

    /// Like `Coded`, plus a fixed `details.reason` slug saying which check failed. The reason
    /// is a static string so request input or internals can never reach the response.
    #[error("{message}")]
    CodedWithReason {
        status: StatusCode,
        code: &'static str,
        reason: &'static str,
        message: String,
    },

    /// Like `Coded`, plus a `details` object built from fixed slugs and the caller's own
    /// data (never request input or internals).
    #[error("{message}")]
    CodedWithDetails {
        status: StatusCode,
        code: &'static str,
        message: String,
        details: serde_json::Value,
    },
}

/// `WEB_LAWYER_SIGNUP` parsing: unset, empty, "true" or "1" is on; "false" or "0" is off.
pub fn parse_web_lawyer_signup(raw: Option<&str>) -> bool {
    !matches!(
        raw.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("false") | Some("0")
    )
}

/// Whether the old web-only lawyer signup endpoints are live. Read once.
pub fn web_lawyer_signup_enabled() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| parse_web_lawyer_signup(std::env::var("WEB_LAWYER_SIGNUP").ok().as_deref()))
}

/// Guard for the web-only signup endpoints: 410 `WEB_SIGNUP_RETIRED` when the switch is off.
pub fn ensure_web_lawyer_signup() -> Result<(), ApiError> {
    if web_lawyer_signup_enabled() {
        Ok(())
    } else {
        Err(ApiError::web_signup_retired())
    }
}

impl ApiError {
    /// 410 — the web lawyer signup is switched off (`WEB_LAWYER_SIGNUP`); VD does it now.
    pub fn web_signup_retired() -> Self {
        ApiError::Coded {
            status: StatusCode::GONE,
            code: "WEB_SIGNUP_RETIRED",
            message: "Lawyer verification now happens in the MoreInLaw app.".into(),
        }
    }

    /// 409 — the account has activity history, so it must be deactivated rather than deleted.
    pub fn account_has_history(message: impl Into<String>) -> Self {
        ApiError::Coded {
            status: StatusCode::CONFLICT,
            code: "ACCOUNT_HAS_HISTORY",
            message: message.into(),
        }
    }

    /// 403 — the account exists but has been deactivated by a Host.
    pub fn account_deactivated(message: impl Into<String>) -> Self {
        ApiError::Coded {
            status: StatusCode::FORBIDDEN,
            code: "ACCOUNT_DEACTIVATED",
            message: message.into(),
        }
    }

    /// 404 — the signature verified, but no account exists for this key. Unified login never
    /// auto-creates; the frontend turns this code into a "create an account" hand-off that
    /// carries the key the user already holds.
    ///
    /// 404 rather than 401 is safe here: the check runs *after* Schnorr verification, so the
    /// caller has already proven ownership of the key and can only enumerate themselves.
    pub fn user_not_found(message: impl Into<String>) -> Self {
        ApiError::Coded {
            status: StatusCode::NOT_FOUND,
            code: "USER_NOT_FOUND",
            message: message.into(),
        }
    }

    /// 403 — the account exists but does not hold the role it tried to sign in as. `code` is
    /// the role-specific slug the legacy endpoints already return (`NOT_TECH_ADMIN`,
    /// `NOT_PARALEGAL`, `REJECTED`), kept so their response bodies stay byte-identical.
    pub fn role_not_held(code: &'static str, message: impl Into<String>) -> Self {
        ApiError::Coded {
            status: StatusCode::FORBIDDEN,
            code,
            message: message.into(),
        }
    }

    /// 410 — the submission's file key was destroyed after the decision; its files can never
    /// be read again.
    pub fn evidence_destroyed() -> Self {
        ApiError::Coded {
            status: StatusCode::GONE,
            code: "EVIDENCE_DESTROYED",
            message: "This verification evidence has been destroyed.".into(),
        }
    }

    /// 410 — the submission was approved and its files released to the lawyer as the
    /// watermarked copy; reviewers keep only the hash.
    pub fn evidence_released() -> Self {
        ApiError::Coded {
            status: StatusCode::GONE,
            code: "EVIDENCE_RELEASED",
            message: "Approved evidence was released to the lawyer and is no longer viewable here."
                .into(),
        }
    }

    /// 404 — the approved lawyer's watermarked copy has not been produced (yet).
    pub fn watermark_not_ready() -> Self {
        ApiError::Coded {
            status: StatusCode::NOT_FOUND,
            code: "WATERMARK_NOT_READY",
            message: "The watermarked copy is not ready.".into(),
        }
    }

    /// 422 — the lawyer-verification manifest or its evidence failed a check; `reason` names which.
    pub fn manifest_invalid(reason: &'static str) -> Self {
        ApiError::CodedWithReason {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "MANIFEST_INVALID",
            reason,
            message: "The verification submission is not valid.".into(),
        }
    }

    /// 503 — evidence keys are not configured, so lawyer verification is off.
    pub fn verification_disabled() -> Self {
        ApiError::Coded {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "VERIFICATION_DISABLED",
            message: "Lawyer verification is not available.".into(),
        }
    }

    /// 409 — the caller is already an approved lawyer.
    pub fn already_verified() -> Self {
        ApiError::Coded {
            status: StatusCode::CONFLICT,
            code: "ALREADY_VERIFIED",
            message: "This account is already verified.".into(),
        }
    }

    /// 503 — `ROLL_NUMBER_HMAC_KEY` is unset, so roll numbers can't be matched or accounts linked.
    pub fn roll_linking_disabled() -> Self {
        ApiError::Coded {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "ROLL_LINKING_DISABLED",
            message: "Linking accounts by roll number is not configured.".into(),
        }
    }

    /// 409 — the key was replaced through "Change my key"; only the newer key signs in now.
    pub fn key_replaced() -> Self {
        ApiError::Coded {
            status: StatusCode::CONFLICT,
            code: "KEY_REPLACED",
            message: "This key was replaced by a newer one.".into(),
        }
    }

    /// 503 — `CLAIM_CODE_HMAC_KEY` is unset, so bulk lawyer accounts can't be created or claimed.
    pub fn claim_codes_disabled() -> Self {
        ApiError::Coded {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "CLAIM_CODES_DISABLED",
            message: "Claim codes for lawyer accounts are not configured.".into(),
        }
    }

    /// 403 — a revoked lawyer logging in as a lawyer; they may still take a client session.
    pub fn verification_revoked() -> Self {
        ApiError::Coded {
            status: StatusCode::FORBIDDEN,
            code: "VERIFICATION_REVOKED",
            message: "Your lawyer verification was revoked. Submit a new verification to use your lawyer account.".into(),
        }
    }

    /// 403 — the key was reported lost; it can never be verified again. `review` is where the
    /// review of the report stands (`pending`/`approved`/`declined`); `new_npub` is the key the
    /// account moved to, once it has.
    pub fn key_compromised(review: &'static str, new_npub: Option<String>) -> Self {
        let mut details = serde_json::json!({ "review": review });
        if let Some(n) = new_npub {
            details["new_npub"] = serde_json::Value::String(n);
        }
        ApiError::CodedWithDetails {
            status: StatusCode::FORBIDDEN,
            code: "KEY_COMPROMISED",
            message: "This key was reported lost. Verify again with a new key; your account can be linked to it.".into(),
            details,
        }
    }

    /// 409 — the manifest names a service key version the server no longer holds.
    pub fn service_key_stale() -> Self {
        ApiError::Coded {
            status: StatusCode::CONFLICT,
            code: "SERVICE_KEY_STALE",
            message: "The verification key has changed; fetch it again and resubmit.".into(),
        }
    }

    /// 409 — this signed manifest was already ingested.
    pub fn manifest_replayed() -> Self {
        ApiError::Coded {
            status: StatusCode::CONFLICT,
            code: "MANIFEST_REPLAYED",
            message: "This submission was already received.".into(),
        }
    }

    /// 409 — the lawyer already has a submission awaiting review.
    pub fn submission_pending() -> Self {
        ApiError::Coded {
            status: StatusCode::CONFLICT,
            code: "SUBMISSION_PENDING",
            message: "You already have a submission awaiting review.".into(),
        }
    }

    /// 404 — the blob exists in storage but has been lifecycle-withdrawn (AD-101 Phase 6).
    /// Distinct from a generic `NotFound` so the frontend can tell "gone forever" apart from
    /// "withdrawn, and the current user can self-service restore it" — see
    /// `AttachmentBubble.tsx`'s Restore button, which only renders for this code.
    pub fn attachment_withdrawn(message: impl Into<String>) -> Self {
        ApiError::Coded {
            status: StatusCode::NOT_FOUND,
            code: "ATTACHMENT_WITHDRAWN",
            message: message.into(),
        }
    }
}

impl ResponseError for ApiError {
    fn status_code(&self) -> StatusCode {
        match self {
            ApiError::Db(_) => StatusCode::INTERNAL_SERVER_ERROR,
            ApiError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
            ApiError::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            ApiError::ChallengeNotFound(_) => StatusCode::UNAUTHORIZED,
            ApiError::ChallengeMismatch(_) => StatusCode::UNAUTHORIZED,
            ApiError::InvalidSignature(_) => StatusCode::UNAUTHORIZED,
            ApiError::Forbidden(_) => StatusCode::FORBIDDEN,
            ApiError::NotSuperAdmin => StatusCode::FORBIDDEN,
            ApiError::NotFound(_) => StatusCode::NOT_FOUND,
            ApiError::BadRequest(_) => StatusCode::BAD_REQUEST,
            ApiError::Conflict(_) => StatusCode::CONFLICT,
            ApiError::ConflictWithCode(_, _) => StatusCode::CONFLICT,
            ApiError::Upstream(_) => StatusCode::BAD_GATEWAY,
            ApiError::TokenCreation(_) => StatusCode::INTERNAL_SERVER_ERROR,
            ApiError::ServiceUnavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
            ApiError::Coded { status, .. } => *status,
            ApiError::CodedWithReason { status, .. } => *status,
            ApiError::CodedWithDetails { status, .. } => *status,
        }
    }

    fn error_response(&self) -> HttpResponse {
        let code = match self {
            ApiError::Db(_) => "DB_ERROR",
            ApiError::Unauthorized(_) => "UNAUTHORIZED",
            ApiError::ChallengeNotFound(_) => "CHALLENGE_NOT_FOUND",
            ApiError::ChallengeMismatch(_) => "CHALLENGE_MISMATCH",
            ApiError::InvalidSignature(_) => "INVALID_SIGNATURE",
            ApiError::Forbidden(_) => "FORBIDDEN",
            ApiError::NotFound(_) => "NOT_FOUND",
            ApiError::BadRequest(_) => "INVALID_INPUT",
            ApiError::Conflict(_) => "CONFLICT",
            ApiError::ConflictWithCode(_, code) => code,
            ApiError::Upstream(_) => "UPSTREAM_ERROR",
            ApiError::Internal(_) => "INTERNAL_ERROR",
            ApiError::NotSuperAdmin => "NOT_SUPER_ADMIN",
            ApiError::TokenCreation(_) => "TOKEN_CREATION_FAILED",
            ApiError::ServiceUnavailable(_) => "SERVICE_UNAVAILABLE",
            ApiError::Coded { code, .. } => code,
            ApiError::CodedWithReason { code, .. } => code,
            ApiError::CodedWithDetails { code, .. } => code,
        };

        // Never leak raw DB/internal error text to the client — log it, return a generic message.
        // The "[bug]" prefix is what a Cloud Logging filter keys on to find unexpected server faults.
        let incident = self.bug_kind().map(|_| bug_log::new_incident());
        let message = match (self, &incident) {
            (ApiError::Db(e), Some(incident)) => {
                tracing::error!(err = ?e, incident = %incident, "[bug] database error");
                "Internal server error".to_string()
            }
            (ApiError::Internal(msg), Some(incident)) => {
                tracing::error!(msg = %msg, incident = %incident, "[bug] internal error");
                "Internal server error".to_string()
            }
            (ApiError::TokenCreation(msg), Some(incident)) => {
                tracing::error!(msg = %msg, incident = %incident, "[bug] token creation error");
                "Failed to create token".to_string()
            }
            (other, _) => other.to_string(),
        };

        let mut body = serde_json::json!({
            "error": message,
            "code": code,
        });
        if let ApiError::CodedWithReason { reason, .. } = self {
            body["details"] = serde_json::json!({ "reason": reason });
        }
        if let ApiError::CodedWithDetails { details, .. } = self {
            body["details"] = details.clone();
        }
        let mut response = HttpResponse::build(self.status_code());
        if let Some(incident) = incident {
            response.insert_header((BUG_INCIDENT_HEADER, incident));
        }
        response.json(body)
    }
}

impl ApiError {
    /// What kind of unexpected server fault this is, or `None` for an error the caller caused.
    pub fn bug_kind(&self) -> Option<&'static str> {
        match self {
            ApiError::Db(_) => Some("database error"),
            ApiError::Internal(_) => Some("internal error"),
            ApiError::TokenCreation(_) => Some("token creation error"),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Capture(Arc<Mutex<Vec<u8>>>);

    impl Write for Capture {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Capture {
        type Writer = Capture;
        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    fn logged_by(error: ApiError) -> String {
        let capture = Capture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_ansi(false)
            .finish();
        tracing::subscriber::with_default(subscriber, || {
            error.error_response();
        });
        let bytes = capture.0.lock().unwrap().clone();
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn unexpected_server_faults_carry_the_bug_tag() {
        assert!(logged_by(ApiError::Internal("x".into())).contains("[bug] internal error"));
        assert!(
            logged_by(ApiError::TokenCreation("x".into())).contains("[bug] token creation error")
        );
    }

    #[test]
    fn expected_client_errors_are_not_tagged() {
        assert!(!logged_by(ApiError::BadRequest("x".into())).contains("[bug]"));
        assert!(!logged_by(ApiError::NotFound("x".into())).contains("[bug]"));
    }

    #[test]
    fn a_bug_line_carries_its_incident() {
        let capture = Capture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_ansi(false)
            .finish();
        let response = tracing::subscriber::with_default(subscriber, || {
            ApiError::Internal("x".into()).error_response()
        });
        let incident = response
            .headers()
            .get(BUG_INCIDENT_HEADER)
            .expect("a server fault names its incident")
            .to_str()
            .unwrap()
            .to_string();
        let line = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
        assert!(line.contains(&format!("incident={incident}")), "{line}");
    }

    #[test]
    fn a_client_error_has_no_incident() {
        let response = ApiError::BadRequest("x".into()).error_response();
        assert!(response.headers().get(BUG_INCIDENT_HEADER).is_none());
    }

    #[test]
    fn only_the_three_server_faults_have_a_bug_kind() {
        assert_eq!(
            ApiError::Internal("x".into()).bug_kind(),
            Some("internal error")
        );
        assert_eq!(
            ApiError::TokenCreation("x".into()).bug_kind(),
            Some("token creation error")
        );
        assert_eq!(
            ApiError::Db(sqlx::Error::RowNotFound).bug_kind(),
            Some("database error")
        );
        assert_eq!(ApiError::NotFound("x".into()).bug_kind(), None);
    }
}

#[cfg(test)]
mod web_signup_flag_tests {
    use super::*;

    #[test]
    fn web_lawyer_signup_flag_parsing() {
        for on in [
            None,
            Some(""),
            Some("true"),
            Some("1"),
            Some("TRUE"),
            Some("yes"),
        ] {
            assert!(parse_web_lawyer_signup(on), "{on:?} should be on");
        }
        for off in [Some("false"), Some("0"), Some(" False ")] {
            assert!(!parse_web_lawyer_signup(off), "{off:?} should be off");
        }
    }

    #[test]
    fn retired_error_is_410_with_code() {
        let e = ApiError::web_signup_retired();
        assert_eq!(e.status_code(), StatusCode::GONE);
    }
}
