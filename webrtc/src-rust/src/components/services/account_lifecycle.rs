//! Shared account removal: reversible deactivation, and true deletion for accounts that never
//! acted. Used by every role's removal path so the rules live in exactly one place.
//!
//! Why two tiers rather than a plain `DELETE`:
//!
//! Migration 022 gave every FK referencing `users` an explicit `ON DELETE` action, so a bare
//! `DELETE FROM users` now *succeeds* where it used to fail with an FK violation. That is the
//! bug fix -- but it also means nothing at the database level stops us from erasing the actor
//! behind an `audit_logs` entry or a support ticket. `hard_delete_account` re-imposes that
//! limit in code: if the account left a trace, it must be deactivated instead. Deactivation is
//! reversible and keeps the audit trail intact; deletion is reserved for accounts (a mistyped
//! invite, a never-used seat) that have no history to lose.
//!
//! Deactivation is enforced at the two DB-touching auth boundaries -- login and refresh -- plus
//! immediate revocation of the stored refresh token here. `bearer_auth_middleware` deliberately
//! stays a pure JWT check with no DB round-trip, so an already-issued access token survives
//! until it expires; that window is the 5-minute access-token TTL, not the 30-day refresh one.

use serde_json::json;
use sqlx::PgPool;
use tracing::error;

use crate::components::errors::ApiError;
use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::nostr_roster::mark_roster_dirty;
use crate::components::structs::auth::Claims;

/// Tables where deleting the user would irreversibly lose *who did it*. Their FKs are
/// `ON DELETE SET NULL`, so the row survives with an anonymous actor rather than erroring --
/// which is precisely why this check has to be explicit in code.
///
/// `audit_logs` is deliberately **absent**. It denormalises `actor_npub` and `actor_role`
/// alongside the FK, so nulling `actor_user_id` still leaves a fully attributable record; the
/// security log is not degraded by the delete. Probing it would also make hard delete
/// impossible for every invite-created account, since `redeem_invite` writes an
/// `account_admin.invite_redeemed` row attributed to the brand-new user the moment it exists --
/// exactly the never-used account this path is meant to be able to remove.
///
/// This list must cover every `SET NULL` FK on `users` in migration 022 *except* that one.
/// A `#[test]` in this module (`history_probes...`) enforces that at build time by reading
/// the migration file directly -- see its doc comment for why that works without a database.
const HISTORY_PROBES: &[(&str, &str)] = &[
    ("support_tickets", "reporter_user_id"),
    ("user_invites", "created_by_user_id"),
    ("persona_tab_permissions", "updated_by_user_id"),
];

/// Tables whose FK is `ON DELETE CASCADE`, so a hard delete would silently erase the other
/// party's side of the record rather than anonymise it. Kept apart from `HISTORY_PROBES` because
/// the drift test there mirrors migration 022's `SET NULL` set exactly. A conversation covers
/// its `chat_messages` and the attachments uploaded into it.
const CASCADE_HISTORY_PROBES: &[(&str, &str)] = &[
    ("conversations", "user_a_id"),
    ("conversations", "user_b_id"),
];

fn history_probes() -> impl Iterator<Item = &'static (&'static str, &'static str)> {
    HISTORY_PROBES.iter().chain(CASCADE_HISTORY_PROBES)
}

/// Guard shared by every "remove this admin account" entry point (`account_admin`'s
/// deactivate/reactivate/delete, `lawyer_onboarding::delete_lawyer`): removing your own account
/// locks you out mid-request.
///
/// Deliberately a plain function over an already-fetched value, not a DB call itself, so it's
/// unit-testable without a database (see the `tests` module below) and so every call site stays
/// in sync -- this used to be copy-pasted inline in each. Used to also guard against removing
/// the Head Tech Admin without a handoff; that concept no longer exists (issue #272 / AD-100
/// removed the Tech Admin role).
pub fn check_removal_guards(target_user_id: i32, actor_user_id: i32) -> Result<(), ApiError> {
    if target_user_id == actor_user_id {
        return Err(ApiError::Forbidden(
            "You cannot remove your own account".into(),
        ));
    }
    Ok(())
}

