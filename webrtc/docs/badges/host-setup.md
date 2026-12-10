# Host identity & badge setup

This is the identity/Nostr half of standing up a new MoreInLaw Host — generating the
per-Host operator key, configuring badge visibility, and publishing the org directory
entry that lets other Hosts (and eventually clients) verify this instance is legitimate.
For the rest of bringing up an instance (DB, TLS, object storage, etc.), see the top-level
[host-setup.md](../host-setup.md).

Every env var below lives in `webrtc/.env` (copy from `.env.example`). None of this is
required for the backend to boot — every piece is designed to degrade to "publishing
skipped, everything else still works" if left unset, so you can come back to it later.

## 1. Generate your Host operator key (`HOST_OPERATOR_NSEC`)

This key signs every event this Host authors: the kind-30777 verified-lawyer badge and the
kind-30000 host-group roster. **Generate a dedicated key per Host — never reuse a personal
login nsec, and never share it across Hosts.**

```bash
cd src-rust && cargo run --example generate_host_key
```

This prints both an `nsec` and its corresponding `npub` once. Save the `nsec` into
`HOST_OPERATOR_NSEC` in your `.env` — treat it as a secret, same as any other private key
(never commit it). The `npub` is what other Hosts/verifiers will eventually see referenced
from your org directory entry (step 3) and from every badge you issue — write it down
somewhere you can find again, since the running app never prints it back out.

If `HOST_OPERATOR_NSEC` is unset or invalid, badge/roster publishing is silently skipped —
the platform badge (the DB-record + JPEG every account gets) is unaffected either way.

## Host login account vs `HOST_OPERATOR_NSEC`

"Host" is the Super Admin **account** (`users.role = 'host'`). It is a person, who signs in with
their own key. `HOST_OPERATOR_NSEC` is not that account. It is the key of the **instance** that
Host runs, and the word "operator" is there so the two are not confused.

| | Host login account | `HOST_OPERATOR_NSEC` |
|---|---|---|
| What it is | A person's account (role `host`) | The instance's signing key |
| Where the key lives | With the person: typed in or loaded when they sign in | In the server's `.env`; nobody types it |
| Used for | Proving who the person is to this MIL - Online | Signing automatically: lawyer badges (30777), the roster, the 30779 registration |
| Created | When the account is made (`BOOTSTRAP_SUPER_ADMIN_NPUB` on first boot) | Once, with `cargo run --example generate_host_key` (step 1) |
| If it leaks | That person's account can be used | Anyone can sign badges and registrations as this Host |

- **Never use the Host's login nsec as `HOST_OPERATOR_NSEC`**, and never the other way round. They
  are two keys, and the operator key must be a dedicated one.
- The operator npub is public: it is the `p` tag in the directory entry and on every badge. The
  Host account's npub is not part of any of that.
- Rotating `HOST_OPERATOR_NSEC` does not change anyone's login; rotating the login key does not
  touch badges. See step 3 for what a rotated operator key means to the maintainer.

## Which key is which

Two different Nostr keys appear in the directory, and the MoreInLaw phone app trusts only one of
them. Both belong to an MIL - Online instance, not to a person's account: nobody signs in with them.

| | Maintainer key | Host operator key |
|---|---|---|
| Variable | `AUTODRAFTER_SECRET` | `HOST_OPERATOR_NSEC` (step 1) |
| Who has one | One instance for all of MoreInLaw: the maintainer | Every Host, one per organization |
| Signs | Kind 30778, the directory entry that lists you | Kind 30779 registration, kind 30777 badges, the roster |
| In a 30778 entry | The event's author (`pubkey`) | The `p` tag |

- The phone app **pins the maintainer's npub when it is built** and keeps only 30778 entries signed
  by it. Give that npub to the app team; do not give them a Host operator key. A Host operator key
  pinned by mistake makes every entry fail the signature check, and the app lists nothing from the
  relays.
- **Changing `AUTODRAFTER_SECRET` changes the maintainer npub**, so every already-released app
  stops seeing any organization on the relays until a new release pins the new key.
- To read the maintainer from a live entry: query the relays for kind 30778 with your `d` slug.
  The author is the maintainer; the `p` tag is your operator key.

## 2. Badge visibility (kind 30777 + NIP-58)

