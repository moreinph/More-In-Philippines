//! The Host's "Lawyer accounts" section: create lawyer accounts in bulk, each with a one-time
//! claim code, then list, search, revoke, reissue and export them. Fails when claim codes are not
//! configured, a batch is full, or rows are rejected. This runs when the Host uploads a CSV,
//! pages the list or presses Revoke or Reissue; they would report "rows rejected", "codes
//! missing", or "the list won't load".

use std::collections::{HashMap, HashSet};

use actix_web::http::StatusCode;
use actix_web::{web, HttpResponse};
use chrono::{Duration, Utc};
use sqlx::{PgPool, Postgres, QueryBuilder};
use tracing::error;

use crate::components::errors::ApiError;
use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::claim_code;
use crate::components::structs::auth::Claims;
use crate::components::structs::lawyer_batches::{
    check_batch_capacity, parse_list_query, parse_reissue, validate_rows, AccountListItem,
    AccountPage, AddAccountsRequest, AddAccountsResponse, BatchList, BatchSummary,
    CreateBatchRequest, CreateBatchResponse, CreatedAccount, ListAccountsQuery, ListFilter,
    OutboxCounts, ReissueRequest, ReissueResponse, ReissueTarget, ReissuedAccount, SortKey,
    StatusFilter, MAX_NAME_LEN,
};

const DEFAULT_TTL_DAYS: i64 = 30;
const MAX_TTL_DAYS: i64 = 365;

const ALL_FILTERS: [(StatusFilter, &str); 7] = [
    (StatusFilter::Awaiting, "awaiting"),
    (StatusFilter::Claimed, "claimed"),
    (StatusFilter::Expired, "expired"),
    (StatusFilter::Revoked, "revoked"),
    (StatusFilter::RollConflict, "roll_conflict"),
    (StatusFilter::RollUnverified, "roll_unverified"),
    (StatusFilter::NameMismatch, "name_mismatch"),
];

/// Nothing writes 'expired': an awaiting code past its date is expired when read. `npub` is a
/// subquery, not a join, because `users` shares column names with the filter predicates.
const LIST_COLUMNS: &str = "id, batch_id, full_name, group_label, email, \
     CASE WHEN status = 'awaiting' AND code_expires_at <= now() THEN 'expired' ELSE status END AS status, \
     roll_conflict_at IS NOT NULL AS roll_conflict, roll_source, ibp_name_mismatch, \
     code_expires_at, claimed_at, created_at, \
     (SELECT u.npub FROM users u WHERE u.id = provisioned_lawyer_accounts.user_id) AS npub";

fn parse_ttl_days(raw: Option<&str>) -> i64 {
    raw.and_then(|v| v.trim().parse::<i64>().ok())
        .filter(|d| *d > 0)
        .map_or(DEFAULT_TTL_DAYS, |d| d.min(MAX_TTL_DAYS))
}

fn ttl_days() -> i64 {
    parse_ttl_days(std::env::var("CLAIM_CODE_TTL_DAYS").ok().as_deref())
}

/// `LIKE` prefix pattern for a name search, with the user's `%`, `_` and `\` matched literally.
fn like_prefix(prefix: &str) -> String {
    let mut out = String::with_capacity(prefix.len() + 1);
    for c in prefix.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// One CSV cell. Quoted when needed; a leading `= + - @` is prefixed with `'` so a spreadsheet
/// never runs a name as a formula.
fn csv_cell(value: &str) -> String {
    let v = if value.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{value}")
    } else {
        value.to_string()
    };
    if v.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", v.replace('"', "\"\""))
    } else {
        v
    }
}

/// SQL condition for one status filter, over `provisioned_lawyer_accounts` columns.
fn status_predicate(status: StatusFilter) -> &'static str {
    match status {
        StatusFilter::Awaiting => "(status = 'awaiting' AND code_expires_at > now())",
        StatusFilter::Claimed => "status = 'claimed'",
        StatusFilter::Expired => "(status = 'awaiting' AND code_expires_at <= now())",
        StatusFilter::Revoked => "status = 'revoked'",
        // Only conflicts still waiting on the Host; a later successful claim settles one.
        StatusFilter::RollConflict => "(roll_conflict_at IS NOT NULL AND status = 'awaiting')",
        StatusFilter::RollUnverified => "roll_source = 'typed'",
        StatusFilter::NameMismatch => "ibp_name_mismatch IS NOT NULL",
    }
}

