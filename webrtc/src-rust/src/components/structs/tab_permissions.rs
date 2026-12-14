//! Host-editable persona -> dashboard tab AUTHORIZATION matrix. This is a REAL authorization
//! source, not merely sidebar visibility: backend guards (see
//! `authentication::tab_guard::tab_decision`) consult it directly, bounded by the hard,
//! code-defined `TAB_ELIGIBILITY` ceiling below. The matrix can only RESTRICT within that
//! ceiling; it can never grant outside it. See `api::tab_permissions` and
//! `db/migrations/archive/013_persona_tab_permissions.sql` / `021_tab_permissions_authoritative.sql` /
//! `045_remove_tech_admin_role.sql` (dropped the `tech_admin` role and the `tickets` /
//! `techadmin_calendar` tabs when that persona and its ticket board were removed).

use serde::{Deserialize, Serialize};

pub const TAB_LAWYERS: &str = "lawyers";
pub const TAB_SCHEDULE: &str = "schedule";
pub const TAB_ACCOUNTS: &str = "accounts";
pub const TAB_LOGS: &str = "logs";
pub const TAB_TAB_PERMISSIONS: &str = "tab_permissions";
pub const TAB_BADGE: &str = "badge";
pub const TAB_BRANDING: &str = "branding";
pub const TAB_UPDATES: &str = "updates";

/// Fixed, code-defined universe of dashboard tab keys. The DB stores `enabled` per
/// (role, tab_key); the set of valid keys itself is not admin-editable.
pub const VALID_TAB_KEYS: &[&str] = &[
    TAB_LAWYERS,
    TAB_SCHEDULE,
    TAB_ACCOUNTS,
    TAB_LOGS,
    TAB_TAB_PERMISSIONS,
    TAB_BADGE,
    TAB_BRANDING,
    TAB_UPDATES,
];

/// Roles the tab matrix has a column for, in their stored form. Test-only on purpose: production code asks
/// `roles::is_valid_tab_role`, a predicate, because a list of literals silently stops matching the Host the
/// moment `roles::HOST_ROLE` changes. The tests keep this list and assert it agrees with the predicate.
#[cfg(test)]
pub const VALID_TAB_ROLES: &[&str] = &["host", "paralegal"];

/// Hard, code-defined authorization CEILING. The Host-editable matrix can only RESTRICT
/// within this set; it can never grant outside it. Effective access is
/// `tab_eligible(tab, role) && (role == "host" || matrix_enabled(role, tab))`.
/// Changing this is a code change, a review, and a deploy -- never a runtime toggle.
///
/// `accounts` and `tab_permissions` are host-only: both are privilege delegation
/// (invite creation; editing this very matrix), so they are deliberately never
/// Host-configurable for paralegal.
///
/// `branding` is host-only on the same principle: it sets the product name, palette and
/// logo for the whole instance, including the pages shown before anyone logs in. That is the
/// deployment's identity rather than casework, and a persona that can restyle every client's
/// view of the firm is holding a different kind of authority than one screening applications.
///
/// `updates` is host-only too: it shows which version the whole server runs and that it is out of date,
/// which only the person who can update the server has any use for.
///
/// MUST be kept in sync with the frontend ceiling at
/// `webrtc/src/components/SuperAdmin/tabCatalog.tsx` (`TAB_ELIGIBILITY`) -- see
/// `src/__tests__/hostdashboard/tabEligibility.parity.test.ts`. One entry per line so that
/// parity test can regex this block -- this file is deliberately excluded from `cargo fmt`
/// for exactly that reason; don't let a blanket format wrap these back onto multiple lines.
///
/// `"host"` below is the role value the JWT `role` claim and `users.role` carry.
/// The browser's own context key for the Host is still `super_admin` (frozen, see
/// `Utils/AuthContext.ts`); the parity test maps between the two.
pub const TAB_ELIGIBILITY: &[(&str, &[&str])] = &[
    (TAB_LAWYERS, &["host", "paralegal"]),
    (TAB_LOGS, &["host", "paralegal"]),
    (TAB_SCHEDULE, &["host", "paralegal"]),
    (TAB_BADGE, &["host", "paralegal"]),
    (TAB_ACCOUNTS, &["host"]),
    (TAB_TAB_PERMISSIONS, &["host"]),
    (TAB_BRANDING, &["host"]),
    (TAB_UPDATES, &["host"]),
];

