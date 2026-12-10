//! Requests and answers for the Host's bulk lawyer accounts: the rows of an upload, the codes
//! handed back once, and the paged list. A row with a blank or too-long name, a bad email, or a
//! repeat of another row is rejected on its own. This runs when the Host uploads a CSV or pages
//! the Lawyer accounts list; they would report rows "rejected" or "the list won't load".

use crate::components::errors::ApiError;
use actix_web::http::StatusCode;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const MAX_ROWS_PER_REQUEST: usize = 1_000;
pub const MAX_ACCOUNTS_PER_BATCH: i64 = 10_000;
pub const MAX_NAME_LEN: usize = 200;
pub const PAGE_SIZES: [i64; 3] = [10, 50, 100];
pub const DEFAULT_PAGE_SIZE: i64 = 50;

#[derive(Debug, Deserialize)]
pub struct CreateBatchRequest {
    pub label: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NewAccountRow {
    pub full_name: String,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AddAccountsRequest {
    pub rows: Vec<NewAccountRow>,
}

/// A row that passed the checks, trimmed, with its index in the request.
#[derive(Debug, Clone, PartialEq)]
pub struct ValidRow {
    pub row: usize,
    pub full_name: String,
    pub group: Option<String>,
    pub email: Option<String>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct RejectedRow {
    pub row: usize,
    pub code: &'static str,
    pub message: String,
}

/// The only place a code leaves the server: shown once, never stored or logged.
#[derive(Debug, Serialize)]
pub struct CreatedAccount {
    pub row: usize,
    pub account_id: i64,
    pub code: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Serialize)]
pub struct AddAccountsResponse {
    pub created: Vec<CreatedAccount>,
    pub rejected: Vec<RejectedRow>,
}

/// Status filter for the list; all but the stored `status` values are derived from flags.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusFilter {
    Awaiting,
    Claimed,
    Expired,
    Revoked,
    RollConflict,
    /// Claimed with a typed roll number because the IBP card's QR or IBP itself failed.
    RollUnverified,
    NameMismatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortKey {
    Name,
    Created,
}

#[derive(Debug, Default, Deserialize)]
pub struct ListAccountsQuery {
    pub batch: Option<i64>,
    pub status: Option<String>,
    pub group: Option<String>,
    pub q: Option<String>,
    pub page: Option<i64>,
    pub limit: Option<i64>,
    pub sort: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct ListFilter {
    pub batch: Option<i64>,
    pub status: Option<StatusFilter>,
    pub group: Option<String>,
    pub name_prefix: Option<String>,
    pub page: i64,
    pub limit: i64,
    pub sort: SortKey,
}

#[derive(Debug, Serialize)]
pub struct CreateBatchResponse {
    pub batch_id: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct BatchSummary {
    pub id: i64,
    pub label: String,
    pub created_at: DateTime<Utc>,
    pub total: i64,
    pub awaiting: i64,
    pub claimed: i64,
    pub expired: i64,
    pub revoked: i64,
    pub roll_conflict: i64,
    pub roll_unverified: i64,
    pub name_mismatch: i64,
}

/// `enabled` false drives the Host panel's "claim codes are not configured" banner.
#[derive(Debug, Serialize)]
pub struct BatchList {
    pub enabled: bool,
    pub batches: Vec<BatchSummary>,
}

/// One row of the Host's list. Never carries a code.
#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct AccountListItem {
    pub id: i64,
    pub batch_id: i64,
    pub full_name: String,
    pub group_label: Option<String>,
    pub email: Option<String>,
    pub status: String,
    pub roll_conflict: bool,
    pub roll_source: Option<String>,
    pub ibp_name_mismatch: Option<String>,
    pub code_expires_at: DateTime<Utc>,
    pub claimed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub npub: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AccountPage {
    pub items: Vec<AccountListItem>,
    pub total: i64,
    pub page: i64,
    pub limit: i64,
}

#[derive(Debug, Default, Deserialize)]
pub struct ReissueRequest {
    #[serde(default)]
    pub account_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub batch: Option<i64>,
    #[serde(default)]
    pub all_unclaimed: Option<bool>,
}

#[derive(Debug, PartialEq)]
pub enum ReissueTarget {
    Ids(Vec<i64>),
    AllUnclaimedInBatch(i64),
}

/// Reissue answers with the name, group and email too: for "all unclaimed" the browser has no
/// rows of its own to build the new ZIP from.
#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct ReissuedAccount {
    pub account_id: i64,
    pub full_name: String,
    pub group_label: Option<String>,
    pub email: Option<String>,
    #[sqlx(skip)]
    pub code: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Serialize)]
pub struct ReissueResponse {
    pub reissued: Vec<ReissuedAccount>,
    /// Requested ids that were not awaiting (claimed, revoked or unknown).
    pub skipped: Vec<i64>,
}

/// The badge queue the Host watches before handing out the next wave of codes.
#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct OutboxCounts {
    /// Badges waiting for their first publish, or backing off after every relay refused.
    pub pending: i64,
    pub in_flight: i64,
    /// Badges at least one relay never took after every retry.
    pub partial: i64,
    /// Relays still due a retry for badges other relays already took.
    pub relay_retries: i64,
}

/// The lawyer's claim. `ibp_qr_image` is tried first; `roll_number` is the typed fallback the
/// page offers once the IBP check could not be done.
#[derive(Debug, Deserialize)]
pub struct ClaimRequest {
    pub code: String,
    #[serde(default)]
    pub ibp_qr_image: Option<String>,
    #[serde(default)]
    pub roll_number: Option<String>,
    pub login: crate::components::structs::auth::VerifyLoginRequest,
}

/// Either a non-empty list of ids (at most a batch's worth) or one batch with
/// `all_unclaimed: true`, never both.
pub fn parse_reissue(req: &ReissueRequest) -> Result<ReissueTarget, ApiError> {
    let invalid = || {
        bad_request(
            "INVALID_REISSUE",
            "Choose accounts to reissue, or one batch's unclaimed accounts.",
        )
    };
    match (&req.account_ids, req.batch, req.all_unclaimed) {
        (Some(ids), None, None | Some(false)) => {
            if ids.is_empty() || ids.len() as i64 > MAX_ACCOUNTS_PER_BATCH {
                return Err(invalid());
            }
            let mut ids = ids.clone();
            ids.sort_unstable();
            ids.dedup();
            Ok(ReissueTarget::Ids(ids))
        }
        (None, Some(batch), Some(true)) => Ok(ReissueTarget::AllUnclaimedInBatch(batch)),
        _ => Err(invalid()),
    }
}

fn bad_request(code: &'static str, message: &str) -> ApiError {
    ApiError::Coded {
        status: StatusCode::BAD_REQUEST,
        code,
        message: message.into(),
    }
}

/// Splits an upload into rows to create and rows rejected with a reason. More than
/// [`MAX_ROWS_PER_REQUEST`] rows is refused whole.
pub fn validate_rows(
    rows: &[NewAccountRow],
) -> Result<(Vec<ValidRow>, Vec<RejectedRow>), ApiError> {
    if rows.len() > MAX_ROWS_PER_REQUEST {
        return Err(bad_request(
            "TOO_MANY_ROWS",
            "Send at most 1,000 rows per request.",
        ));
    }
    let mut valid = Vec::with_capacity(rows.len());
    let mut rejected = Vec::new();
    let mut seen = HashSet::new();
    for (i, r) in rows.iter().enumerate() {
        let reject = |code, message: &str| RejectedRow {
            row: i,
            code,
            message: message.into(),
        };
        let name = r.full_name.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() {
            rejected.push(reject("NAME_REQUIRED", "The name is empty."));
            continue;
        }
        if name.chars().count() > MAX_NAME_LEN {
            rejected.push(reject(
                "NAME_TOO_LONG",
                "The name is longer than 200 characters.",
            ));
            continue;
        }
        let email = non_blank(r.email.as_deref());
        if email.as_deref().is_some_and(|e| !looks_like_email(e)) {
            rejected.push(reject("EMAIL_INVALID", "The email address is not valid."));
            continue;
        }
        let key = (
            name.to_lowercase(),
            email.as_deref().map(str::to_lowercase).unwrap_or_default(),
        );
        if !seen.insert(key) {
            rejected.push(reject(
                "DUPLICATE_IN_UPLOAD",
                "The same name and email appear earlier in this upload.",
            ));
            continue;
        }
        valid.push(ValidRow {
            row: i,
            full_name: name,
            group: non_blank(r.group.as_deref()),
            email,
        });
    }
    Ok((valid, rejected))
}

fn non_blank(s: Option<&str>) -> Option<String> {
    s.map(str::trim).filter(|s| !s.is_empty()).map(Into::into)
}

/// Only catches typos for the mail-merge file; nothing is sent from here.
fn looks_like_email(e: &str) -> bool {
    let Some((local, domain)) = e.split_once('@') else {
        return false;
    };
    e.len() <= 254
        && !e.chars().any(char::is_whitespace)
        && !local.is_empty()
        && !domain.contains('@')
        && domain.split('.').count() >= 2
        && domain.split('.').all(|p| !p.is_empty())
}

/// `BATCH_FULL` when `adding` more rows would take the batch past [`MAX_ACCOUNTS_PER_BATCH`].
pub fn check_batch_capacity(existing: i64, adding: usize) -> Result<(), ApiError> {
    if existing + adding as i64 > MAX_ACCOUNTS_PER_BATCH {
        return Err(ApiError::Coded {
            status: StatusCode::CONFLICT,
            code: "BATCH_FULL",
            message: "A batch holds at most 10,000 accounts. Start a new batch.".into(),
        });
    }
    Ok(())
}

pub fn parse_list_query(q: &ListAccountsQuery) -> Result<ListFilter, ApiError> {
    let limit = q.limit.unwrap_or(DEFAULT_PAGE_SIZE);
    if !PAGE_SIZES.contains(&limit) {
        return Err(bad_request(
            "INVALID_PAGE_SIZE",
            "Rows per page must be 10, 50 or 100.",
        ));
    }
    let status = match non_blank(q.status.as_deref()).as_deref() {
        None => None,
        Some("awaiting") => Some(StatusFilter::Awaiting),
        Some("claimed") => Some(StatusFilter::Claimed),
        Some("expired") => Some(StatusFilter::Expired),
        Some("revoked") => Some(StatusFilter::Revoked),
        Some("roll_conflict") => Some(StatusFilter::RollConflict),
        Some("roll_unverified") => Some(StatusFilter::RollUnverified),
        Some("name_mismatch") => Some(StatusFilter::NameMismatch),
        Some(_) => return Err(bad_request("INVALID_STATUS", "Unknown status filter.")),
    };
    let sort = match non_blank(q.sort.as_deref()).as_deref() {
        None | Some("name") => SortKey::Name,
        Some("created") => SortKey::Created,
        Some(_) => return Err(bad_request("INVALID_SORT", "Sort by name or created.")),
    };
    Ok(ListFilter {
        batch: q.batch,
        status,
        group: non_blank(q.group.as_deref()),
        name_prefix: non_blank(q.q.as_deref()).map(|s| s.to_lowercase()),
        page: q.page.unwrap_or(1).max(1),
        limit,
        sort,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(name: &str, email: Option<&str>) -> NewAccountRow {
        NewAccountRow {
            full_name: name.into(),
            group: None,
            email: email.map(Into::into),
        }
    }

    fn code_of(e: ApiError) -> &'static str {
        match e {
            ApiError::Coded { code, .. } => code,
            other => panic!("expected a coded error, got {other:?}"),
        }
    }

    #[test]
    fn rows_over_1000_refused() {
        let ok: Vec<_> = (0..1000)
            .map(|i| row(&format!("Lawyer {i}"), None))
            .collect();
        assert_eq!(validate_rows(&ok).unwrap().0.len(), 1000);
        let too_many: Vec<_> = (0..1001)
            .map(|i| row(&format!("Lawyer {i}"), None))
            .collect();
        assert_eq!(
            code_of(validate_rows(&too_many).unwrap_err()),
            "TOO_MANY_ROWS"
        );
    }

    #[test]
    fn batch_over_10000_refused() {
        assert!(check_batch_capacity(9_000, 1_000).is_ok());
        assert_eq!(
            code_of(check_batch_capacity(9_500, 501).unwrap_err()),
            "BATCH_FULL"
        );
        assert_eq!(
            code_of(check_batch_capacity(10_000, 1).unwrap_err()),
            "BATCH_FULL"
        );
    }

    #[test]
    fn name_blank_or_long_rejected_per_row() {
        let rows = [
            row("  ", None),
            row(&"a".repeat(201), None),
            row(" Ana Cruz ", None),
        ];
        let (valid, rejected) = validate_rows(&rows).unwrap();
        assert_eq!(valid.len(), 1);
        assert_eq!(valid[0].full_name, "Ana Cruz");
        assert_eq!(valid[0].row, 2);
        assert_eq!(
            rejected.iter().map(|r| (r.row, r.code)).collect::<Vec<_>>(),
            [(0, "NAME_REQUIRED"), (1, "NAME_TOO_LONG")]
        );
    }

    #[test]
    fn bad_email_rejected_per_row() {
        let rows = [
            row("A", Some("ana@example.com")),
            row("B", Some("not-an-email")),
            row("C", Some("a b@example.com")),
            row("D", Some("x@nodot")),
            row("E", Some("   ")),
        ];
        let (valid, rejected) = validate_rows(&rows).unwrap();
        assert_eq!(valid.iter().map(|v| v.row).collect::<Vec<_>>(), [0, 4]);
        assert_eq!(valid[1].email, None, "blank email means none");
        assert!(rejected.iter().all(|r| r.code == "EMAIL_INVALID"));
        assert_eq!(rejected.len(), 3);
    }

    #[test]
    fn duplicate_in_upload_rejected() {
        let rows = [
            row("Ana Cruz", Some("ana@example.com")),
            row("ana  cruz", Some("ANA@example.com")),
            row("Ana Cruz", Some("other@example.com")),
            row("Ben Lim", None),
            row("Ben Lim", None),
        ];
        let (valid, rejected) = validate_rows(&rows).unwrap();
        assert_eq!(valid.iter().map(|v| v.row).collect::<Vec<_>>(), [0, 2, 3]);
        assert_eq!(
            rejected.iter().map(|r| (r.row, r.code)).collect::<Vec<_>>(),
            [(1, "DUPLICATE_IN_UPLOAD"), (4, "DUPLICATE_IN_UPLOAD")]
        );
    }

    #[test]
    fn list_limit_only_10_50_100() {
        for n in PAGE_SIZES {
            let q = ListAccountsQuery {
                limit: Some(n),
                ..Default::default()
            };
            assert_eq!(parse_list_query(&q).unwrap().limit, n);
        }
        assert_eq!(
            parse_list_query(&ListAccountsQuery::default())
                .unwrap()
                .limit,
            50
        );
        for n in [0, 20, 101, 10_000] {
            let q = ListAccountsQuery {
                limit: Some(n),
                ..Default::default()
            };
            assert_eq!(
                code_of(parse_list_query(&q).unwrap_err()),
                "INVALID_PAGE_SIZE"
            );
        }
    }

    #[test]
    fn list_filter_parsing() {
        let q = ListAccountsQuery {
            batch: Some(7),
            status: Some("roll_conflict".into()),
            group: Some("  Cebu ".into()),
            q: Some("  Ana ".into()),
            page: Some(3),
            sort: Some("created".into()),
            ..Default::default()
        };
        let f = parse_list_query(&q).unwrap();
        assert_eq!(f.batch, Some(7));
        assert_eq!(f.status, Some(StatusFilter::RollConflict));
        assert_eq!(f.group.as_deref(), Some("Cebu"));
        assert_eq!(f.name_prefix.as_deref(), Some("ana"));
        assert_eq!(f.page, 3);
        assert_eq!(f.sort, SortKey::Created);

        let blank = ListAccountsQuery {
            status: Some("".into()),
            group: Some(" ".into()),
            q: Some("".into()),
            page: Some(0),
            ..Default::default()
        };
        let f = parse_list_query(&blank).unwrap();
        assert_eq!(
            (f.status, f.group, f.name_prefix, f.page, f.sort),
            (None, None, None, 1, SortKey::Name)
        );

        for (s, want) in [
            ("awaiting", StatusFilter::Awaiting),
            ("claimed", StatusFilter::Claimed),
            ("expired", StatusFilter::Expired),
            ("revoked", StatusFilter::Revoked),
            ("roll_unverified", StatusFilter::RollUnverified),
            ("name_mismatch", StatusFilter::NameMismatch),
        ] {
            let q = ListAccountsQuery {
                status: Some(s.into()),
                ..Default::default()
            };
            assert_eq!(parse_list_query(&q).unwrap().status, Some(want));
        }
        let bad = ListAccountsQuery {
            status: Some("deleted".into()),
            ..Default::default()
        };
        assert_eq!(
            code_of(parse_list_query(&bad).unwrap_err()),
            "INVALID_STATUS"
        );
        let bad = ListAccountsQuery {
            sort: Some("npub".into()),
            ..Default::default()
        };
        assert_eq!(code_of(parse_list_query(&bad).unwrap_err()), "INVALID_SORT");
    }

    #[test]
    fn reissue_needs_ids_or_one_batch_not_both() {
        let ids = ReissueRequest {
            account_ids: Some(vec![3, 1, 3]),
            ..Default::default()
        };
        assert_eq!(parse_reissue(&ids).unwrap(), ReissueTarget::Ids(vec![1, 3]));

        let all = ReissueRequest {
            batch: Some(9),
            all_unclaimed: Some(true),
            ..Default::default()
        };
        assert_eq!(
            parse_reissue(&all).unwrap(),
            ReissueTarget::AllUnclaimedInBatch(9)
        );

        let bad = [
            ReissueRequest::default(),
            ReissueRequest {
                account_ids: Some(vec![]),
                ..Default::default()
            },
            ReissueRequest {
                batch: Some(9),
                ..Default::default()
            },
            ReissueRequest {
                batch: Some(9),
                all_unclaimed: Some(false),
                ..Default::default()
            },
            ReissueRequest {
                all_unclaimed: Some(true),
                ..Default::default()
            },
            ReissueRequest {
                account_ids: Some(vec![1]),
                batch: Some(9),
                all_unclaimed: Some(true),
            },
            ReissueRequest {
                account_ids: Some((0..=MAX_ACCOUNTS_PER_BATCH).collect()),
                ..Default::default()
            },
        ];
        for req in bad {
            assert_eq!(
                code_of(parse_reissue(&req).unwrap_err()),
                "INVALID_REISSUE",
                "{req:?}"
            );
        }
    }
}