/// Appends ` WHERE …` for a list or export; every value from the request is a bind.
fn push_filters(qb: &mut QueryBuilder<'_, Postgres>, f: &ListFilter) {
    let mut first = true;
    let mut next = |qb: &mut QueryBuilder<'_, Postgres>| {
        qb.push(if first { " WHERE " } else { " AND " });
        first = false;
    };
    if let Some(batch) = f.batch {
        next(qb);
        qb.push("batch_id = ").push_bind(batch);
    }
    if let Some(status) = f.status {
        next(qb);
        qb.push(status_predicate(status));
    }
    if let Some(group) = &f.group {
        next(qb);
        qb.push("group_label = ").push_bind(group.clone());
    }
    if let Some(prefix) = &f.name_prefix {
        next(qb);
        qb.push("lower(full_name) LIKE ")
            .push_bind(like_prefix(prefix));
    }
}

fn require_enabled() -> Result<(), ApiError> {
    if claim_code::enabled() {
        Ok(())
    } else {
        Err(ApiError::claim_codes_disabled())
    }
}

fn order_by(sort: SortKey) -> &'static str {
    match sort {
        SortKey::Name => "lower(full_name), id",
        SortKey::Created => "created_at DESC, id DESC",
    }
}

/// The only answers that carry codes; no browser or proxy may keep a copy.
fn codes_response<T: serde::Serialize>(body: &T) -> HttpResponse {
    HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(body)
}

fn db_err(context: &'static str) -> impl Fn(sqlx::Error) -> ApiError {
    move |e| {
        error!(error = ?e, "[LAWYER_BATCHES] {context}");
        ApiError::Db(e)
    }
}

async fn audit(
    pool: &PgPool,
    claims: &Claims,
    event_type: &str,
    message: &str,
    details: serde_json::Value,
) {
    log_event(
        pool,
        LogEventParams {
            category: "account_admin",
            event_type,
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message,
            details: Some(details),
        },
    )
    .await;
}

/// New codes with their HMACs. The key was checked by `require_enabled`, so a missing HMAC
/// means the key vanished mid-request; refuse rather than store a row nobody can claim.
fn new_codes(n: usize) -> Result<Vec<(String, String)>, ApiError> {
    (0..n)
        .map(|_| {
            let code = claim_code::generate();
            let hmac = claim_code::hmac_hex(&code).ok_or_else(ApiError::claim_codes_disabled)?;
            Ok((code, hmac))
        })
        .collect()
}

/// POST /api/host/lawyer_batches — start a batch the Host then fills in chunks.
pub async fn create_batch(
    claims: Claims,
    pool: web::Data<PgPool>,
    body: web::Json<CreateBatchRequest>,
) -> Result<HttpResponse, ApiError> {
    require_enabled()?;
    let label = body.label.split_whitespace().collect::<Vec<_>>().join(" ");
    if label.is_empty() || label.chars().count() > MAX_NAME_LEN {
        return Err(ApiError::Coded {
            status: StatusCode::BAD_REQUEST,
            code: "LABEL_REQUIRED",
            message: "Give the batch a name of at most 200 characters.".into(),
        });
    }
    let batch_id: i64 = sqlx::query_scalar(
        "INSERT INTO lawyer_account_batches (label, created_by_user_id) VALUES ($1, $2) RETURNING id",
    )
    .bind(&label)
    .bind(claims.user_id)
    .fetch_one(pool.get_ref())
    .await
    .map_err(db_err("failed to create batch"))?;

    audit(
        pool.get_ref(),
        &claims,
        "account_admin.lawyer_batch_created",
        "Lawyer account batch created",
        serde_json::json!({ "batch_id": batch_id }),
    )
    .await;
    Ok(HttpResponse::Ok().json(CreateBatchResponse { batch_id }))
}

