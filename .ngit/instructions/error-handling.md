---
applyTo: |
  webrtc/src-rust/src/**/*.rs
  webrtc/paywall-server/src/**/*.rs
  webrtc/src/**/*.ts
  webrtc/src/**/*.tsx
---

# MoreInLaw - Online — Error Handling Instructions

> These instructions are scoped to all Rust backend, paywall server, and React/TypeScript frontend files.
> They encode mandatory error handling patterns specific to the MoreInLaw - Online codebase.
> Follow them when writing new code or modifying existing files, especially with your preferred coding agent.

---

## 1. Project Context

MoreInLaw - Online is a legal collaboration platform with three distinct runtime targets:

| Target | Location | Framework |
|---|---|---|
| **Main Rust backend** | `webrtc/src-rust/` | Actix-Web + SQLx + tracing |
| **Paywall server** | `webrtc/paywall-server/` | Actix-Web + SQLx + BTCPay Server |
| **React frontend** | `webrtc/src/` | React 18 + TypeScript + Axios |

**Why error handling matters here specifically:**
- Auth failures can silently leave users in a broken half-authenticated state (Nostr challenge-response + JWT rotation).
- Document editing sessions involve WebRTC peer connections, Yjs CRDT sync, and WebSocket relay — any silent failure drops real-time collaboration without user feedback.
- Lightning payment flows must surface invoice/webhook errors to users immediately; silent failures cause perceived payment loss.
- The app runs under TLS in production. Startup misconfiguration (missing certs, missing `DATABASE_URL`) must be loud and fast; runtime handler errors must never crash the process.

---

## 2. Shared API Error Contract

Both Rust backends and the frontend must agree on a single JSON error shape. All error HTTP responses from handlers **must** use this structure:

```json
{
  "error": "Human-readable message",
  "code": "MACHINE_READABLE_CODE",
  "details": { }
}
```

- `error` — required, always a string, safe to show to the end user.
- `code` — optional machine-readable slug (e.g. `"CHALLENGE_NOT_FOUND"`, `"DB_ERROR"`, `"INVALID_SIGNATURE"`). Used for frontend error-code branching.
- `details` — optional, include only non-sensitive context (never stack traces, never raw SQL errors).

### TypeScript interface (add to `webrtc/src/components/Utils/apiClient.ts` or a shared types file)

```ts
export interface ApiError {
  error: string;
  code?: string;
  details?: Record<string, unknown>;
}

/** Type-narrow an Axios error to ApiError */
export function extractApiError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as ApiError | undefined;
    return data?.error ?? err.message ?? "An unexpected error occurred.";
  }
  if (err instanceof Error) return err.message;
  return "An unexpected error occurred.";
}
```

### HTTP status → error category mapping

| Status | Meaning | Example `code` |
|---|---|---|
| 400 | Bad request / validation | `"INVALID_INPUT"` |
| 401 | Auth required / token expired | `"UNAUTHORIZED"` |
| 403 | Authenticated but not allowed | `"FORBIDDEN"` |
| 404 | Resource not found | `"NOT_FOUND"` |
| 409 | Conflict (duplicate, already exists) | `"CONFLICT"` |
| 422 | Semantic validation failure | `"UNPROCESSABLE"` |
| 429 | Rate limited | `"RATE_LIMITED"` |
| 500 | Unexpected server error | `"INTERNAL_ERROR"` |
| 502 | Upstream dependency failed | `"UPSTREAM_ERROR"` |

---

## 3. Rust Backend (`webrtc/src-rust/`)

### 3a. Use a central `ApiError` type — never raw `.unwrap()` in handlers

A single `ApiError` enum lives in `src/components/errors.rs` (via `thiserror`), covering the full set of handler error cases (`Db`, `Unauthorized`, `ChallengeNotFound`, `ChallengeMismatch`, `InvalidSignature`, `Forbidden`, `LawyerNotApproved`, `NotFound`, `BadRequest`, `InvalidNpub`, `Conflict`, `ConflictWithCode`, `InviteNotPending`, `Upstream`, `Internal`, `NotSuperAdmin`, `TokenCreation`, etc.). Add new variants there rather than reaching for `HttpResponse::...().json(...)` inline in a handler:

```rust
use actix_web::{HttpResponse, ResponseError};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ApiError {
    #[error("Database error")]
    Db(#[from] sqlx::Error),

    #[error("{0}")]
    Unauthorized(String),

    #[error("{0}")]
    NotFound(String),

    #[error("{0}")]
    BadRequest(String),

    #[error("{0}")]
    Internal(String),

    // ...additional domain-specific variants as needed
}

impl ResponseError for ApiError {
    fn error_response(&self) -> HttpResponse {
        use ApiError::*;
        let (status, code) = match self {
            Db(_)       => (actix_web::http::StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR"),
            Unauthorized(_) => (actix_web::http::StatusCode::UNAUTHORIZED, "UNAUTHORIZED"),
            NotFound(_) => (actix_web::http::StatusCode::NOT_FOUND, "NOT_FOUND"),
            BadRequest(_) => (actix_web::http::StatusCode::BAD_REQUEST, "INVALID_INPUT"),
            Internal(_) => (actix_web::http::StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR"),
            _ => (actix_web::http::StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR"),
        };
        // Never leak raw DB/internal error text — log it, return a generic message for those variants.
        HttpResponse::build(status).json(serde_json::json!({
            "error": self.to_string(),
            "code": code
        }))
    }
}
```

Handler return type becomes `Result<HttpResponse, ApiError>` and errors propagate with `?`. See `src/components/errors.rs` for the authoritative, current variant list — it is the source of truth, not this snippet.

### 3b. Logging — always use `tracing`, never `println!` / `eprintln!`

The backend already initialises `tracing` in `main.rs` with `EnvFilter` and JSON/pretty output. Use it consistently:

```rust
// ✅ Correct
tracing::error!(user_id = %user.id, err = %e, "DB error inserting refresh token");
tracing::warn!(npub = %form.npub, "Challenge not found or expired");
tracing::info!(room_id = %room_id, "User joined room");

// ❌ Wrong — bypasses the structured log pipeline
println!("User found: ...");
eprintln!("DB error: {:?}", e);
```

Include relevant context fields (user IDs, npubs, room IDs) so logs are searchable.

### 3c. Mutex poison recovery

`.lock().unwrap()` panics if the Mutex is poisoned by a previous thread panic. Use `.unwrap_or_else` to recover:

```rust
// ✅ Correct
let mut challenges = challenges
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner());

// ❌ Wrong — will panic on poisoned lock
let mut challenges = challenges.lock().unwrap();
```

### 3d. Startup `.expect()` is acceptable — handler `.unwrap()` is not

These are intentionally loud startup failures (misconfiguration should crash fast):
- `std::env::var("DATABASE_URL").expect("DATABASE_URL not set")` ✅
- `PgPoolOptions::new().connect(&db_url).await.expect("DB connection failed")` ✅
- SSL acceptor setup in `main.rs` ✅

These are **not** acceptable anywhere inside a handler, service, or helper:
```rust
// ❌ In any async fn handler or service
some_option.unwrap()
some_result.unwrap() 
mutex.lock().unwrap()
```

### 3e. Never use `panic!()` inside handler match arms

```rust
// ❌ Anti-pattern (previously found in lawyer_auth.rs; already fixed there)
Err(e) => panic!("unexpected error: {:?}", e),

// ✅ Replace with
Err(e) => {
    tracing::error!(err = %e, "Unexpected error in handler");
    return HttpResponse::InternalServerError().json(serde_json::json!({
        "error": "Internal server error",
        "code": "INTERNAL_ERROR"
    }));
}
```

### 3f. Consistent response format — no `.body("plain text")` for errors

