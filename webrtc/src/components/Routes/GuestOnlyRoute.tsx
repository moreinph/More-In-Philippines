// Keeps signed-in people off the login and sign-up pages and sends them where they belong: back to
// the page that sent them there when it says so, otherwise their own home. It goes wrong as a
// signed-in client landing on the full portal instead of the booking they were making.
// This runs when someone opens /login or /signup, or is sent there by a page in the app.

import React, { useEffect, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import api from "../Utils/apiClient";
import { type AuthContextRole, getActiveAuthContext, normalizeWireRole } from "../Utils/AuthContext";
import { useTokenState } from "../States/AuthStates";
import { sanitizeRedirect } from "../Auth/loginPolicy";

interface GuestOnlyRouteProps {
  children: React.ReactElement;
  fallbackPath?: string;
  /**
   * Per-role destinations for an already-authenticated visitor. Pass `ROLE_HOME` from
   * `Auth/loginPolicy` — the unified login page is reachable by every persona, so a single
   * `fallbackPath` can't say where each of them belongs. Falls back to `fallbackPath` for any
   * role not listed.
   */
  roleFallbacks?: Partial<Record<string, string>>;
}

/** Renders children only if /api/verify_bearer fails; otherwise redirects authenticated users. */
const GuestOnlyRoute: React.FC<GuestOnlyRouteProps> = ({
  children,
  fallbackPath = "/",
  roleFallbacks,
}) => {
  const location = useLocation();
  const [isGuest, setIsGuest] = useState<boolean | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [approvalStatus, setApprovalStatus] = useState<string | null>(null);

  useEffect(() => {
    api
      .get(`/api/verify_bearer`)
      .then((resp) => {
        const normalized = resp?.data?.role ? normalizeWireRole(resp.data.role) : null;
        if (
          (normalized === "client" || normalized === "lawyer" || normalized === "super_admin" || normalized === "paralegal") &&
          !getActiveAuthContext()
        ) {
          useTokenState.getState().setAuthContext(normalized as AuthContextRole);
        }
        setRole(normalized);
        setApprovalStatus(resp?.data?.approval_status ?? null);
        setIsGuest(false);
      })
      .catch(() => setIsGuest(true));
  }, []);

  if (isGuest === null) {
    return null;
  }

  if (!isGuest) {
    // A lawyer who isn't approved yet (pending/rejected) goes to /profile instead of
    // ROLE_HOME.lawyer ("/admin/dashboard") — that route requires approval, so sending
    // them there would just bounce back here via ProtectedRoute's own approval check,
    // looping. Approved lawyers and every other role fall through to the generic
    // per-role map (`ROLE_HOME`), which is now just one entry per role rather than a
    // hardcoded `lawyer -> /admin/dashboard` special case here.
    const params = new URLSearchParams(location.search);
    const redirect = sanitizeRedirect(params.get("redirect"));
    const askedRole = params.get("role");
    // A page that sent an already signed-in user here (e.g. Book inside /app) gets them back,
    // keeping its /app prefix. Only for the role it asked for, never this page itself (a loop).
    const returnTo =
      redirect &&
      role &&
      (!askedRole || normalizeWireRole(askedRole) === role) &&
      redirect.split(/[?#]/, 1)[0] !== location.pathname
        ? redirect
        : null;
    const resolvedFallback =
      role === "lawyer" && approvalStatus !== "approved"
        ? "/profile"
        : returnTo ?? (role && roleFallbacks?.[role]) ?? fallbackPath;
    return (
      <Navigate
        to={resolvedFallback}
        replace
        state={{ from: location.pathname }}
      />
    );
  }

  return children;
};

export default GuestOnlyRoute;