/// Rejects a request whose account is deactivated, or gone entirely.
///
/// Called from the two auth boundaries that already touch the database -- login and token
/// refresh -- rather than from `bearer_auth_middleware`, which is deliberately a pure JWT check
/// with no DB round-trip. The consequence is that an access token issued before deactivation
/// stays valid until it expires (5 minutes), which is why `deactivate_account` also deletes the
/// refresh token: without that, the 30-day refresh window would keep renewing it indefinitely.
///
/// The "row missing" case matters most on the refresh path. `refresh_token` validates purely
/// against `refresh_tokens` plus the JWT's own claims and never re-reads `users`, so before this
/// check a deleted account could keep rotating itself fresh access tokens for the remainder of
/// the refresh window.
pub async fn ensure_account_active(pool: &PgPool, user_id: i32) -> Result<(), ApiError> {
    let row = sqlx::query!("SELECT deactivated_at FROM users WHERE id = $1", user_id)
        .fetch_optional(pool)
        .await
        .map_err(|e| {
            error!(error = ?e, user_id, "[ACCOUNT] DB error checking account status");
            ApiError::Db(e)
        })?;

    match row {
        None => Err(ApiError::account_deactivated(
            "This account no longer exists",
        )),
        Some(r) if r.deactivated_at.is_some() => Err(ApiError::account_deactivated(
            "This account has been deactivated. Contact your administrator.",
        )),
        Some(_) => Ok(()),
    }
}

/// Counts the rows that would be orphaned by deleting `user_id`.
///
/// Runtime `query_scalar` rather than the `query!` macro: the table/column pair comes from the
/// constant above, which the compile-time macros can't parameterise over. The identifiers are
/// hardcoded here, never caller-supplied, so there is no injection surface.
async fn history_row_count(pool: &PgPool, user_id: i32) -> Result<i64, sqlx::Error> {
    let mut total = 0_i64;
    for (table, column) in history_probes() {
        let sql = format!("SELECT COUNT(*) FROM {table} WHERE {column} = $1");
        total += sqlx::query_scalar::<_, i64>(&sql)
            .bind(user_id)
            .fetch_one(pool)
            .await?;
    }
    Ok(total)
}

/// Marks an account deactivated and kills its stored refresh token, in one transaction.
///
/// Idempotent: deactivating an already-deactivated account is a no-op that still returns `Ok`
/// -- the second call's UPDATE/DELETE statements simply affect zero rows -- so a double-click
/// can't produce a spurious error or overwrite the original timestamp.
pub async fn deactivate_account(
    pool: &PgPool,
    target_user_id: i32,
    target_npub: &str,
    actor: &Claims,
) -> Result<(), ApiError> {
    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "[ACCOUNT] DB error starting deactivate transaction");
        ApiError::Db(e)
    })?;

    let deactivated = sqlx::query!(
        "UPDATE users SET deactivated_at = NOW(), deactivated_by_user_id = $2
         WHERE id = $1 AND deactivated_at IS NULL
         RETURNING role",
        target_user_id,
        actor.user_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, target_user_id, "[ACCOUNT] DB error deactivating account");
        ApiError::Db(e)
    })?;
    // Only staff/lawyer accounts are roster members (kind-30000 host-group roster) --
    // deactivating a client, which happens far more often, must not trigger a republish.
    let roster_eligible = deactivated.map(|r| r.role != "client").unwrap_or(false);

    // Revoke the session in the same transaction -- a deactivation that leaves a usable
    // refresh token behind is not a deactivation.
    // `refresh_tokens.user_id` is bigint while `users.id` is integer -- the same widening cast
    // every login path already does when it upserts the token.
    sqlx::query!(
        "DELETE FROM refresh_tokens WHERE user_id = $1",
        target_user_id as i64
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, target_user_id, "[ACCOUNT] DB error revoking refresh token");
        ApiError::Db(e)
    })?;

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "[ACCOUNT] DB error committing deactivate");
        ApiError::Db(e)
    })?;

    log_event(
        pool,
        LogEventParams {
            category: "account_admin",
            event_type: "account_admin.account_deactivated",
            severity: "warning",
            actor_user_id: Some(actor.user_id),
            actor_npub: Some(&actor.sub),
            actor_role: Some(&actor.role),
            message: "Account deactivated",
            details: Some(json!({ "npub": target_npub, "user_id": target_user_id })),
        },
    )
    .await;

    if roster_eligible {
        mark_roster_dirty(pool).await;
    }

    Ok(())
}