```rust
// ❌ Breaks the API contract
HttpResponse::InternalServerError().body("Failed to create access token")

// ✅ Correct
HttpResponse::InternalServerError().json(serde_json::json!({
    "error": "Failed to create access token",
    "code": "TOKEN_CREATION_FAILED"
}))
```

---

## 4. Paywall Server (`webrtc/paywall-server/`)

The paywall server already uses `.json()` error responses in `handlers/invoice.rs` — this is the correct pattern. Extend it consistently to all handlers.

### 4a. Same Rust rules apply

All rules from Section 3 apply equally here: `AppError` type, `tracing` logging, no `.unwrap()` in handlers, no `panic!()`.

### 4b. Replace `eprintln!`/`println!` with `tracing`

```rust
// ❌
eprintln!("Payment forwarding error: {:?}", e);

// ✅
tracing::error!(err = %e, "Payment forwarding failed");
```

### 4c. Handle `.unwrap()` on `Option` values in `probono.rs`

```rust
// ❌ Panics if key is absent
let value = map.get("key").unwrap();

// ✅
let value = map.get("key").ok_or_else(|| AppError::BadRequest("Missing required field".into()))?;
```

### 4d. Propagate forwarding errors to the HTTP response

When `forwarder.rs` fails mid-request, the error must be returned to the client — not only logged:

```rust
// ❌ Silent failure — client receives no error
if let Err(e) = forward_payment(...).await {
    eprintln!("Forwarding failed: {:?}", e);
}

// ✅ Surface the failure
forward_payment(...).await.map_err(|e| {
    tracing::error!(err = %e, "Payment forwarding failed");
    AppError::Internal("Payment forwarding failed".into())
})?;
```

---

## 5. React/TypeScript Frontend (`webrtc/src/`)

### 5a. Every `catch` block must call `showAlert` — never console-only

`showAlert` is exported from `webrtc/src/components/Utils/AlertContext.tsx`. Use it in every component-level error handler to surface failures to the user.

```ts
import { showAlert } from "../Utils/AlertContext";

// ✅ Correct
} catch (err) {
  const message = extractApiError(err);   // use the helper from Section 2
  showAlert(message, "danger");
  console.error("[ComponentName] error:", err);
}

// ❌ Console only — user sees nothing
} catch (error) {
  console.error("Error loading rooms:", error);
}

// ❌ Completely empty — hides all failures
} catch {}
```

The `console.error` call may stay alongside `showAlert` for developer debugging but must never be the only response.

### 5b. Never write empty `catch` blocks

```ts
// ❌ Swallows all errors silently
el.play().catch(() => {});

// ✅ At minimum log the failure
el.play().catch((err) => {
  console.warn("[VideoConference] autoplay blocked:", err);
});

// ✅ Better — inform the user if actionable
el.play().catch((err) => {
  console.warn("[VideoConference] autoplay blocked:", err);
  showAlert("Video playback was blocked by your browser. Please interact with the page.", "warning");
});
```

### 5c. Route guards must log auth check failures

```ts
// ❌ Silent — swallows network errors as if they are auth failures
.catch(() => setIsAuth(false));

// ✅ Distinguish unexpected errors from known auth failures
.catch((err) => {
  console.error("[ProtectedRoute] auth check failed:", err);
  setIsAuth(false);
});
```

### 5d. Add a global unhandled rejection handler in `main.tsx`

```ts
window.addEventListener("unhandledrejection", (event) => {
  console.error("[GlobalHandler] Unhandled promise rejection:", event.reason);
  // Only show alert for non-cancelled, non-auth errors to avoid noise
  if (event.reason?.response?.status !== 401) {
    showAlert("An unexpected error occurred. Please refresh the page.", "danger");
  }
});
```

### 5e. Add a React error boundary at the `<App>` level

Create `webrtc/src/components/ErrorBoundary.tsx`:

```tsx
import React from "react";
import { showAlert } from "./Utils/AlertContext";

interface State { hasError: boolean }

export class ErrorBoundary extends React.Component<React.PropsWithChildren, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("[ErrorBoundary] Render error:", error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="d-flex flex-column align-items-center justify-content-center vh-100">
          <h4>Something went wrong.</h4>
          <p>Please refresh the page. If the issue persists, contact support.</p>
        </div>
      );
    }
    return this.props.children;
  }
}
```

Wrap `<App />` in `main.tsx`:

```tsx
<ErrorBoundary>
  <App />
</ErrorBoundary>
```

### 5f. Use `extractApiError` to type-narrow Axios errors

```ts
// ✅ Correct — handles Axios, Error, and unknown shapes
} catch (err) {
  const message = extractApiError(err);
  showAlert(message, "danger");
}

// ❌ Unsafe — may throw if err is not an Error instance
} catch (err) {
  showAlert((err as Error).message, "danger");
}
```

---

## 6. WebRTC / Video / Media Errors

### 6a. `getUserMedia` failures must show actionable messages

```ts
// ✅
try {
  stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
} catch (err) {
  if (err instanceof DOMException) {
    if (err.name === "NotAllowedError") {
      showAlert("Camera/microphone access was denied. Please allow permissions in your browser settings.", "warning");
    } else if (err.name === "NotFoundError") {
      showAlert("No camera or microphone found. Please connect a device and try again.", "warning");
    } else {
      showAlert(`Media error: ${err.message}`, "danger");
    }
  }
  console.error("[VideoConference] getUserMedia failed:", err);
}
```

### 6b. ICE connection failure must not be silent

```ts
peer.on("error", (err) => {
  console.error("[Peer] connection error:", err);
  showAlert("Video connection failed. Please refresh the page to reconnect.", "danger");
});

// For native RTCPeerConnection
peerConnection.addEventListener("iceconnectionstatechange", () => {
  if (peerConnection.iceConnectionState === "failed") {
    console.error("[ICE] connection failed");
    showAlert("Video connection was lost. Please refresh to reconnect.", "warning");
  }
});
```

### 6c. WebSocket errors must be surfaced

```ts
socket.onerror = (event) => {
  console.error("[WebSocket] error:", event);
  showAlert("Connection to the session server was lost. Attempting to reconnect...", "warning");
};
```

### 6d. Autoplay `.catch` — never empty

See Section 5b. Autoplay blocks are browser-imposed and must at least be logged.

---

## 7. Nostr Integration Errors

### 7a. Always guard `window.nostr` before calling it

```ts
// ✅
if (!window.nostr) {
  showAlert("No Nostr extension found. Please install nos2x or another Nostr signer.", "warning");
  return;
}
const signedEvent = await window.nostr.signEvent(event);

// ❌ Will throw TypeError if extension is absent
const signedEvent = await window.nostr.signEvent(event);
```

### 7b. Wrap all signing operations in try/catch

```ts
try {
  const signedEvent = await window.nostr.signEvent(event);
} catch (err) {
  console.error("[Nostr] signing failed:", err);
  showAlert("Signing was rejected or failed. Please try again.", "danger");
  return;
}
```

### 7c. Relay connection errors must be surfaced

```ts
relay.on("error", (err) => {
  console.error("[Nostr relay] connection error:", err);
  showAlert("Nostr relay connection failed. Some features may be unavailable.", "warning");
});
```

### 7d. `nsec` input — wrap key operations defensively

```ts
try {
  const pubkey = getPublicKey(nsec);
} catch (err) {
  showAlert("Invalid private key. Please check your nsec and try again.", "danger");
  console.error("[Auth] invalid nsec:", err);
  return;
}
```

---

## 8. Anti-patterns — Banned

