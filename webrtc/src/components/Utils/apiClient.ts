import axios, { AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { API_URL } from '../../config/api';
import { useTokenState } from '../States/AuthStates';
import { useServerStatusState } from '../States/ServerStatusState';
import { jwtDecode } from 'jwt-decode';
import { getActiveAuthContext, normalizeWireRole, type AuthContextRole } from './AuthContext';

export interface ApiError {
  error: string;
  code?: string;
  details?: Record<string, unknown>;
}

/**
 * Safely extracts a user-facing error message from Axios and unknown errors.
 *
 * Only trusts a raw string response body when the request was made against our own
 * API (base URL === API_URL) — that's the one place the string-body fallback is safe,
 * since our backend's JSON error contract can still be preceded by a plain-text response
 * from Actix's own default error pages. Requests to other origins (e.g. direct-to-S3
 * presigned PUT/GET calls) never get their response body surfaced verbatim: a third-party
 * error body (S3's XML error responses, which can include the access key ID) is not
 * something we control the shape or safety of, so it must never be displayed as-is.
 */
export function extractApiError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data;
    const isOwnApi = err.config?.baseURL === API_URL;
    if (isOwnApi && typeof data === 'string' && data.trim().length > 0) {
      return data.trim();
    }
    if (data && typeof data === 'object' && 'error' in data) {
      return (data as ApiError).error ?? err.message ?? 'An unexpected error occurred.';
    }
    if (!isOwnApi && typeof data === 'string' && data.trim().length > 0) {
      // Third-party (e.g. direct-to-S3) error body — log the full detail for debugging,
      // but never display it: we don't control its shape or safety (it can contain
      // request internals like an access key ID). The UI only gets the HTTP status.
      console.error('Non-API request failed:', { url: err.config?.url, status: err.response?.status, body: data });
      return err.response?.status
        ? `Request failed (HTTP ${err.response.status}). Please try again.`
        : (err.message ?? 'An unexpected error occurred.');
    }
    return err.message ?? 'An unexpected error occurred.';
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'An unexpected error occurred.';
}

/**
 * Extracts the machine-readable `code` slug from an API error, for the cases where the UI has
 * to branch on *why* a request failed rather than just show the message (e.g. distinguishing
 * `ACCOUNT_HAS_HISTORY` from any other 409 so the caller can offer "deactivate instead").
 *
 * Returns `undefined` when the response carried no code — always pair it with
 * `extractApiError` for the human-facing text rather than switching on the code alone.
 */
export function extractApiErrorCode(err: unknown): string | undefined {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data;
    if (data && typeof data === 'object' && 'code' in data) {
      const code = (data as ApiError).code;
      return typeof code === 'string' ? code : undefined;
    }
  }
  return undefined;
}

// Create an axios instance for API calls. We don't set withCredentials here because
// normal API calls should use the in-memory access token. Only the refresh call uses
// the HTTP-only refresh cookie and sets withCredentials: true.
/**
 * Axios instance for API calls.
 * 
 * Configured with a base URL and default `withCredentials: false`.
 * Authentication is handled via a request interceptor that attaches the Bearer token.
 */
const api = axios.create({
  baseURL: API_URL,
  withCredentials: false,
});

/** Request interceptor: attaches Bearer token from Zustand store when present. */
api.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const headerContext = config.headers['X-Auth-Context'];
  const activeContext = headerContext || useTokenState.getState().authContext || getActiveAuthContext();

  // The `if (!config.headers) config.headers = {}` guard that used to sit here is gone. Axios
  // v1 normalises `headers` into an `AxiosHeaders` instance before request interceptors run, so
  // it was already unreachable — and a bare `{}` is not assignable to `AxiosRequestHeaders`
  // anyway, which is what made the parameter need `any` in the first place.
  if (activeContext) {
    config.headers['X-Auth-Context'] = activeContext;
  }

  const token = useTokenState.getState().accessToken;
  if (token) {
    config.headers['Authorization'] = `Bearer ${token}`;
  }
  return config;
});

// Response interceptor: if we get 401, try to refresh using the refresh cookie.
// The refresh endpoint must be implemented server-side to read the HTTP-only
// refresh cookie and return a new access token in JSON { token: "..." }.
// One refresh at a time, shared by every caller: the refresh token rotates, so a second request
// is refused, and a caller handed the stored token instead would reconnect with the token that
// had just expired (after a deploy every socket reconnects at once).
let refreshInFlight: Promise<string | null> | null = null;

/**
 * Calls the refresh endpoint with HTTP-only cookie; on success stores new access token in Zustand and returns it.
 * @returns New access token or null if refresh failed
 */
// Same key as Guest/guestSession.ts's GUEST_SESSION_KEY; inlined because that module imports this
// one, and a guest's renew must work before anything else of the guest flow is loaded.
const GUEST_SESSION_KEY = 'moreinlaw.guestSession';

export const isGuestTab = (): boolean => {
  try { return sessionStorage.getItem(GUEST_SESSION_KEY) !== null; } catch { return false; }
};

const decodeClaims = (token: string | null): { role?: string; exp?: number } | null => {
  if (!token) return null;
  try { return jwtDecode<{ role?: string; exp?: number }>(token); } catch { return null; }
};

/** When the access token expires, in epoch ms; null when it can't be read. */
export const tokenExpiryMs = (token: string | null): number | null => {
  const exp = decodeClaims(token)?.exp;
  return typeof exp === 'number' ? exp * 1000 : null;
};

