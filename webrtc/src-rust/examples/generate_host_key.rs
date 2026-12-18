//! Generate a per-Host operator Nostr keypair for badge attestation signing.
//!
//! Run once per Host at deploy time:
//!     cargo run --example generate_host_key
//!
//! Put the printed `nsec` in the Host's env as `HOST_OPERATOR_NSEC` (secret —
//! never commit, never log). The printed `npub` is public: it becomes the
//! `verified_by` value on every badge this Host issues, so it can be published /
//! announced. This key is the Host's institutional signing identity and should
//! stay stable for the life of the Host — do NOT reuse a person's personal login
//! nsec (those are client-only and rotate when staff change).

use nostr::prelude::*;

fn main() {
    let keys = Keys::generate();
    let nsec = keys
        .secret_key()
        .to_bech32()
        .expect("nsec bech32 encoding");
    let npub = keys.public_key().to_bech32().expect("npub bech32 encoding");

    println!("HOST_OPERATOR_NSEC (SECRET — put in .env, never commit):");
    println!("  {nsec}");
    println!();
    println!("verified_by npub (public — safe to publish/announce):");
    println!("  {npub}");
}