/// POST /api/host/lawyer_batches/{id}/accounts — one chunk of at most 1,000 rows. The codes in
/// the answer are the only copy; the browser puts them in the ZIP.
pub async fn add_accounts(
    claims: Claims,
    pool: web::Data<PgPool>,
    path: web::Path<i64>,
    body: web::Json<AddAccountsRequest>,
) -> Result<HttpResponse, ApiError> {
    require_enabled()?;
    let batch_id = path.into_inner();
    let (valid, rejected) = validate_rows(&body.rows)?;

    let mut tx = pool.begin().await.map_err(db_err("failed to begin"))?;
    // Locking the batch row serialises chunks, so two at once can't both pass the 10,000 check.
    let found: Option<i64> =
        sqlx::query_scalar("SELECT id FROM lawyer_account_batches WHERE id = $1 FOR UPDATE")
            .bind(batch_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db_err("failed to lock batch"))?;
    if found.is_none() {
        return Err(ApiError::Coded {
            status: StatusCode::NOT_FOUND,
            code: "BATCH_NOT_FOUND",
            message: "That batch does not exist.".into(),
        });
    }
    let existing: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM provisioned_lawyer_accounts WHERE batch_id = $1")
            .bind(batch_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db_err("failed to count batch"))?;
    check_batch_capacity(existing, valid.len())?;

    let codes = new_codes(valid.len())?;
    let expires_at = Utc::now() + Duration::days(ttl_days());
    let names: Vec<&str> = valid.iter().map(|v| v.full_name.as_str()).collect();
    let groups: Vec<Option<&str>> = valid.iter().map(|v| v.group.as_deref()).collect();
    let emails: Vec<Option<&str>> = valid.iter().map(|v| v.email.as_deref()).collect();
    let hmacs: Vec<&str> = codes.iter().map(|(_, h)| h.as_str()).collect();

    // RETURNING order isn't guaranteed for INSERT … SELECT, so rows are matched back by HMAC.
    let inserted: Vec<(i64, String)> = sqlx::query_as(
        "INSERT INTO provisioned_lawyer_accounts
             (batch_id, full_name, group_label, email, code_hmac, code_expires_at)
         SELECT $1, t.full_name, t.group_label, t.email, t.code_hmac, $6
         FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[])
              AS t(full_name, group_label, email, code_hmac)
         RETURNING id, code_hmac",
    )
    .bind(batch_id)
    .bind(&names)
    .bind(&groups)
    .bind(&emails)
    .bind(&hmacs)
    .bind(expires_at)
    .fetch_all(&mut *tx)
    .await
    .map_err(db_err("failed to insert accounts"))?;
    tx.commit().await.map_err(db_err("failed to commit"))?;

    let ids: HashMap<String, i64> = inserted.into_iter().map(|(id, h)| (h, id)).collect();
    let created: Vec<CreatedAccount> = valid
        .iter()
        .zip(codes)
        .filter_map(|(v, (code, hmac))| {
            Some(CreatedAccount {
                row: v.row,
                account_id: *ids.get(&hmac)?,
                code,
                expires_at,
            })
        })
        .collect();

    audit(
        pool.get_ref(),
        &claims,
        "account_admin.lawyer_batch_accounts_added",
        "Lawyer accounts added to a batch",
        serde_json::json!({
            "batch_id": batch_id,
            "created": created.len(),
            "rejected": rejected.len(),
        }),
    )
    .await;
    Ok(codes_response(&AddAccountsResponse { created, rejected }))
}

