import React from "react";
import GavelIcon from "@mui/icons-material/Gavel";
import CalendarMonthIcon from "@mui/icons-material/CalendarMonth";
import GroupAddIcon from "@mui/icons-material/GroupAdd";
import ArticleIcon from "@mui/icons-material/Article";
import TuneIcon from "@mui/icons-material/Tune";
import MilitaryTechIcon from "@mui/icons-material/MilitaryTech";
import PaletteIcon from "@mui/icons-material/Palette";
import SystemUpdateAltOutlinedIcon from "@mui/icons-material/SystemUpdateAltOutlined";
import { AuthContextRole } from "../Utils/AuthContext";

/**
 * Leaf module: the code-defined universe of Host Dashboard tabs, their metadata, and the
 * hard authorization CEILING that bounds what the Host-editable `persona_tab_permissions`
 * matrix can grant. Deliberately imports no components (see SuperAdminMain.tsx's
 * TAB_RENDERERS for those) so both SuperAdminMain and TabPermissionsEditor can import this
 * without a cycle.
 *
 * `tickets` and `techadmin_calendar` were removed along with the Tech Admin role (issue #272 /
 * AD-100). Ticket filing and the GitHub settings tab went later: the phone app's crash report
 * opens a pull request on gitworkshop instead.
 *
 * MUST be kept in sync with the Rust ceiling at
 * `webrtc/src-rust/src/components/structs/tab_permissions.rs` (`TAB_ELIGIBILITY`) — see
 * `src/__tests__/hostdashboard/tabEligibility.parity.test.ts`.
 */

export const TAB_ORDER = [
  "lawyers",
  "schedule",
  "logs",
  "accounts",
  "tab_permissions",
  "badge",
  "branding",
  "updates",
] as const;

export type TabKey = (typeof TAB_ORDER)[number];

export const TAB_META: Record<TabKey, { label: string; icon: React.ReactNode; path: string }> = {
  lawyers: { label: "Lawyer Onboarding", icon: <GavelIcon />, path: "/host/lawyers" },
  schedule: {
    label: "Calendar",
    icon: <CalendarMonthIcon />,
    path: "/host/schedule",
  },
  accounts: { label: "Accounts", icon: <GroupAddIcon />, path: "/host/accounts" },
  logs: { label: "Server Logs", icon: <ArticleIcon />, path: "/host/logs" },
  tab_permissions: {
    label: "Tab Permissions",
    icon: <TuneIcon />,
    path: "/host/permissions",
  },
  badge: { label: "My Badge", icon: <MilitaryTechIcon />, path: "/host/badge" },
  branding: { label: "Branding", icon: <PaletteIcon />, path: "/host/branding" },
  updates: { label: "Updates", icon: <SystemUpdateAltOutlinedIcon />, path: "/host/updates" },
};

/**
 * Hard, code-defined authorization ceiling. The Host-editable matrix can only RESTRICT
 * within this set; it can never grant outside it. `super_admin` is in every list and is
 * always unconditionally allowed (see TabPermissionsEditor's read-only column) — this array
 * is what the ProtectedRoute `allowedRoles` prop is derived from, so it doubles as coarse
 * defense-in-depth alongside the fine-grained matrix.
 *
 * `accounts` and `tab_permissions` are Super-Admin-only: both are privilege delegation (invite
 * creation; editing this very matrix), so they are deliberately never Host-configurable and are
 * excluded from the TabPermissionsEditor grid (see TabPermissionsEditor.tsx). `branding` joins them because it sets
 * the product name, palette and logo for the whole instance, including the pages shown before
 * anyone logs in -- that is the deployment's identity, not casework. `updates` joins them because it shows
 * the server's version and how to update it, which only whoever runs the server can act on.
 *
 * `"super_admin"` below is the browser's own context key for the Host (`AuthContextRole`), not the "Host"
 * product/UI term and no longer the role value on the wire: since stage C the server stores and mints `host`,
 * and `normalizeWireRole` in `Utils/AuthContext.ts` maps what it receives onto this key. The parity test
 * (`tabEligibility.parity.test.ts`) regexes the Rust `TAB_ELIGIBILITY` and applies that same mapping, so the
 * two stay in lockstep. See the boundary note on `AuthContextRole` and `webrtc/docs/Change-Code-docs.md`.
 */
export const TAB_ELIGIBILITY: Record<TabKey, readonly AuthContextRole[]> = {
  lawyers: ["super_admin", "paralegal"],
  logs: ["super_admin", "paralegal"],
  schedule: ["super_admin", "paralegal"],
  badge: ["super_admin", "paralegal"],
  accounts: ["super_admin"],
  tab_permissions: ["super_admin"],
  branding: ["super_admin"],
  updates: ["super_admin"],
};

/** Tab keys that are Host-configurable per role (i.e. not Super-Admin-only). Drives the
 * TabPermissionsEditor grid — computed, not a second hardcoded list. */
export const CONFIGURABLE_TAB_KEYS: readonly TabKey[] = TAB_ORDER.filter((key) =>
  TAB_ELIGIBILITY[key].some((role) => role !== "super_admin")
);

/** One entry per Host Dashboard route, used to generate the `Routes.tsx` route list and to
 * keep each route's `allowedRoles` in lockstep with the ceiling. Every tab falls back to
 * `/host/login` -- the per-tab override this used to need (`techadmin_calendar` ->
 * `/techadmin/login`) went away with that tab. */
export const HOST_ROUTES: Array<{ path: string; tabKey: TabKey; fallbackPath: string }> =
  TAB_ORDER.map((tabKey) => ({
    path: TAB_META[tabKey].path,
    tabKey,
    fallbackPath: "/host/login",
  }));