| Anti-pattern | Reason | Fix |
|---|---|---|
| `.unwrap()` in any Rust handler or service | Panics crash the thread | Use `?` with `AppError` |
| `panic!()` inside a match arm in a handler | Instant process crash | Return `Err(AppError::...)` or `HttpResponse::InternalServerError()` |
| `println!` / `eprintln!` in Rust handlers | Bypasses structured logging | Use `tracing::info!` / `tracing::error!` |
| `.body("plain text")` for error responses | Breaks the API contract | Use `.json(serde_json::json!({ "error": "...", "code": "..." }))` |
| Empty `catch` blocks in TypeScript: `catch {}` or `.catch(() => {})` | Hides all failures | Log at minimum; call `showAlert` if user-actionable |
| `console.error` without `showAlert` in component code | User never sees the error | Always pair with `showAlert` |
| `(err as Error).message` without type check | Throws on non-Error rejections | Use `extractApiError(err)` |
| `window.nostr.signEvent(...)` without existence check | TypeError if no extension | Guard with `if (!window.nostr)` |
| Returning sensitive details in API error responses (SQL errors, stack traces) | Information leakage | Log internally, return generic `"code": "INTERNAL_ERROR"` to client |

---

## 9. Known Hotspots from Audit

The following locations were identified during the initial codebase audit as needing fixes. When editing these files, apply the patterns above:

### Rust Backend (`src-rust`)

- **`src/components/authentication/lawyer_auth.rs`** — the `panic!()` and `eprintln!`/`println!` calls previously here have been removed; this file is now clean. (Its `HttpResponse::Ok().body("OK")` at line ~717 is a success response, not an error, so it's not a contract violation.)
- **`src/main.rs` (lines ~163–169)** — SSL certificate setup uses `.unwrap()`. These are startup-context calls where `.expect("SSL cert missing: check TLS_CERT_PATH env var")` is acceptable, but the error message should be descriptive enough to diagnose immediately.
- **`src/components/authentication/global_auth.rs` (line ~204)** — `.lock().unwrap()` on the challenge `Mutex` (this call moved here from `client_auth.rs`, which no longer holds any mutex code). Replace with `.unwrap_or_else(|p| p.into_inner())`.
- Remaining `println!` calls needing conversion to `tracing`: `src/components/authentication/global_auth.rs:950`, `src/components/websockets/video_conference.rs:760`.

### Paywall Server (`paywall-server`)

- **`src/handlers/probono.rs` (lines ~234, 240, 583–584)** — `.unwrap()` on `Option` values from map lookups; convert to `ok_or_else(...)` + `AppError`.

### React Frontend (`src/`)

- **`src/components/Routes/ProtectedRoute.tsx` (line ~25)** — `.catch(() => setIsAuth(false))` swallows all errors silently. Add `console.error` at minimum.
- **`src/components/Routes/GuestOnlyRoute.tsx` (line ~22)** — same pattern as above.
- **`src/components/Video/DeviceSettingsDialog.tsx` (line ~299), `JoinSessionPreview.tsx` (line ~231)** — `el.play().catch(() => {})` empty autoplay catch. Replace per Section 6d.
- **`src/components/Client/Home.tsx` (line ~34)** — completely empty `catch {}` block during room loading. User sees a blank list with no explanation.

---

## 10. Reference — Existing Good Patterns to Follow

These files already demonstrate correct patterns and should be used as reference when writing new code:

- **`webrtc/src/components/Utils/apiClient.ts`** — the Axios interceptor with 401 token refresh + request queuing is the correct pattern for auth error recovery. Do not duplicate this logic in individual components.
- **`webrtc/src/components/Utils/AlertContext.tsx`** — `showAlert(message, variant)` and `showConfirm(title, text)` are the only approved ways to surface errors to the user. Import via `useAlert()` hook or direct import.
- **`webrtc/paywall-server/src/handlers/invoice.rs`** — structured `.json()` error responses with `"error"` and `"wait_seconds"` fields are the correct paywall error response style.
- **`webrtc/src-rust/src/main.rs` `init_logging()`** — the `tracing_subscriber` setup with `EnvFilter` and JSON/pretty format toggle is the approved logging initialisation pattern.