/// GET /api/host/lawyer_batches — every batch with its counts, newest first.
pub async fn list_batches(pool: web::Data<PgPool>) -> Result<HttpResponse, ApiError> {
    let counts = ALL_FILTERS
        .iter()
        .map(|(f, name)| {
            format!(
                "COUNT(a.id) FILTER (WHERE {}) AS {name}",
                status_predicate(*f)
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT b.id, b.label, b.created_at, COUNT(a.id) AS total, {counts}
         FROM lawyer_account_batches b
         LEFT JOIN provisioned_lawyer_accounts a ON a.batch_id = b.id
         GROUP BY b.id
         ORDER BY b.created_at DESC, b.id DESC"
    );
    let batches = sqlx::query_as::<_, BatchSummary>(&sql)
        .fetch_all(pool.get_ref())
        .await
        .map_err(db_err("failed to list batches"))?;
    Ok(HttpResponse::Ok().json(BatchList {
        enabled: claim_code::enabled(),
        batches,
    }))
}

/// GET /api/host/lawyer_batches/outbox — the badge queue. The next wave of codes goes out once
/// `pending` reads 0.
pub async fn outbox_counts(pool: web::Data<PgPool>) -> Result<HttpResponse, ApiError> {
    let counts = sqlx::query_as::<_, OutboxCounts>(
        "SELECT
             COUNT(*) FILTER (WHERE nostr_delivery_status IN ('pending', 'failed')) AS pending,
             COUNT(*) FILTER (WHERE nostr_delivery_status = 'in_flight') AS in_flight,
             (SELECT COUNT(DISTINCT badge_id) FROM account_badge_relay_deliveries
               WHERE status = 'partial') AS partial,
             (SELECT COUNT(*) FROM account_badge_relay_deliveries
               WHERE status = 'pending') AS relay_retries
         FROM account_badges WHERE badge_type = 'lawyer'",
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(db_err("failed to count badge queue"))?;
    Ok(HttpResponse::Ok().json(counts))
}

/// GET /api/host/lawyer_batches/accounts — one page of the Host's list. Never returns codes.
pub async fn list_accounts(
    pool: web::Data<PgPool>,
    query: web::Query<ListAccountsQuery>,
) -> Result<HttpResponse, ApiError> {
    let f = parse_list_query(&query)?;

    let mut count =
        QueryBuilder::<Postgres>::new("SELECT COUNT(*) FROM provisioned_lawyer_accounts");
    push_filters(&mut count, &f);
    let total: i64 = count
        .build_query_scalar()
        .fetch_one(pool.get_ref())
        .await
        .map_err(db_err("failed to count accounts"))?;

    let mut items = QueryBuilder::<Postgres>::new(format!(
        "SELECT {LIST_COLUMNS} FROM provisioned_lawyer_accounts"
    ));
    push_filters(&mut items, &f);
    items
        .push(format!(" ORDER BY {} LIMIT ", order_by(f.sort)))
        .push_bind(f.limit)
        .push(" OFFSET ")
        .push_bind((f.page - 1) * f.limit);
    let items = items
        .build_query_as::<AccountListItem>()
        .fetch_all(pool.get_ref())
        .await
        .map_err(db_err("failed to list accounts"))?;

    Ok(HttpResponse::Ok().json(AccountPage {
        items,
        total,
        page: f.page,
        limit: f.limit,
    }))
}

/// GET /api/host/lawyer_batches/accounts/export — the filtered list as CSV, with no codes.
pub async fn export_accounts(
    claims: Claims,
    pool: web::Data<PgPool>,
    query: web::Query<ListAccountsQuery>,
) -> Result<HttpResponse, ApiError> {
    let f = parse_list_query(&ListAccountsQuery {
        limit: None,
        page: None,
        ..query.into_inner()
    })?;
    let mut qb = QueryBuilder::<Postgres>::new(format!(
        "SELECT {LIST_COLUMNS} FROM provisioned_lawyer_accounts"
    ));
    push_filters(&mut qb, &f);
    qb.push(format!(" ORDER BY {}", order_by(f.sort)));
    let rows = qb
        .build_query_as::<AccountListItem>()
        .fetch_all(pool.get_ref())
        .await
        .map_err(db_err("failed to export accounts"))?;

    let mut csv = String::from("name,group,email,status,claimed_at,npub\r\n");
    for r in &rows {
        let cells = [
            csv_cell(&r.full_name),
            csv_cell(r.group_label.as_deref().unwrap_or("")),
            csv_cell(r.email.as_deref().unwrap_or("")),
            csv_cell(&r.status),
            r.claimed_at.map(|t| t.to_rfc3339()).unwrap_or_default(),
            csv_cell(r.npub.as_deref().unwrap_or("")),
        ];
        csv.push_str(&cells.join(","));
        csv.push_str("\r\n");
    }

    audit(
        pool.get_ref(),
        &claims,
        "account_admin.lawyer_batch_exported",
        "Lawyer account list exported",
        serde_json::json!({ "rows": rows.len(), "batch_id": f.batch }),
    )
    .await;
    Ok(HttpResponse::Ok()
        .content_type("text/csv; charset=utf-8")
        .insert_header((
            "Content-Disposition",
            "attachment; filename=\"lawyer-accounts.csv\"",
        ))
        .body(csv))
}

/// POST /api/host/lawyer_batches/accounts/reissue — new codes for unclaimed accounts; the old
/// codes stop working. Claimed and revoked accounts are skipped.
pub async fn reissue_accounts(
    claims: Claims,
    pool: web::Data<PgPool>,
    body: web::Json<ReissueRequest>,
) -> Result<HttpResponse, ApiError> {
    require_enabled()?;
    let target = parse_reissue(&body)?;

    let mut tx = pool.begin().await.map_err(db_err("failed to begin"))?;
    let ids: Vec<i64> = match &target {
        ReissueTarget::Ids(ids) => sqlx::query_scalar(
            "SELECT id FROM provisioned_lawyer_accounts
             WHERE id = ANY($1) AND status = 'awaiting' ORDER BY id FOR UPDATE",
        )
        .bind(ids),
        ReissueTarget::AllUnclaimedInBatch(batch) => sqlx::query_scalar(
            "SELECT id FROM provisioned_lawyer_accounts
             WHERE batch_id = $1 AND status = 'awaiting' ORDER BY id FOR UPDATE",
        )
        .bind(batch),
    }
    .fetch_all(&mut *tx)
    .await
    .map_err(db_err("failed to select accounts to reissue"))?;

    let skipped = match &target {
        ReissueTarget::Ids(requested) => {
            let found: HashSet<i64> = ids.iter().copied().collect();
            requested
                .iter()
                .copied()
                .filter(|id| !found.contains(id))
                .collect()
        }
        ReissueTarget::AllUnclaimedInBatch(_) => Vec::new(),
    };

    let codes = new_codes(ids.len())?;
    let expires_at = Utc::now() + Duration::days(ttl_days());
    let hmacs: Vec<&str> = codes.iter().map(|(_, h)| h.as_str()).collect();
    let mut reissued: Vec<ReissuedAccount> = sqlx::query_as(
        "UPDATE provisioned_lawyer_accounts p
         SET code_hmac = t.code_hmac, code_expires_at = $3
         FROM UNNEST($1::bigint[], $2::text[]) AS t(id, code_hmac)
         WHERE p.id = t.id
         RETURNING p.id AS account_id, p.full_name, p.group_label, p.email,
                   p.code_expires_at AS expires_at",
    )
    .bind(&ids)
    .bind(&hmacs)
    .bind(expires_at)
    .fetch_all(&mut *tx)
    .await
    .map_err(db_err("failed to reissue codes"))?;
    tx.commit().await.map_err(db_err("failed to commit"))?;

    let mut code_by_id: HashMap<i64, String> = ids
        .iter()
        .copied()
        .zip(codes.into_iter().map(|(c, _)| c))
        .collect();
    for r in &mut reissued {
        r.code = code_by_id.remove(&r.account_id).unwrap_or_default();
    }
    reissued.sort_by_key(|r| r.account_id);

    audit(
        pool.get_ref(),
        &claims,
        "account_admin.lawyer_batch_reissued",
        "Lawyer claim codes reissued",
        serde_json::json!({ "reissued": reissued.len(), "skipped": skipped.len() }),
    )
    .await;
    Ok(codes_response(&ReissueResponse { reissued, skipped }))
}

/// POST /api/host/lawyer_batches/accounts/{id}/revoke — kills an unclaimed account's code.
pub async fn revoke_account(
    claims: Claims,
    pool: web::Data<PgPool>,
    path: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let account_id = path.into_inner();
    let batch_id: Option<i64> = sqlx::query_scalar(
        "UPDATE provisioned_lawyer_accounts SET status = 'revoked'
         WHERE id = $1 AND status = 'awaiting' RETURNING batch_id",
    )
    .bind(account_id)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(db_err("failed to revoke account"))?;
    let Some(batch_id) = batch_id else {
        return Err(ApiError::Coded {
            status: StatusCode::NOT_FOUND,
            code: "NOT_AWAITING",
            message: "That account is not waiting to be claimed.".into(),
        });
    };

    audit(
        pool.get_ref(),
        &claims,
        "account_admin.lawyer_batch_revoked",
        "Lawyer claim code revoked",
        serde_json::json!({ "account_id": account_id, "batch_id": batch_id }),
    )
    .await;
    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "ok" })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filter() -> ListFilter {
        ListFilter {
            batch: None,
            status: None,
            group: None,
            name_prefix: None,
            page: 1,
            limit: 50,
            sort: SortKey::Name,
        }
    }

    #[test]
    fn ttl_days_default_and_bounds() {
        assert_eq!(parse_ttl_days(None), DEFAULT_TTL_DAYS);
        assert_eq!(parse_ttl_days(Some("7")), 7);
        assert_eq!(parse_ttl_days(Some(" 14 ")), 14);
        assert_eq!(parse_ttl_days(Some("0")), DEFAULT_TTL_DAYS);
        assert_eq!(parse_ttl_days(Some("-3")), DEFAULT_TTL_DAYS);
        assert_eq!(parse_ttl_days(Some("abc")), DEFAULT_TTL_DAYS);
        assert_eq!(parse_ttl_days(Some("9999")), MAX_TTL_DAYS);
    }

    #[test]
    fn like_prefix_escapes_wildcards() {
        assert_eq!(like_prefix("ana"), "ana%");
        assert_eq!(like_prefix(r"50%_a\"), r"50\%\_a\\%");
    }

    #[test]
    fn csv_cell_quotes_and_neutralises_formulas() {
        assert_eq!(csv_cell("Ana Cruz"), "Ana Cruz");
        assert_eq!(csv_cell("Cruz, Ana"), "\"Cruz, Ana\"");
        assert_eq!(csv_cell("A \"B\" C"), "\"A \"\"B\"\" C\"");
        assert_eq!(csv_cell("line\nbreak"), "\"line\nbreak\"");
        assert_eq!(csv_cell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
        assert_eq!(csv_cell("+63"), "'+63");
        assert_eq!(csv_cell("-x"), "'-x");
        assert_eq!(csv_cell("@x"), "'@x");
        assert_eq!(csv_cell("=a,b"), "\"'=a,b\"");
        assert_eq!(csv_cell(""), "");
    }

    #[test]
    fn awaiting_and_expired_split_on_expiry() {
        let awaiting = status_predicate(StatusFilter::Awaiting);
        let expired = status_predicate(StatusFilter::Expired);
        assert!(
            awaiting.contains("status = 'awaiting'")
                && awaiting.contains("code_expires_at > now()")
        );
        assert!(
            expired.contains("status = 'awaiting'") && expired.contains("code_expires_at <= now()")
        );
        assert_eq!(
            status_predicate(StatusFilter::Claimed),
            "status = 'claimed'"
        );
        assert_eq!(
            status_predicate(StatusFilter::Revoked),
            "status = 'revoked'"
        );
        assert!(
            status_predicate(StatusFilter::RollConflict).contains("roll_conflict_at IS NOT NULL")
        );
        assert_eq!(
            status_predicate(StatusFilter::RollUnverified),
            "roll_source = 'typed'"
        );
        assert_eq!(
            status_predicate(StatusFilter::NameMismatch),
            "ibp_name_mismatch IS NOT NULL"
        );
    }

    #[test]
    fn list_filters_bind_request_values() {
        let mut qb = QueryBuilder::<Postgres>::new("SELECT 1 FROM provisioned_lawyer_accounts");
        push_filters(&mut qb, &filter());
        assert!(
            !qb.sql().contains("WHERE"),
            "no filter, no WHERE: {}",
            qb.sql()
        );

        let evil = "x'; DROP TABLE users; --";
        let f = ListFilter {
            batch: Some(4),
            status: Some(StatusFilter::Expired),
            group: Some(evil.into()),
            name_prefix: Some(evil.into()),
            ..filter()
        };
        let mut qb = QueryBuilder::<Postgres>::new("SELECT 1 FROM provisioned_lawyer_accounts");
        push_filters(&mut qb, &f);
        let sql = qb.sql();
        assert!(!sql.contains("DROP"), "request text inlined: {sql}");
        assert!(sql.contains("batch_id = $1"), "{sql}");
        assert!(sql.contains("code_expires_at <= now()"), "{sql}");
        assert!(sql.contains("group_label = $2"), "{sql}");
        assert!(sql.contains("lower(full_name) LIKE $3"), "{sql}");
    }

    #[test]
    fn answers_with_codes_are_never_cached() {
        let res = codes_response(&serde_json::json!({ "code": "K7QM-4X2P-9RTD" }));
        assert_eq!(res.status(), actix_web::http::StatusCode::OK);
        assert_eq!(
            res.headers()
                .get("Cache-Control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
    }

    #[test]
    fn sort_by_name_or_newest() {
        assert!(order_by(SortKey::Name).starts_with("lower(full_name)"));
        assert!(order_by(SortKey::Created).starts_with("created_at DESC"));
    }

    #[test]
    fn disabled_without_key_answers_503() {
        // Tests never call claim_code::init, so the key is unset here.
        match require_enabled().unwrap_err() {
            ApiError::Coded { status, code, .. } => {
                assert_eq!(status, actix_web::http::StatusCode::SERVICE_UNAVAILABLE);
                assert_eq!(code, "CLAIM_CODES_DISABLED");
            }
            other => panic!("{other:?}"),
        }
    }
}