/// Restores a deactivated account. The user must log in again -- deactivation deleted the
/// refresh token and we deliberately do not resurrect it.
pub async fn reactivate_account(
    pool: &PgPool,
    target_user_id: i32,
    target_npub: &str,
    actor: &Claims,
) -> Result<(), ApiError> {
    let reactivated = sqlx::query!(
        "UPDATE users SET deactivated_at = NULL, deactivated_by_user_id = NULL WHERE id = $1
         RETURNING role",
        target_user_id
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, target_user_id, "[ACCOUNT] DB error reactivating account");
        ApiError::Db(e)
    })?;
    // Only staff/lawyer accounts are roster members (kind-30000 host-group roster) --
    // reactivating a client must not trigger a republish.
    let roster_eligible = reactivated.map(|r| r.role != "client").unwrap_or(false);

    log_event(
        pool,
        LogEventParams {
            category: "account_admin",
            event_type: "account_admin.account_reactivated",
            severity: "info",
            actor_user_id: Some(actor.user_id),
            actor_npub: Some(&actor.sub),
            actor_role: Some(&actor.role),
            message: "Account reactivated",
            details: Some(json!({ "npub": target_npub, "user_id": target_user_id })),
        },
    )
    .await;

    if roster_eligible {
        mark_roster_dirty(pool).await;
    }

    Ok(())
}