These control what your lawyer badges look like to both this platform and third-party
Nostr clients (Damus, Amethyst, etc.):

| Var | Purpose |
|---|---|
| `HOST_BADGE_RELAYS` | Optional, comma-separated relay URLs added on top of the shared default relays (`moreinlaw_kernel::params::DEFAULT_RELAYS`), which the frontend also reads. Exact URLs, no trailing slash. Badges always go to the core relays in `relay_policy.rs` first, then backups, then relays the table doesn't list; candidate and skip entries are never published to, even when listed here. |
| `HOST_BADGE_NAME` | Badge display name, e.g. `"Certified MoreInLawyer"`. |
| `HOST_BADGE_DESCRIPTION` | Short description shown alongside the badge. |
| `HOST_BADGE_IMAGE_URL` / `HOST_BADGE_THUMB_URL` | Public URLs to `webrtc/public/badges/badge.png` (1024×1024) and `badge-thumb.png` (254×254). |

All four `HOST_BADGE_*` vars must be set together, or the additive NIP-58 layer (kind 30009
definition + kind 8 award) is skipped — the proprietary kind-30777 badge itself is
unaffected either way; it's the sole authoritative mechanism regardless of NIP-58. See
[lawyer-badge-architecture.md](lawyer-badge-architecture.md) for why NIP-58 is additive-only,
never the primary mechanism.

## 3. Apply to the MoreInLaw directory (kind 30779, then 30778)

This is the piece that lets a verifier confirm "this Host operator pubkey belongs to a
legitimate MoreInLaw Host". It is a two-step handshake, so no Host ever holds the maintainer key:

1. **You apply.** Your instance publishes a **kind-30779 registration**, signed with **your own**
   `HOST_OPERATOR_NSEC`, to `HOST_BADGE_RELAYS`. It is a claim, nothing more.