/// Whether `role` is even ELIGIBLE for `tab_key` under the ceiling. This is checked before the
/// Host-editable matrix, so a tampered/stale `enabled = true` row can never grant outside it.
pub fn tab_eligible(tab_key: &str, role: &str) -> bool {
    TAB_ELIGIBILITY
        .iter()
        .find(|(t, _)| *t == tab_key)
        .is_some_and(|(_, roles)| roles.contains(&role))
}

/// One row in the full matrix, as returned by `GET /api/host/tab_permissions`.
/// `eligible` is computed server-side from `TAB_ELIGIBILITY` (never stored -- the ceiling is
/// code, not data), so the editor can render its locked cells from the server's own truth and
/// can never offer a cell the server would reject.
#[derive(Debug, Serialize, Deserialize)]
pub struct TabPermissionRow {
    pub role: String,
    pub tab_key: String,
    pub enabled: bool,
    pub eligible: bool,
}

/// One row of the bulk upsert body for `PUT /api/host/tab_permissions`.
#[derive(Debug, Deserialize)]
pub struct TabPermissionUpdate {
    pub role: String,
    pub tab_key: String,
    pub enabled: bool,
}

#[derive(Debug, Deserialize)]
pub struct UpdateTabPermissionsRequest {
    pub updates: Vec<TabPermissionUpdate>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::components::structs::roles::is_valid_tab_role;

    #[test]
    fn eligibility_covers_exactly_valid_tab_keys() {
        let mut eligibility_keys: Vec<&str> = TAB_ELIGIBILITY.iter().map(|(t, _)| *t).collect();
        let mut valid_keys: Vec<&str> = VALID_TAB_KEYS.to_vec();
        eligibility_keys.sort_unstable();
        valid_keys.sort_unstable();
        assert_eq!(
            eligibility_keys, valid_keys,
            "TAB_ELIGIBILITY must cover exactly VALID_TAB_KEYS, no more, no less"
        );

        let unique: std::collections::HashSet<&str> = eligibility_keys.iter().copied().collect();
        assert_eq!(
            unique.len(),
            eligibility_keys.len(),
            "TAB_ELIGIBILITY has a duplicate tab_key"
        );
    }

    #[test]
    fn eligibility_roles_are_all_valid_tab_roles() {
        for (tab, roles) in TAB_ELIGIBILITY {
            for role in *roles {
                assert!(
                    is_valid_tab_role(role),
                    "TAB_ELIGIBILITY[{tab}] contains unknown role {role}"
                );
            }
        }
    }

    #[test]
    fn the_stored_role_list_and_the_production_predicate_agree() {
        for role in VALID_TAB_ROLES {
            assert!(
                is_valid_tab_role(role),
                "{role} is listed but the predicate rejects it"
            );
        }
    }

    #[test]
    fn the_retired_host_name_is_eligible_for_nothing() {
        // `super_admin` is no longer a role (stage C): a token still carrying it must not pass the ceiling.
        for tab in VALID_TAB_KEYS {
            assert!(!tab_eligible(tab, "super_admin"), "{tab}");
        }
        assert!(tab_eligible("accounts", "host"));
        assert!(!tab_eligible("accounts", "paralegal"));
    }

    #[test]
    fn host_is_eligible_for_every_tab() {
        for tab in VALID_TAB_KEYS {
            assert!(
                tab_eligible(tab, "host"),
                "host must be eligible for every tab, missing: {tab}"
            );
        }
    }

    #[test]
    fn client_and_lawyer_never_eligible() {
        for tab in VALID_TAB_KEYS {
            for role in ["client", "lawyer"] {
                assert!(
                    !tab_eligible(tab, role),
                    "{role} must never be eligible for {tab}"
                );
            }
        }
    }

    /// The GitHub settings tab was removed with ticket filing; a stale key must not come back
    /// as an editable or grantable tab.
    #[test]
    fn github_config_is_not_a_tab() {
        assert!(!VALID_TAB_KEYS.contains(&"github_config"));
        assert!(TAB_ELIGIBILITY
            .iter()
            .all(|(tab, _)| *tab != "github_config"));
    }

    #[test]
    fn updates_tab_is_host_only() {
        assert!(VALID_TAB_KEYS.contains(&TAB_UPDATES));
        assert!(tab_eligible(TAB_UPDATES, "host"));
        assert!(!tab_eligible(TAB_UPDATES, "paralegal"));
    }

    #[test]
    fn accounts_and_tab_permissions_are_host_only() {
        for tab in [TAB_ACCOUNTS, TAB_TAB_PERMISSIONS] {
            {
                let role = "paralegal";
                assert!(
                    !tab_eligible(tab, role),
                    "{tab} must stay host-only, {role} is ineligible"
                );
            }
        }
    }
}