/// Permanently removes an account, but only if it has no history worth preserving.
///
/// Returns `ApiError::account_has_history` (409 `ACCOUNT_HAS_HISTORY`) when the account appears
/// in any of `HISTORY_PROBES`; the caller should surface "deactivate instead". Everything the
/// account *owns* (submissions, persona profile, calendar, room, badge, chat, refresh token) is
/// removed by the cascades that migration 022 established -- no manual cleanup here.
///
/// The `audit_logs` entry written below outlives the account by design: its `actor_npub` is a
/// plain column, so the record of the deletion survives the deleted row.
pub async fn hard_delete_account(
    pool: &PgPool,
    target_user_id: i32,
    target_npub: &str,
    actor: &Claims,
) -> Result<(), ApiError> {
    let history = history_row_count(pool, target_user_id).await.map_err(|e| {
        error!(error = ?e, target_user_id, "[ACCOUNT] DB error counting account history");
        ApiError::Db(e)
    })?;

    if history > 0 {
        return Err(ApiError::account_has_history(format!(
            "This account has {history} activity record(s) and cannot be deleted. \
             Deactivate it instead so the audit trail stays intact."
        )));
    }

    // `matters.lawyer_id` is RESTRICT on purpose: a lawyer who is handling matters cannot be
    // erased out from under the clients those matters belong to. The foreign key would refuse the
    // DELETE below anyway, but as an opaque database error; checking first gives the admin an
    // answer they can act on. Closed matters count too -- the history is the point.
    let has_matters = sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM matters WHERE lawyer_id = $1) AS "exists!""#,
        target_user_id
    )
    .fetch_one(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, target_user_id, "[ACCOUNT] DB error checking for matters");
        ApiError::Db(e)
    })?;

    if has_matters {
        return Err(ApiError::ConflictWithCode(
            "This lawyer is handling matters and cannot be deleted. Hand them over first, \
             or deactivate the account instead."
                .into(),
            "ACCOUNT_HAS_MATTERS",
        ));
    }

    let result = sqlx::query!("DELETE FROM users WHERE id = $1", target_user_id)
        .execute(pool)
        .await
        .map_err(|e| {
            error!(error = ?e, target_user_id, "[ACCOUNT] DB error deleting account");
            ApiError::Db(e)
        })?;

    if result.rows_affected() == 0 {
        return Err(ApiError::NotFound("Account not found".into()));
    }

    log_event(
        pool,
        LogEventParams {
            category: "account_admin",
            event_type: "account_admin.account_deleted",
            severity: "warning",
            actor_user_id: Some(actor.user_id),
            actor_npub: Some(&actor.sub),
            actor_role: Some(&actor.role),
            message: "Account permanently deleted",
            details: Some(json!({ "npub": target_npub, "user_id": target_user_id })),
        },
    )
    .await;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::path::Path;

    /// Extracts `(table, column, on_delete)` triples from migration 022's `VALUES` rows, which
    /// are hand-formatted exactly like `('table', 'column', 'ON_DELETE_ACTION'),`. A plain
    /// string parser rather than a SQL parser -- it only needs to survive that one shape, not
    /// parse SQL in general.
    fn parse_migration_fk_rows(sql: &str) -> Vec<(String, String, String)> {
        sql.lines()
            .filter_map(|line| {
                let line = line.trim();
                if !line.starts_with('(') || !line.contains('\'') {
                    return None;
                }
                let parts: Vec<&str> = line.split('\'').collect();
                if parts.len() < 6 {
                    return None;
                }
                Some((
                    parts[1].to_string(),
                    parts[3].to_string(),
                    parts[5].to_string(),
                ))
            })
            .collect()
    }

    /// Drift guard: every `SET NULL` FK on `users` in migration 022 must be either in
    /// `HISTORY_PROBES` or the single documented exclusion below (`audit_logs`). If a future
    /// migration adds a `SET NULL` FK without updating `HISTORY_PROBES`, `hard_delete_account`
    /// would silently orphan that table's history instead of refusing the delete -- exactly
    /// the class of bug this module exists to prevent (see the module doc comment).
    ///
    /// Reads the migration file at test time rather than compile time: `include_str!` would
    /// pull a path outside `webrtc/` into the Docker backend build's compile graph, and that
    /// build's context is `webrtc/` only. Runtime `fs::read_to_string` has no such constraint,
    /// and needs no database, so this runs in CI's DB-less `code-quality` job.
    #[test]
    fn history_probes_matches_migration_set_null_fks() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../db/migrations/archive/022_account_deletion_integrity.sql");
        let sql = match std::fs::read_to_string(&path) {
            Ok(s) => s,
            Err(_) => {
                // No repo root from this checkout (e.g. a vendored/packaged source tree) --
                // skip rather than fail a build that has no way to satisfy this check.
                eprintln!(
                    "history_probes_matches_migration_set_null_fks: skipping, {} not found",
                    path.display()
                );
                return;
            }
        };

        let set_null_fks: BTreeSet<(String, String)> = parse_migration_fk_rows(&sql)
            .into_iter()
            .filter(|(_, _, on_delete)| on_delete == "SET NULL")
            .map(|(table, column, _)| (table, column))
            .collect();

        // Deliberately excluded from HISTORY_PROBES -- see that constant's doc comment for why
        // each is safe to skip. Extend this (with a comment) rather than HISTORY_PROBES itself
        // if a genuinely new exclusion is needed; the point of this test is that silence is not
        // an option.
        const DELIBERATE_EXCLUSIONS: &[(&str, &str)] = &[
            ("audit_logs", "actor_user_id"),
            // Column/table dropped outright by 045_remove_tech_admin_role.sql (issue #272 /
            // AD-100) along with the Tech Admin role and its ticket board -- there is nothing
            // left to probe for orphaned history on either.
            ("support_tickets", "assignee_tech_admin_id"),
            ("support_tickets", "escalated_by_tech_admin_id"),
            ("ticket_escalation_history", "escalated_by_tech_admin_id"),
        ];

        let mut expected: BTreeSet<(String, String)> = HISTORY_PROBES
            .iter()
            .map(|(t, c)| (t.to_string(), c.to_string()))
            .collect();
        for (t, c) in DELIBERATE_EXCLUSIONS {
            expected.insert((t.to_string(), c.to_string()));
        }

        assert_eq!(
            set_null_fks, expected,
            "migration's SET NULL FKs must equal HISTORY_PROBES plus the documented \
             DELIBERATE_EXCLUSIONS in this test -- if this fails after adding a migration, \
             either add the new (table, column) to HISTORY_PROBES, or extend \
             DELIBERATE_EXCLUSIONS here with a comment explaining why it's safe to skip"
        );
    }

    #[test]
    fn cascade_probes_refuse_delete_for_accounts_with_conversations() {
        for column in ["user_a_id", "user_b_id"] {
            assert!(
                CASCADE_HISTORY_PROBES.contains(&("conversations", column)),
                "conversations.{column} is ON DELETE CASCADE; a hard delete would erase the chat"
            );
        }
        assert!(history_probes().count() > HISTORY_PROBES.len());
    }

    #[test]
    fn check_removal_guards_blocks_self_removal() {
        let err = check_removal_guards(42, 42).unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
    }

    #[test]
    fn check_removal_guards_allows_ordinary_removal() {
        assert!(check_removal_guards(1, 2).is_ok());
    }
}
