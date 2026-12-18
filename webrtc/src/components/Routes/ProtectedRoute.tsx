import React, { useEffect, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import api from "../Utils/apiClient";
import { getActiveAuthContext, normalizeWireRole } from "../Utils/AuthContext";
import { silentLogin } from "../Utils/silentReauth";
import { useTokenState } from "../States/AuthStates";
import { useTabPermissionState } from "../States/TabPermissionStates";
import ForbiddenPage from "../Misc/ForbiddenPage";

interface ProtectedRouteProps {
  children: React.ReactElement;
  fallbackPath?: string;
  condition?: boolean;
  allowedRoles?: Array<"client" | "lawyer" | "super_admin" | "paralegal">;
  /**
   * When true, a "lawyer" role also requires Super Admin approval, read from
   * `verify_bearer`'s `approval_status` (the JWT snapshot). This is a routing hint only —
   * the real boundary is the backend's `require_approved_lawyer_role`, which re-reads the
   * DB per request.
   */
  requireApproved?: boolean;
}

/** Renders children only if /api/verify_bearer succeeds; otherwise redirects to fallbackPath with location state. */
const ProtectedRoute: React.FC<ProtectedRouteProps> = ({
  children,
  fallbackPath = "/",
  allowedRoles,
  requireApproved,
}) => {
  const location = useLocation();
  const [isAuth, setIsAuth] = useState<boolean | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const { setAccessToken, setNpub, setAuthContext } = useTokenState((state) => state);

  useEffect(() => {
    let cancelled = false;

    const verify = async () => {
      const requestedContext = allowedRoles?.length === 1 ? allowedRoles[0] : undefined;

      try {
        const resp = await api.get("/api/verify_bearer", {
          headers: requestedContext ? { "X-Auth-Context": requestedContext } : undefined,
        });
        if (cancelled) return;
        const role = (resp?.data?.role ? normalizeWireRole(resp.data.role) : undefined) as
          | "client"
          | "lawyer"
          | "super_admin"
          | "paralegal"
          | undefined;
        if (allowedRoles && role && !allowedRoles.includes(role)) {
          setForbidden(true);
          setIsAuth(false);
          return;
        }
        if (requireApproved && role === "lawyer" && resp?.data?.approval_status !== "approved") {
          setIsAuth(false);
          return;
        }
        // Fresh tabs restore the session from the role cookie without going through login,
        // so record the verified role here or chat falls back to the shared legacy key.
        if (role && !getActiveAuthContext()) {
          setAuthContext(role);
        }
        setIsAuth(true);
      } catch {
        if (cancelled) return;
        // For super_admin/paralegal: attempt silent re-auth using stored nsec before giving up.
        const activeContext = getActiveAuthContext();
        if (activeContext === "super_admin" || activeContext === "paralegal") {
          const result = await silentLogin(activeContext);
          if (cancelled) return;
          if (result) {
            setAccessToken(result.token);
            setNpub(result.npub);
            setAuthContext(activeContext);
            // Silent re-auth mints a fresh token without going through `setAuthContext`, so
            // the tab-permission store's subscription (which only fires on authContext/
            // accessToken-cleared transitions) never sees this. Invalidate explicitly so a
            // store left in `status: 'error'` from the expired token recovers instead of
            // staying stuck until the user manually retries. Done unconditionally (before the
            // approval check below) so it fires on every successful re-auth, not only ones
            // that also happen to be approved.
            useTabPermissionState.getState().invalidate();
            if (!requireApproved || result.approval_status === "approved") {
              setIsAuth(true);
              return;
            }
          }
        }
        setIsAuth(false);
      }
    };

    verify();
    return () => { cancelled = true; };
  }, [allowedRoles, requireApproved, setAccessToken, setNpub, setAuthContext]);

  if (isAuth === null) {
    return null;
  }

  if (!isAuth && forbidden) {
    return <ForbiddenPage signInPath={fallbackPath} />;
  }

  if (!isAuth) {
    return (
      <Navigate
        to={fallbackPath}
        replace
        state={{ from: location.pathname }}
      />
    );
  }

  return children;
};

export default ProtectedRoute;
