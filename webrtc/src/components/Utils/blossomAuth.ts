import { sha256 } from "@noble/hashes/sha256";
import { ensureServerClock, serverNowS } from "./serverClock";

/** An unsigned kind-24242 Blossom authorization event (BUD-01/02/11), before signing. */
export interface BlossomAuthEventDraft {
  kind: 24242;
  pubkey: string;
  created_at: number;
  content: string;
  tags: string[][];
}

/**
 * Signs a Blossom auth event draft. Implementations: `(draft) => finalizeEvent(draft, sk)` for
 * an nsec login, `(draft) => window.nostr.signEvent(draft)` for a NIP-07 extension.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BlossomSigner = (draft: BlossomAuthEventDraft) => Promise<any> | any;

const AUTH_TTL_SECONDS = 3600;

/** SHA-256 of `bytes`, as lowercase hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return Array.from(sha256(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Builds and signs a kind-24242 Blossom authorization event, then base64-encodes it for the
 * `Authorization: Nostr <...>` header.
 *
 * Always carries a `server` tag scoped to `serverUrl`'s host — BUD-11 warns a token without one
 * is valid on any server that accepts it — and never puts anything identifying into `content`;
 * for an encrypted attachment the whole point is that the server learns nothing about the file,
 * and there's no benefit to leaking a filename for the other (non-attachment) callers either.
 *
 * `extraTags`, if given, are appended after the standard ones -- used by chat uploads to carry
 * a `p` (recipient pubkey) tag, since the base Blossom protocol has no field for "which
 * conversation is this for" and our server's conversation-scoped `GET` (AD-101 M5) needs it.
 * Signed by the uploader, so it can't be forged onto a different conversation.
 */
export async function buildBlossomAuth(
  verb: "upload" | "get" | "restore",
  shaHex: string,
  serverUrl: string,
  pubkey: string,
  signFn: BlossomSigner,
  extraTags: string[][] = [],
): Promise<string> {
  // Read once first so any mid-session wall-clock jump invalidates the cached offset before
  // awaiting ensureServerClock(); blossom_auth.rs rejects created_at > now + 60s or expired tokens.
  serverNowS();
  await ensureServerClock();
  const created_at = serverNowS();
  const expiration = created_at + AUTH_TTL_SECONDS;
  // `.host` (not `.hostname`) so a non-default dev port (e.g. our own backend on :6969) is part
  // of the match — the server-side check must compare against the same thing.
  const server = new URL(serverUrl).host.toLowerCase();

  const draft: BlossomAuthEventDraft = {
    kind: 24242,
    pubkey,
    created_at,
    content: "",
    tags: [
      ["t", verb],
      ["x", shaHex],
      ["expiration", expiration.toString()],
      ["server", server],
      ...extraTags,
    ],
  };

  const signedEvent = await signFn(draft);
  return btoa(JSON.stringify(signedEvent));
}