// The tab's stored context can be gone while its token is still good (Room 22, 2026-12-16: the
// refresh then gave up without a request and the call lost every socket on the next reconnect).
// The token says which account it belongs to, and the refresh cookie is named after that role.
const contextFromToken = (token: string | null): AuthContextRole | null => {
  const role = decodeClaims(token)?.role;
  if (!role) return null;
  const context = normalizeWireRole(role);
  return context === 'lawyer' || context === 'client' || context === 'super_admin' || context === 'paralegal'
    ? context
    : null;
};

/**
 * A guest has no refresh cookie, so the login refresh always fails for them, and failing clears
 * the token: a guest still knocking (whose room sockets are refused until admitted) then lost
 * their session and could never join after the lawyer let them in. A guest renews through the
 * guest endpoint instead and keeps its token on failure; the renew hook decides when a visit is over.
 */
async function attemptGuestRenew(): Promise<string | null> {
  const current = useTokenState.getState().accessToken;
  if (!current) return null;
  try {
    const resp = await axios.post(`${API_URL}/api/guest/renew`, {}, {
      timeout: 8000,
      headers: { Authorization: `Bearer ${current}` },
    });
    const newToken = resp.data?.token;
    if (newToken) {
      useTokenState.getState().setAccessToken(newToken);
      return newToken;
    }
  } catch {
    // Kept as is: a dropped renew is retried by the next ping, a closed link ends the visit there.
  }
  return current;
}

async function attemptRefresh(requested?: string): Promise<string | null> {
  if (isGuestTab()) return attemptGuestRenew();
  const context = requested || contextFromToken(useTokenState.getState().accessToken);
  if (!context) {
    return null;
  }

  try {
    // Use a plain axios call that does not use this interceptor to avoid loops.
    const resp = await axios.post(
      `${API_URL}/api/login/refresh`,
      {},
      {
        withCredentials: true,
        timeout: 8000,                       // a hung refresh must not wedge the lock
        headers: {
          'X-Auth-Context': context,
        },
      }
    );

    // Expect { token: string }
    const newToken = resp.data?.token;
    if (newToken) {
      useTokenState.getState().setAccessToken(newToken);
      return newToken;
    }
  } catch (err) {
    // Only the server refusing the cookie ends the session. No answer at all is a server that is
    // down or restarting (a deploy), and wiping the token then would sign the tab out for good.
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 401 || status === 403) useTokenState.getState().clearAccessToken();
    return null;
  }
  return null;
}

// Cleared however the refresh settles: one that never settled once left every later 401 queued
// forever (the payment-confirm hang); attemptRefresh's timeout bounds how long that can be.
function refreshOnce(context?: string): Promise<string | null> {
  refreshInFlight ??= attemptRefresh(context).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

/**
 * Refresh the access token now, for callers that are not axios requests.
 *
 * The interceptor below only refreshes *reactively*, off a 401. That is fine for REST, but
 * a WebSocket carries its token in the connect URL and gets no 401 to react to — a session
 * past the one-hour token lifetime would reconnect with a dead token and be rejected forever.
 * See `createAuthedProvider` in `yjsProvider.ts` and `tokenRenewal.ts`.
 */
export async function refreshAccessToken(): Promise<string | null> {
  const state = useTokenState.getState();
  return refreshOnce(state.authContext || getActiveAuthContext() || undefined);
}

// Short enough that a token this close to expiry is renewed before the socket upgrade checks it.
const RECONNECT_MIN_LIFETIME_MS = 30_000;

/** The token a socket should connect with: the stored one, renewed first if it is (nearly) expired. */
export async function tokenForReconnect(): Promise<string> {
  const stored = useTokenState.getState().accessToken;
  if (!stored) return '';
  const expiry = tokenExpiryMs(stored);
  if (expiry === null || expiry - Date.now() > RECONNECT_MIN_LIFETIME_MS) return stored;
  return (await refreshAccessToken()) ?? useTokenState.getState().accessToken ?? '';
}

/** Response interceptor: on 401 refreshes once (shared with concurrent 401s) and retries with the new token, or rejects. */
api.interceptors.response.use(
  (response: AxiosResponse) => {
    // Any answer at all means the server is back.
    if (useServerStatusState.getState().unavailable) useServerStatusState.getState().setUnavailable(false);
    return response;
  },
  async (error) => {
    // No response, or a 503 with no JSON error body, is the proxy answering for a dead backend.
    // A 503 carrying a `code` (e.g. PAYMENTS_DISABLED) is the app talking and is not an outage.
    const noReply = !error.response && error.code === 'ERR_NETWORK';
    const proxy503 = error.response?.status === 503 && !error.response?.data?.code;
    if (noReply || proxy503) useServerStatusState.getState().setUnavailable(true);

    const originalRequest = error.config;
    if (!originalRequest) return Promise.reject(error);

    if (error.response?.status === 401) {
      const contextHeader = originalRequest?.headers?.['X-Auth-Context'] || useTokenState.getState().authContext || getActiveAuthContext();
      const newToken = await refreshOnce(contextHeader);
      if (newToken) {
        // Plain axios, so a second 401 is final rather than another refresh.
        originalRequest.headers = originalRequest.headers || {};
        originalRequest.headers['Authorization'] = `Bearer ${newToken}`;
        return axios(originalRequest);
      }
      return Promise.reject(error);
    }

    return Promise.reject(error);
  }
);

export default api;