2. **The maintainer lists you.** The maintainer instance reads registrations from the relays and
   approves them automatically: your organization is listed as soon as the next sync reads it, and
   the **kind-30778 directory entry** is published, signed by the maintainer key
   (`AUTODRAFTER_SECRET`, held by the maintainer instance alone). The maintainer checks that your
   site answers `<your API>/api/host_identity` with your slug and operator key and shows the result
   ("Address proved" or "Not proved"), but listing does not wait on it. The maintainer can
   **suspend** or **remove** an organization that does not meet its requirements. This completes
   the two-tier signing model in
   [lawyer-badge-architecture.md](lawyer-badge-architecture.md#nostr-badge-layer).

You do **not** need `AUTODRAFTER_SECRET`; leave it unset.

| Var | Purpose |
|---|---|
| `HOST_ORG_SLUG` | Unique identifier for your org, `a-z`, `0-9` and `-`, 2 to 63 characters, e.g. `gaming-firm`. Becomes the directory entry's `d` tag, so it is **fixed for your organization's life**: a registration that changes it is rejected, and the maintainer has to remove the old listing first. |
| `HOST_ORG_NAME` | Human-readable org/firm name, up to 120 characters. |
| `HOST_ORG_URL` | Your public site **origin**: `https://`, lowercase, no path, no trailing slash (`https://example.org`). Once `LOGIN_REQUIRE_SERVER_TAG` is on, it is compared by scheme, host and port against the origin in the login the app signs, so a different address for the same site would break sign-in. |
| `HOST_API_URL` *(optional)* | Where clients reach your API. Default: `HOST_ORG_URL` + `/backend`, which is how the shipped Caddy config routes it. No trailing slash. |
| `HOST_ORG_GEOHASH` *(optional)* | 1 to 12 geohash characters, so the app can sort "nearest organizations". |
| `LOGIN_REQUIRE_SERVER_TAG` *(optional, default off)* | `true` refuses a login whose signed event has no `["server", <origin>]` tag, or whose tag names another origin than `HOST_ORG_URL`. While off, nothing is compared and `HOST_ORG_URL` is not checked at login. Needs an `HOST_ORG_URL` that Publish registration accepts (https origin, no path, no trailing slash) (the server will not start without it) and every app build to sign the tag, including the MoreInLaw - Offline bridge login, so it is switched on last. |
| `HOST_BADGE_RELAYS` | Optional. The registration is always published to the shared default relays plus these; it lists these first, then the defaults while room remains, at most 10 (`MAX_RELAYS`). Relays we don't publish badges to (the `candidate` and `skip` tiers in `relay_policy.rs`) are neither listed nor published to. Every instance reads the defaults, so a Host and the maintainer always meet: on 2026-10-23 a directory entry was found on `nos.lol` only, from lists that did not overlap. |

`HOST_ORG_SLUG`, `HOST_ORG_NAME` and `HOST_ORG_URL` are required together.

### Applying

A Super Admin on **your** instance presses **Publish registration** in the "MoreInLaw Directory"
panel under `/host/accounts` (or `POST /api/host/organization/directory/republish`). A successful
response returns the registration's event id. Re-publish after changing any value above, or after
rotating `HOST_OPERATOR_NSEC`: a rotated key counts as a different Host, so tell the maintainer,
who removes the old listing before the new one can be approved.

Changing `HOST_ORG_URL` or `HOST_API_URL` on an approved organization puts it **back to pending**
until the site proves the new address again. Changing the name, geohash or relays does not.

### The maintainer's side

Only the maintainer instance (the one with `AUTODRAFTER_SECRET` set) has the registry. In the same
panel it shows every applicant with its status and whether its address has been proved:

| Action | What it does |
|---|---|
| **Check relays now** | Reads registrations immediately instead of waiting for the timer (`REGISTRY_SYNC_SECS`, default 600). |
| **Re-check** | Asks the site for `/api/host_identity` again. |
| **Approve** | Needed only to list a **suspended** organization again by hand: checks the address, records the result, then publishes the 30778 entry. New applications are approved by the sync. |
| **Suspend** / **Remove** | Publishes a deletion plus a status-tagged entry, so the app stops listing it. A removed organization stays removed even if it keeps applying. |
| **Republish all** | Signs and publishes every approved entry again, for relays that lost them. |

Env on the maintainer instance: `AUTODRAFTER_SECRET`, and optionally `REGISTRY_RELAYS` (added on top of the
default relays; when unset, its own `HOST_BADGE_RELAYS` is) and `REGISTRY_SYNC_SECS`. For local development only,
`REGISTRY_ALLOW_PRIVATE_URLS=true` lets the address check reach `http://` and private hosts; it is
never set in a deployment.

The address check refuses private, loopback and link-local addresses, follows no redirects and
reads at most 4 KB, because it calls a URL that anyone who can publish to a relay could have
chosen. At most 200 applications wait in *pending* at a time.

## 4. Host-group roster (kind 30000) — informational only

`HOST_BADGE_RELAYS`/`HOST_OPERATOR_NSEC` above also cover the kind-30000 "host group
roster" — a list of your instance's non-deactivated staff and lawyers (clients are never
members), published as scaffolding for a not-yet-built host-group chat feature. There's
nothing to configure specifically for it; it republishes automatically on lawyer approval,
paralegal invite redemption, and deactivation/reactivation. A Super Admin can also force a
manual refresh from the "Host Group Roster" panel under `/host/accounts` (or
`POST /api/host/organization/roster/republish` directly). Safe to ignore until the
host-group chat feature ships.

## Summary: minimum env for full badge/directory functionality

```bash
HOST_OPERATOR_NSEC=<from generate_host_key>
HOST_BADGE_RELAYS=wss://relay.damus.io,wss://nos.lol,wss://relay.nostr.band
HOST_BADGE_NAME="Certified MoreInLawyer"
HOST_BADGE_DESCRIPTION="Approved Contact Lawyer on this MoreInLaw Host"
HOST_BADGE_IMAGE_URL=https://<your-domain>/badges/badge.png
HOST_BADGE_THUMB_URL=https://<your-domain>/badges/badge-thumb.png
HOST_ORG_SLUG=<your-org-slug>
HOST_ORG_NAME="<Your Firm Name>"
HOST_ORG_URL=https://<your-domain>
```

Then, once deployed: log in as Super Admin under `/host/accounts`, republish the roster, and
press **Publish registration** in the "MoreInLaw Directory" panel to apply to the directory. Your
organization is listed in the app automatically on the maintainer's next sync (at most
`REGISTRY_SYNC_SECS`, default 600, or at once when the maintainer presses **Check relays now**).
