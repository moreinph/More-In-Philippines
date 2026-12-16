# Deploying MoreInLaw - Online

How code gets from a merged pull request onto the test server and production, how to roll it
back, how releases and backups work, and how production was built in case it ever has to be
built again.

**Who this is for:** anyone on the team who deploys, approves a release, or gets called when
the site is down. You don't need to know the codebase. You do need access to the gitworkshop repo,
the Google Cloud project, and the team password manager.

**Source of truth.** The scripts named here are what actually runs. This doc says
what to run and what you should see; each script's header comment says how it works. If the two
ever disagree, the script is right and this doc needs fixing in the same pull request.

**Never put in this file:** passwords, keys, tokens, real npubs, or IP addresses. This file is
committed to git. Secrets live in the password manager and in each server's `.env.deploy`.

---

## Contents

1. [What runs where](#1-what-runs-where)
2. [How a change reaches users](#2-how-a-change-reaches-users)
3. [What a deploy does on the server](#3-what-a-deploy-does-on-the-server)
4. [Deploying to production](#4-deploying-to-production)
5. [Rolling back](#5-rolling-back)
6. [Cutting a release](#6-cutting-a-release)
7. [Database changes and deploys](#7-database-changes-and-deploys)
8. [The settings file: `.env.deploy`](#8-the-settings-file-envdeploy)
9. [Backups](#9-backups)
10. [Building production from scratch](#10-building-production-from-scratch)
11. [Launch checklist](#11-launch-checklist)
12. [If it fails](#12-if-it-fails)
13. [Related docs](#13-related-docs)

---

## 1. What runs where

There are two servers. Both are Google Cloud VMs in project `white-list-504802-c8`, and both run
the same Docker images.

| | Test server | Production |
|---|---|---|
| VM | `autodrafter-video-test` | `moreinlaw-prod` |
| Zone | `us-west1-b` | `asia-southeast1-b` (Singapore) |
| Address | its own `<ip>.sslip.io` name | `https://morein.ph` |
| HTTPS handled by | Caddy on the VM (Let's Encrypt) | Google's load balancer, with Cloud Armor in front |
| Caddy config | `Caddyfile` | `Caddyfile.lb` (plain HTTP on port 80, LB only) |
| Updated | automatically, by serverlan, once a new commit on `main` passes CI | by hand, with `deploy-production.sh` |
| Data | test accounts | real clients |
| Nightly backup to Cloud Storage | no | yes |

On each VM, everything lives in `/opt/autodrafter` and runs from
`webrtc/docker-compose.deploy.yaml`:

| Container | What it does | Restarted by a deploy? |
|---|---|---|
| `db` | PostgreSQL 16. Data is in the Docker volume `dev6_db_data`. | **Never** |
| `backend` | The Rust API (`/backend/*`) | Yes |
| `paywall` | Pro bono codes, payments, refunds (`/paywall/*`). Same image as backend, second program. | Yes |
| `web` | Caddy: serves the website and routes `/backend`, `/yjs`, `/peerjs`, `/paywall` | Yes |
| `yjs` | Live document editing sync (`/yjs`) | Yes |
| `peerjs` | Video call signaling (`/peerjs`) | Yes |
| `coturn` | Video relay for people on mobile data (ports 3478 and 49152–50175) | **Never** |

The compose file pins the project name to `dev6` because the live database volume is called
`dev6_db_data`. Don't remove `name: dev6`, or Docker starts a new, empty database.

**Images** (backend, web, yjs, peerjs) live in Artifact Registry at
`asia-southeast1-docker.pkg.dev/white-list-504802-c8/autodrafter-video-test`, tagged with the
commit SHA. The registry keeps only the **10 most recent builds** of each image. Images tagged
with a release version (`v0.9.0` and so on) are kept forever.

**Who can log in to the VMs:** everyone uses `gcloud compute ssh <vm> --zone=<zone>
--tunnel-through-iap`. That needs the OS Admin Login role on the VM. The deploy scripts act as a deploy service account:
on a maintainer's laptop, `cd-deployer`, which your own Google sign-in impersonates (Service Account
Token Creator); on serverlan, `test-deployer`, through a key file, which can reach the test server
only.

### Deploy settings: MoreInLaw's `deploy.env`

The deploy scripts in `webrtc/scripts/deploy/` have no built-in values. They read
`webrtc/scripts/deploy/deploy.env`, git-ignored (template: `deploy.env.example`; how it works:
`webrtc/scripts/README.md`, "Deploy settings"). MoreInLaw's own values:

| Setting | Value |
|---|---|
| `TEAM_REPO` | `nostr://npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v/relay.ngit.dev/MoreInLaw-Online` |
| `GCP_PROJECT` | `white-list-504802-c8` |
| `AR_HOST` | `asia-southeast1-docker.pkg.dev/white-list-504802-c8/autodrafter-video-test` |
| `GCP_DEPLOY_SA` | a laptop: `cd-deployer@white-list-504802-c8.iam.gserviceaccount.com`; serverlan: `test-deployer@white-list-504802-c8.iam.gserviceaccount.com` |
| `VM_NAME` / `VM_ZONE` | `autodrafter-video-test` / `us-west1-b` |
| `PROD_VM_NAME` / `PROD_VM_ZONE` | `moreinlaw-prod` / `asia-southeast1-b` |
| `CHUNK_BUCKET` | `moreinlaw-chunk` |

serverlan also sets `CLOUDSDK_CORE_PROJECT` to the project, `CLOUDSDK_CORE_ACCOUNT` to its
`test-deployer` account, and `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` to that account's key file
in `/home/autodeploy/.config/`. A fork sets its own values for every row; with any missing, the
scripts stop before touching anything.

---

## 2. How a change reaches users

```text
pull request ──merge──▶ main ──ngit-ci (5 jobs)──▶ serverlan autodeploy ──▶ TEST SERVER
                                                                              │
                                                       QA checks it ◀─────────┘
                                                              │
                                deploy-production.sh (same SHA) ──▶ PRODUCTION
```

1. **Merge a pull request into `main` on gitworkshop.** CI (`.ngit/act/workflows/ci.yml`, run by
   ngit-ci on serverlan) runs its five jobs: `build-backend`, `integration-tests`, `migrations`,
   `code-quality`, `frontend`.
2. **serverlan deploys it.** Every few minutes its `autodeploy` timer runs
   `webrtc/scripts/deploy/auto-deploy-test.sh`, which hands each new commit on `main` to
   `deploy-test.sh` once that commit's CI is green. `deploy-test.sh` builds the four images
   tagged with the commit SHA, pushes them, copies the deploy files to the test server, and runs
   `deploy-roll.sh` there (see [section 3](#3-what-a-deploy-does-on-the-server)). A commit whose
   CI fails is never deployed. The deploy monitor's **Deploy** button sends any commit on `main`
   to the test server the same way (`manual-deploy-test.sh`).
3. **Or deploy it from your own machine**, with your `deploy.env` filled in:
   `webrtc/scripts/deploy/deploy-test.sh <commit-id>`. This also uploads the code chunks
   MoreInLaw - Offline's drafting helper searches, which serverlan's account cannot.
4. **QA tests the test server.**
5. **Production gets exactly that commit,** never anything newer and never a rebuild. See
   [section 4](#4-deploying-to-production).

**What version is running?** Every server answers `GET /backend/api/version` with a label from
`git describe`: `v0.9.0` on a released commit, or `v0.9.0-3-gabc1234` meaning "3 commits after
v0.9.0, at commit abc1234". The same label appears in bug reports and video diagnostics.

---

## 3. What a deploy does on the server

Both servers use the same script, `webrtc/scripts/deploy-roll.sh`. It runs on the VM as root
from `/opt/autodrafter`, under a lock (`flock /opt/autodrafter/.deploy.lock`) so two deploys
can never overlap.

1. **Copies the deploy files** (done by the deploy script just before, using
   `webrtc/scripts/make-deploy-bundle.sh`): the compose file, the coturn config,
   `db/prod-schema.sql`, the deploy and backup scripts, the backup timer, the logs agent's config,
   and every migration.
   `.env.deploy` is **never** in the bundle. It exists only on the VM.
   `db/dump.sql` is never in it either: that's the CI test data and holds real people's data.
2. **Backs up the database** to `/opt/autodrafter/backups/pre-<sha>.dump`, keeping the last 7.
3. **Applies new migrations** with `deploy-migrate.sh`. Each file runs once, in its own
   transaction, and is recorded by filename in the `deploy_migrations` table. If a migration
   fails, the deploy stops here and no container has changed.
4. **Swaps the app containers** (backend, paywall, web, yjs, peerjs) to the new images.
   `db` and `coturn` are left running, so the database connection and live relayed calls aren't
   dropped.
5. **Health-checks for up to 90 seconds**, the way a browser would: the backend's `/health`
   (which queries the database), the paywall's port, the home page through Caddy, and that
   `/backend`, `/peerjs`, `/yjs` and `/paywall` each reach their own service, not the website's
   catch-all page.
6. **Passes:** writes the new tag to `.deployed-tag` and the label to `.deployed-version`, then
   prints `==> deployed <sha> (<label>)`.
   **Fails:** puts the previous images back and checks them the same way. If the previous
   version is unhealthy too, it prints `needs a person now`.

A rollback never undoes database changes. That's why migrations must be additive: the old images
have to keep working on the new schema. See [section 7](#7-database-changes-and-deploys).

---

## 4. Deploying to production

Do this every time QA approves a version. It takes about 10 minutes.

### 4a. Find the exact commit QA approved

If QA approved what the test server runs right now, read it from the test server:

```bash
cd ~/Desktop/MIL-Online        # your clone of the repo
git fetch origin

TEST_IP=$(gcloud compute instances describe autodrafter-video-test --zone=us-west1-b \
  --format='value(networkInterfaces[0].accessConfigs[0].natIP)')
LABEL=$(curl -s "https://${TEST_IP//./-}.sslip.io/backend/api/version" \
  | sed -E 's/.*"version":"([^"]+)".*/\1/')
SHA=$(git rev-parse "${LABEL##*-g}^{commit}")
echo "$LABEL  ->  $SHA"
```

**You should see** a label like `v0.9.0-129-gcf12fb0a` and a 40-character commit ID. Post both
in the team chat: that's the version going live. If QA approved an older version instead, use
that commit's full 40-character ID.

> **Deploy within 10 merges.** The registry keeps only the last 10 builds. Once 10 newer pull
> requests merge, QA's version is gone and can't be deployed. QA then has to approve a newer one.
> A commit that has been released with a version tag is kept forever.

### 4b. Run the deploy

```bash
webrtc/scripts/deploy/deploy-production.sh "$SHA"
```

1. It checks that the commit is on gitworkshop's `main` and that its four images exist.
2. It asks you to type the production VM's name, so it never runs by accident.
3. It copies that commit's own deploy files to `moreinlaw-prod`, then runs `deploy-roll.sh`.
4. The output ends with `==> deployed …`.

### 4c. Check it from outside

```bash
curl -s https://morein.ph/backend/health; echo
curl -s https://morein.ph/backend/api/version; echo
gcloud compute backend-services get-health moreinlaw-prod-be --global \
  --format='value(status.healthStatus[0].healthState)'
```

**You should see** `ok`, then `{"version":"…"}` with the label from 4a, then `HEALTHY` (give the
load balancer a minute). Open https://morein.ph and sign in once.

---

## 5. Rolling back

| Server | How |
|---|---|
| Production | `deploy-production.sh` again, with the SHA of the previous good version. Its images must still be in the registry (last 10, or a release tag). |
| Test server | `webrtc/scripts/deploy/rollback.sh <sha>` with an earlier deployed SHA, or that commit through the deploy monitor's **Deploy** button. |

Both run the same `deploy-roll.sh`, so a rollback also takes a fresh backup first. Migrations
are never undone, so the older images run against the newer schema. That's normal and expected.

**To find the previous version on a server**, log in and run
`cat /opt/autodrafter/.deployed-tag /opt/autodrafter/.deployed-version`. Those files show what's
running now. Earlier commits are in `git log --first-parent origin/main`.

---

## 6. Cutting a release

A release puts a version name on a commit that has **already passed CI and been deployed to the
test server**. Nothing is rebuilt.

1. Run `webrtc/scripts/deploy/release.sh [--stage <stage>] [--summary <text>] <version> [<sha>]`.
2. The version goes without the `v` (for example `0.9.1` or `1.0.0-rc.1`). The stage is alpha
   (default), beta, "release candidate" or stable. With no SHA, it releases the latest commit on
   `main`. The summary is an optional line for the top of the notes.
3. It refuses versions that already exist, versions that aren't SemVer, and commits without a
   green CI run. It then adds the version as a tag on that commit's four images (kept forever)
   and pushes an annotated git tag holding the title and the notes. gitworkshop has no Releases
   page: the tag is the release.

**Numbering:** `0.9.x` for QA builds, `1.0.0-rc.N` for launch candidates, `1.0.0` at launch.
After that, a bug fix bumps the last number, a new feature bumps the middle one, and a change that
breaks how the MoreInLaw - Offline app uses the API bumps the first. A version with a `-` part is a
pre-release and never becomes "latest".

**Release notes** are built from the commit messages since the last release, grouped into
features and fixes (`webrtc/scripts/release-notes.sh`). Preview them before you release:

```bash
git fetch --tags
bash webrtc/scripts/release-notes.sh v0.9.1 origin/main
```

That's why commit messages matter: a `fix(video): …` subject is exactly the line QA reads.

---

## 7. Database changes and deploys

Every deploy applies new files from `db/migrations/` (repo root) automatically. The rules below
are what keep that safe. CLAUDE.md, section "Database", has the long version.

- **Write each schema change twice:** as a new migration in `db/migrations/`, and mirrored into
  `webrtc/db/dump.sql`. CI and fresh containers load only `dump.sql`. Live servers get only the
  migration.
- **No `BEGIN`, `COMMIT` or `CREATE INDEX CONCURRENTLY` inside a migration.** `deploy-migrate.sh`
  already wraps each file in a transaction.
- **Additive only.** Add columns and tables; don't drop or rename what running code still uses.
  A rollback restores old images but keeps the new schema.
- **Once merged, a migration is frozen.** Servers track migrations by filename. A renamed file
  runs a second time, and an edited one never reaches a server that already ran it. Fix mistakes
  with a new migration.
- **Migration numbers are shared across branches.** Check `webrtc/docs/Change-Code-docs.md` and
  other open branches before you pick a number.
- **Check it before you push.** This is the same check CI runs. It needs Docker and python3 and
  takes about a minute:

  ```bash
  bash webrtc/scripts/check-migrations.sh
  ```

**What has a server applied?** Ask the `deploy_migrations` table. **Never trust
`_sqlx_migrations`**: it's left over from an abandoned workflow and is wrong.

```bash
# on the VM
cd /opt/autodrafter
sudo docker compose -f docker-compose.deploy.yaml --env-file .env.deploy exec -T db \
  psql -U test_user -d autodrafter -Atc \
  "SELECT filename FROM deploy_migrations ORDER BY applied_at DESC LIMIT 5"
```

**A brand-new server's database** starts from `webrtc/db/prod-schema.sql`: the full schema,
the reference rows the app needs, **no accounts and no personal data**, with `deploy_migrations`
already filled in. Postgres reads it only when the data volume is empty. To regenerate it after
schema changes (optional, since a newer migration simply gets applied by the first deploy), run
`bash webrtc/scripts/make-prod-schema.sh` (needs Docker).

---

## 8. The settings file: `.env.deploy`

Each VM has its own `/opt/autodrafter/.env.deploy`. It's never in git and never in the deploy
bundle, and production's values are never the test server's. A leaked test secret must not
unlock real client data. Every secret value is also saved in the team password manager.

**Rules for the file:**

- Owner `root`, mode `600`: `sudo chmod 600 /opt/autodrafter/.env.deploy`.
- **One `KEY=value` per line. Comments go on their own line, never after a value.** The scripts
  read values as "everything after the `=`", so `BACKUP_BUCKET=moreinlaw-backups # nightly`
  breaks every backup.
- Changing a value needs the affected container recreated (see
  [section 12](#12-if-it-fails), "Changed a setting"). A plain restart doesn't re-read the file.
- `webrtc/.env.deploy.example` is the commented template.

### Must be set

| Variable | What it is | Make it with |
|---|---|---|
| `DEPLOY_DOMAIN` | The site's domain: `morein.ph` on production, the sslip.io name on the test server | — |
| `AR_HOST` | Where images are pulled from (the registry path in section 1) | — |
| `POSTGRES_PASSWORD` | Database password | `openssl rand -hex 24` |
| `JWT_SECRET` | Signs logins. Backend, yjs and peerjs all read this one value. | `openssl rand -hex 24` |
| `AUTODRAFTER_SECRET` | The Host's signing key. **Exactly 64 hex characters**, or the backend refuses to start. | `openssl rand -hex 32` |
| `CHAT_ENCRYPTION_KEY` | At-rest chat key. **Exactly 64 hex characters.** | `openssl rand -hex 32` |
| `TURN_SHARED_SECRET` | Shared by backend and coturn for video relay logins | `openssl rand -hex 24` |
| `TURN_PUBLIC_IP` / `TURN_INTERNAL_IP` | The VM's public and internal addresses. Wrong values mean no relayed call ever connects. | see below |
| `PROBONO_CODE_HMAC_KEY` | Pro bono codes. **Unset means no new pro bono requests can be approved**, and while payments are off, pro bono is the only way to book. Keep it stable: changing it changes every code. | `openssl rand -hex 32` |

To print the VM's two addresses (first = public, second = internal):

```bash
gcloud compute instances describe moreinlaw-prod --zone=asia-southeast1-b \
  --format='value(networkInterfaces[0].accessConfigs[0].natIP,networkInterfaces[0].networkIP)'
```

### First boot only

| Variable | What it is |
|---|---|
| `BOOTSTRAP_SUPER_ADMIN_NPUB` | npub(s) made Super Admin when the backend starts and no Super Admin exists yet. **List two, comma-separated**: the main holder and a backup. Nothing in the app can create a second Super Admin later, so a lost key otherwise means hand-written SQL on production. Once a Super Admin exists, it's ignored. |

### Production only (the test server leaves these out)

| Variable | Value | Why |
|---|---|---|
| `CADDYFILE` | `Caddyfile.lb` | Caddy serves plain HTTP on port 80 behind the load balancer |
| `DB_INIT_FILE` | `prod-schema.sql` | Clean database on first start (also the default) |
| `BACKUP_BUCKET` | `moreinlaw-backups` | Where nightly backups go. Unset = backup skips itself. |

### Object storage: needed, or uploads are lost

Without these, chat attachments and session documents are written inside the backend container
and **deleted by the next deploy**, and ID / affidavit / proof uploads fail. Nothing errors
while it's happening, so check them.

| Variable | Production value |
|---|---|
| `STORAGE_ENDPOINT_URL` | `https://storage.googleapis.com` |
| `STORAGE_REGION` | `asia-southeast1` |
| `STORAGE_ACCESS_KEY_ID` / `STORAGE_SECRET_ACCESS_KEY` | the HMAC key pair from [section 10e](#10e-cloud-storage) |
| `STORAGE_MEDIA_BUCKET` | `moreinlaw-media` |
| `STORAGE_DOCUMENT_BUCKET` | `moreinlaw-documents` |
| `STORAGE_MESSAGING_BUCKET` | `moreinlaw-messaging` |
| `STORAGE_IDENTITY_BUCKET` | `moreinlaw-identity` |

The test server uses its own `autodrafter-*` buckets. Never point production at them, or the
other way round.

### Android app download (R2 storage)

The MoreInLaw Android APK carries its AI model, about 2.9 GB, which GitHub Releases refuses. It
sits in a **private R2 storage bucket**. `GET /api/app/android` checks the daily limits
(5 links per visitor, 1,000 for the site), then redirects to a link signed for 6 hours. The
bytes go from R2 to the phone, never through Google Cloud.

**No Amazon (AWS) is involved.** The code uses the `aws-sdk-s3` library only because "S3" is the
file-storage standard that R2 and Google Cloud Storage both speak. The uploads above
use the same library to talk to Google. Every request in this section goes to R2.

| Variable | Value |
|---|---|
| `R2_ACCOUNT_ID` | the R2 account ID |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | an R2 API token with **Object Read only**, limited to the bucket |
| `R2_BUCKET` | `moreinlaw-downloads` (also the default) |

Unset, the endpoint answers "The download is not available yet." and nothing else changes.

**Staying at $0:**
- The bucket stays private, with r2.dev public access off and no custom domain, so the only way
  in is a signed link.
- The site cap of 1,000 links a day is far inside R2's 10 million free requests a month, and R2
  never charges for data sent.
- The release script keeps at most two APKs, about 5.8 GB, inside the 10 GB of free storage.
- A $1 billing notification on the R2 account is the last line, since R2 has no hard
  spending cap.

### Optional: off unless set

| Variable(s) | Turns on |
|---|---|
| `HOST_GITHUB_TOKEN`, `HOST_GITHUB_REPO_URL` | Filing "Report an Issue" tickets as GitHub issues. Can also be set from the Host Dashboard. |
| `HOST_OPERATOR_NSEC`, `HOST_BADGE_RELAYS` | Host-signed Nostr badges for approved lawyers. See `webrtc/docs/badges/host-setup.md`. |
| `HOST_ORG_SLUG`, `HOST_ORG_NAME`, `HOST_ORG_URL` | This Host's entry in the server directory |
| `EVIDENCE_MASTER_KEY`, `EVIDENCE_SERVICE_NSEC` | Encrypted lawyer-verification submissions from MoreInLaw - Offline. **Losing `EVIDENCE_MASTER_KEY` makes all stored evidence unreadable.** |
| `ROLL_NUMBER_HMAC_KEY` | Linking a lawyer's new account to an old one by roll number. Never change it once set. |
| `CHUNK_BUCKET`, `CHUNK_SIGNING_SA` | The code chunks MoreInLaw - Offline's drafting helper reads |
| `LOG_FORMAT` | `json` for one JSON object per log line |
| `PAYMENTS_ENABLED` | Paid booking: the paywall accepts payments. Lawyers' XBTPay stores need `ONCHAIN_PAYMENT_MODE=xbtpay` and `XBTPAY_URL`; static addresses need `ONCHAIN_PAYMENT_MODE=static`, `ELECTRUM_URL` and `ONCHAIN_NETWORK`. See `webrtc/.env.deploy.example`. Whether the site shows paid booking is set when the web image is built: the CI repo variable `PAYMENTS_ENABLED` (unset = shown, `false` = hidden). |

**Never set** `IMAGE_TAG` or `APP_VERSION` in the file. `deploy-roll.sh` sets them on every
deploy so they always match the images.

**Check the file has no empty values:**

```bash
sudo grep -nE '^[A-Z_]+=$' /opt/autodrafter/.env.deploy || echo "all values filled"
```

`webrtc/docs/deployment-env-checklist.md` explains which settings fail silently and how to
re-run that audit when a new setting is added.

---

## 9. Backups

There are two kinds:

| | Before each deploy | Nightly (production only) |
|---|---|---|
| Made by | `deploy-roll.sh` | `deploy/systemd/autodrafter-backup.timer` running `scripts/backup-to-gcs.sh` |
| When | Every deploy and rollback | 02:00 Philippine time (18:00 UTC). Runs at boot if the VM was off. |
| Kept on the VM | `/opt/autodrafter/backups/pre-*.dump`, last 7 | `/opt/autodrafter/backups/nightly/`, last 7 |
| Kept off the VM | — | `gs://moreinlaw-backups/nightly/YYYY/MM/`, 30 days (bucket lifecycle rule) |

The VM's account can only **add** files to the backup bucket. It can't read, overwrite or delete
them, so a compromised server can't destroy old backups. The nightly script checks every dump is
readable before uploading it.

**Install the timer** (once, production VM only, never the test server):

```bash
sudo cp /opt/autodrafter/deploy/systemd/autodrafter-backup.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now autodrafter-backup.timer
```

**Check it's working:**

```bash
# on the VM
systemctl list-timers autodrafter-backup.timer --no-pager
sudo journalctl -u autodrafter-backup.service -n 15 --no-pager
sudo systemctl start autodrafter-backup.service      # take one now

# on your laptop
gcloud storage ls -r gs://moreinlaw-backups/nightly/
```

**Prove a backup restores** (do this at launch, then every so often). It restores the newest
nightly dump into a throwaway database on the VM, counts accounts, and deletes the copy. The data
never leaves the server.

```bash
# on the VM
sudo systemctl start autodrafter-backup.service
F=$(sudo sh -c 'ls -1t /opt/autodrafter/backups/nightly/*.dump | head -n 1')
sudo docker run -d --rm --name restore-test -e POSTGRES_PASSWORD=scratch postgres:16
sleep 10
sudo docker cp "$F" restore-test:/tmp/b.dump
sudo docker exec restore-test createdb -U postgres scratch
sudo docker exec restore-test pg_restore -U postgres -d scratch --no-owner --no-privileges /tmp/b.dump
sudo docker exec restore-test psql -U postgres -d scratch -Atc "SELECT count(*) FROM users"
sudo docker rm -f restore-test
```

**You should see** the number of accounts, then `restore-test` as the container is removed.

---

## 10. Building production from scratch

Production already exists. This section is the reference for rebuilding it after a disaster,
or for standing up a new Host. Every resource has its own `moreinlaw-*` name, so none of it
touches the test server. Exact Cloud Armor tuning isn't written here: copy it from the live
policy (10g).

Run everything on your laptop unless a block says **on the VM**. If you get "already exists",
that piece was made on an earlier try: skip that command and carry on.

### 10a. Sign in (in every new terminal)

```bash
gcloud auth login
gcloud config set project white-list-504802-c8
export PROJECT=white-list-504802-c8
export REGION=asia-southeast1
export ZONE=asia-southeast1-b
export PVM=moreinlaw-prod
export SA=cd-deployer@$PROJECT.iam.gserviceaccount.com
export VM_SA=$(gcloud compute instances describe autodrafter-video-test --zone=us-west1-b \
  --format='value(serviceAccounts[0].email)')
echo "VM service account: $VM_SA"
```

The sign-in lasts about a day. `VM_SA` reuses the test VM's service account, which can already
pull images. If it prints empty, stop.

### 10b. DNS

The domain's DNS is a Cloud DNS zone, `morein-ph`. The registrar holds only the four Google
nameservers it prints:

```bash
gcloud services enable dns.googleapis.com
gcloud dns managed-zones create morein-ph --dns-name=morein.ph. \
  --description="MoreInLaw production" --visibility=public
gcloud dns managed-zones describe morein-ph --format='value(nameServers)'
```

At the registrar, set **custom nameservers** to those four names (without the trailing dot) and
leave DNSSEC off. Check with `dig +short NS morein.ph`. The `.ph` registry publishes in batches,
so this can take hours. Until then the domain shows the registry's placeholder address.

### 10c. The VM

```bash
gcloud compute addresses create moreinlaw-prod-lb --global     # the website's address
gcloud compute addresses create moreinlaw-prod-vm --region=$REGION   # the video relay's address
gcloud compute instances create $PVM --zone=$ZONE \
  --machine-type=e2-standard-2 \
  --image-family=debian-12 --image-project=debian-cloud \
  --boot-disk-size=50GB --boot-disk-type=pd-balanced \
  --service-account=$VM_SA --scopes=cloud-platform \
  --address=moreinlaw-prod-vm --tags=moreinlaw-prod \
  --metadata=enable-oslogin=TRUE

# let the deploy account log in
gcloud compute instances add-iam-policy-binding $PVM --zone=$ZONE \
  --member=serviceAccount:$SA --role=roles/compute.osAdminLogin
# only if cd-deployer doesn't already have IAP access project-wide:
gcloud compute instances add-iam-policy-binding $PVM --zone=$ZONE \
  --member=serviceAccount:$SA --role=roles/iap.tunnelResourceAccessor
```

Then log in and install Docker:

```bash
gcloud compute ssh $PVM --zone=$ZONE --tunnel-through-iap
```

```bash
# on the VM
curl -fsSL https://get.docker.com | sudo sh
sudo gcloud auth configure-docker asia-southeast1-docker.pkg.dev --quiet
sudo mkdir -p /opt/autodrafter/backups
sudo docker --version && sudo docker compose version
exit
```

### 10d. Firewall

The VM has a public address for the video relay. Without these two rules, anyone could reach the
website by that address and skip Cloud Armor:

```bash
# allow port 80 from Google's load balancer ranges only
gcloud compute firewall-rules create allow-lb-to-prod --network=default \
  --direction=INGRESS --action=allow --rules=tcp:80 --priority=900 \
  --source-ranges=130.211.0.0/22,35.191.0.0/16 --target-tags=moreinlaw-prod
# block the web ports from everyone else
gcloud compute firewall-rules create block-direct-web-to-prod --network=default \
  --direction=INGRESS --action=deny --priority=950 \
  --rules=tcp:80,tcp:443,tcp:1234,tcp:6969,tcp:8084,tcp:9000 \
  --source-ranges=0.0.0.0/0 --target-tags=moreinlaw-prod
```

The video relay's rules (`allow-turn-3478`, `allow-turn-relay-range`) apply to every VM, so the
relay's ports stay open. Check with `gcloud compute firewall-rules list --filter="name~turn OR
name~prod"`.

### 10e. Cloud Storage

Four upload buckets, one backup bucket, and a storage-only account the app uses through an HMAC
key pair. Only `https://morein.ph` is allowed to upload from a browser.

```bash
gcloud iam service-accounts create moreinlaw-storage --display-name="MoreInLaw app storage"
export STORAGE_SA=moreinlaw-storage@$PROJECT.iam.gserviceaccount.com

cat > /tmp/moreinlaw-cors.json <<'EOF'
[{"origin":["https://morein.ph"],"method":["GET","POST","PUT"],"responseHeader":["Content-Type"],"maxAgeSeconds":3600}]
EOF
cat > /tmp/moreinlaw-cors-messaging.json <<'EOF'
[{"origin":["https://morein.ph"],"method":["DELETE","GET","POST","PUT"],"responseHeader":["Content-Type"],"maxAgeSeconds":3600}]
EOF

gcloud storage buckets create gs://moreinlaw-media --location=$REGION --uniform-bucket-level-access
for b in documents messaging identity; do
  gcloud storage buckets create gs://moreinlaw-$b --location=$REGION \
    --uniform-bucket-level-access --public-access-prevention
done
for b in media documents identity; do
  gcloud storage buckets update gs://moreinlaw-$b --cors-file=/tmp/moreinlaw-cors.json
done
gcloud storage buckets update gs://moreinlaw-messaging --cors-file=/tmp/moreinlaw-cors-messaging.json
for b in media documents messaging identity; do
  gcloud storage buckets add-iam-policy-binding gs://moreinlaw-$b \
    --member=serviceAccount:$STORAGE_SA --role=roles/storage.objectAdmin
done

# backups: the VM may only add files; files are deleted after 30 days
gcloud storage buckets create gs://moreinlaw-backups --location=$REGION \
  --uniform-bucket-level-access --public-access-prevention
echo '{"rule":[{"action":{"type":"Delete"},"condition":{"age":30}}]}' > /tmp/backup-lifecycle.json
gcloud storage buckets update gs://moreinlaw-backups --lifecycle-file=/tmp/backup-lifecycle.json
gcloud storage buckets add-iam-policy-binding gs://moreinlaw-backups \
  --member=serviceAccount:$VM_SA --role=roles/storage.objectCreator
```

**The app's key pair:**

```bash
gcloud storage hmac create $STORAGE_SA
```

The organization blocks key creation by default (`412 … iam.disableServiceAccountKeyCreation`).
Only the **organization admin** can lift it, not a project Owner: IAM & Admin → Organization
Policies → `iam.disableServiceAccountKeyCreation` (not the "managed" one) → Manage policy →
Override parent's policy → Enforcement **Off** → Set policy. Create the key, then set the policy
straight back to **Inherit parent's policy**. The key keeps working.

**Copy both values into the password manager immediately.** `accessId` becomes
`STORAGE_ACCESS_KEY_ID` and `secret` becomes `STORAGE_SECRET_ACCESS_KEY`. Google shows the
secret only once.

### 10f. Settings file

Generate fresh secrets on your laptop (save each one in the password manager), log in to the
VM, and create `/opt/autodrafter/.env.deploy` with every value from
[section 8](#8-the-settings-file-envdeploy):

```bash
for k in POSTGRES_PASSWORD JWT_SECRET TURN_SHARED_SECRET; do echo "$k=$(openssl rand -hex 24)"; done
for k in AUTODRAFTER_SECRET CHAT_ENCRYPTION_KEY PROBONO_CODE_HMAC_KEY; do echo "$k=$(openssl rand -hex 32)"; done
```

```bash
# on the VM
sudo nano /opt/autodrafter/.env.deploy        # paste, fill, Ctrl+O, Enter, Ctrl+X
sudo chmod 600 /opt/autodrafter/.env.deploy
sudo stat -c '%a %U' /opt/autodrafter/.env.deploy     # expect: 600 root
sudo grep -nE '^[A-Z_]+=$' /opt/autodrafter/.env.deploy || echo "all values filled"
```

Add `BOOTSTRAP_SUPER_ADMIN_NPUB` (two npubs) **before** the first deploy (10i).

### 10g. Load balancer, certificate, Cloud Armor

```bash
gcloud compute instance-groups unmanaged create moreinlaw-prod-ig --zone=$ZONE
gcloud compute instance-groups unmanaged add-instances moreinlaw-prod-ig --zone=$ZONE --instances=$PVM
gcloud compute instance-groups set-named-ports moreinlaw-prod-ig --zone=$ZONE --named-ports=http:80
gcloud compute health-checks create http moreinlaw-prod-hc --port=80 --request-path=/
# --timeout=3600s keeps calls and live documents open; logging is what Cloud Armor's preview writes to
gcloud compute backend-services create moreinlaw-prod-be --global \
  --load-balancing-scheme=EXTERNAL_MANAGED --protocol=HTTP --port-name=http \
  --health-checks=moreinlaw-prod-hc --timeout=3600s \
  --enable-logging --logging-sample-rate=1.0
gcloud compute backend-services add-backend moreinlaw-prod-be --global \
  --instance-group=moreinlaw-prod-ig --instance-group-zone=$ZONE
gcloud compute url-maps create moreinlaw-prod-lb --default-service=moreinlaw-prod-be
gcloud compute ssl-certificates create moreinlaw-cert --domains=morein.ph --global
gcloud compute target-https-proxies create moreinlaw-prod-https \
  --url-map=moreinlaw-prod-lb --ssl-certificates=moreinlaw-cert
gcloud compute forwarding-rules create moreinlaw-prod-https --global \
  --load-balancing-scheme=EXTERNAL_MANAGED --address=moreinlaw-prod-lb \
  --target-https-proxy=moreinlaw-prod-https --ports=443

# http -> https redirect
printf 'name: moreinlaw-prod-redirect\ndefaultUrlRedirect:\n  httpsRedirect: true\n  redirectResponseCode: MOVED_PERMANENTLY_DEFAULT\n' > /tmp/redirect.yaml
gcloud compute url-maps import moreinlaw-prod-redirect --global --source=/tmp/redirect.yaml --quiet
gcloud compute target-http-proxies create moreinlaw-prod-http --url-map=moreinlaw-prod-redirect
gcloud compute forwarding-rules create moreinlaw-prod-http --global \
  --load-balancing-scheme=EXTERNAL_MANAGED --address=moreinlaw-prod-lb \
  --target-http-proxy=moreinlaw-prod-http --ports=80
```

**Cloud Armor** (`moreinlaw-armor`) has three rules: block SQL-injection attempts (priority 1000),
block script-injection attempts (1001), and rate-limit any single address that sends too many
requests (2000). There's no country blocking, because some clients are abroad. The rate limit
isn't written here: read it from the live policy first with
`gcloud compute security-policies describe moreinlaw-armor --format=yaml`, and put it in place
of `<REQUESTS_PER_MINUTE>`.

Every rule starts in **preview**: it logs what it would block and blocks nothing. It's switched
to blocking only after the launch rehearsal ([section 11](#11-launch-checklist)).

```bash
gcloud compute security-policies create moreinlaw-armor --description="MoreInLaw edge rules"
gcloud compute security-policies rules create 1000 --security-policy=moreinlaw-armor \
  --expression="evaluatePreconfiguredWaf('sqli-v33-stable', {'sensitivity': 1})" \
  --action=deny-403 --preview
gcloud compute security-policies rules create 1001 --security-policy=moreinlaw-armor \
  --expression="evaluatePreconfiguredWaf('xss-v33-stable', {'sensitivity': 1})" \
  --action=deny-403 --preview
gcloud compute security-policies rules create 2000 --security-policy=moreinlaw-armor \
  --src-ip-ranges="*" --action=throttle \
  --rate-limit-threshold-count=<REQUESTS_PER_MINUTE> --rate-limit-threshold-interval-sec=60 \
  --conform-action=allow --exceed-action=deny-429 --enforce-on-key=IP --preview
gcloud compute backend-services update moreinlaw-prod-be --global \
  --security-policy=moreinlaw-armor
```

**Point the domain at it** (once 10b's `dig` shows the Google nameservers):

```bash
LB_IP=$(gcloud compute addresses describe moreinlaw-prod-lb --global --format='value(address)')
gcloud dns record-sets create morein.ph. --zone=morein-ph --type=A --ttl=300 --rrdatas=$LB_IP
```

Add no AAAA record (the load balancer is IPv4 only). Add no CAA record either. If someone adds
one later, it must allow both `pki.goog` and `letsencrypt.org`, or the certificate can't renew.

**Check:**

```bash
dig +short morein.ph                                       # the LB address
gcloud compute ssl-certificates describe moreinlaw-cert --global --format='value(managed.status)'
gcloud compute backend-services describe moreinlaw-prod-be --global \
  --format='value(logConfig.enable,logConfig.sampleRate,securityPolicy.basename())'
curl -sI http://morein.ph | head -3
```

The certificate goes from `PROVISIONING` to `ACTIVE` within 15–60 minutes of DNS pointing at
the LB. The backend line shows `True 1.0 moreinlaw-armor`. `curl` shows a `301` to `https://`.
Until the app is deployed (10i), https://morein.ph answers 502 and the health check is red. That's
expected.

### 10h. Budget alert

Budgets belong to the billing account, so only the billing owner can make one. In the Console:
**Billing → Budgets & alerts → Create budget**. Scope it to project `white-list-504802-c8`, set
a monthly amount, and alert at 50%, 90% and 100% by email.

### 10i. First deploy

The deploy backs up the database before anything else, so on a new VM the database must already
be running. Copy the deploy files by hand once, start `db` and `coturn`, then deploy normally.

```bash
# on your laptop, in the repo, with SHA = the approved commit (section 4a)
git switch --detach $SHA
bash webrtc/scripts/make-deploy-bundle.sh /tmp/prod-bundle.tgz production
git switch -
gcloud compute scp /tmp/prod-bundle.tgz $PVM:/tmp/ --zone=$ZONE --tunnel-through-iap
gcloud compute ssh $PVM --zone=$ZONE --tunnel-through-iap \
  --command "sudo tar xzf /tmp/prod-bundle.tgz --no-same-owner -C /opt/autodrafter && rm /tmp/prod-bundle.tgz"
rm /tmp/prod-bundle.tgz
```

```bash
# on the VM
cd /opt/autodrafter
DC="sudo docker compose -f docker-compose.deploy.yaml --env-file .env.deploy"
$DC up -d db coturn
sleep 15
$DC ps db coturn
$DC exec -T db psql -U test_user -d autodrafter -At \
  -c "SELECT count(*) FROM users" -c "SELECT count(*) FROM deploy_migrations"
```

**You should see** both containers running, `0` users, and a migration count above zero.
`prod-schema.sql` already records the migrations it contains, so the first deploy applies only
newer ones. "The database system is starting up" means wait 10 seconds and run the last command
again.

Then run `deploy-production.sh` ([section 4b](#4b-run-the-deploy)), install the backup timer
([section 9](#9-backups)) and the logs agent ([Logs in Cloud Logging](#logs-in-cloud-logging)),
and have the Super Admin sign in at https://morein.ph. They should land on the Host Dashboard.

---

## 11. Launch checklist

Do this before any real client uses the site.

**Rehearsal (the team, in a browser, on https://morein.ph):**

- [ ] Sign up as a client and as a lawyer. The lawyer uploads an ID; the Super Admin approves them.
- [ ] Book with a pro bono code.
- [ ] Knock, admit, and hold a video call with **one person on mobile data**. That proves the relay.
- [ ] Edit a document together, use the room chat, send a chat attachment.
- [ ] Set a profile picture, upload a payment proof.
- [ ] The Super Admin sends a Paralegal invite, and the link opens https://morein.ph.
- [ ] End the session.
- [ ] Prove a backup restores ([section 9](#9-backups)).

**Check what Cloud Armor would have blocked:**

```bash
gcloud logging read \
  'resource.type="http_load_balancer" AND jsonPayload.previewSecurityPolicy.outcome="DENY"' \
  --freshness=2d --limit=50 \
  --format='table(timestamp,httpRequest.requestMethod,httpRequest.requestUrl,jsonPayload.previewSecurityPolicy.priority)'
```

Only bots probing, or nothing: good. If your own rehearsal requests appear (uploads, saves,
calls), that rule would block real users and must be adjusted first.

**Switch Cloud Armor from watching to blocking:**

```bash
for r in 1000 1001 2000; do
  gcloud compute security-policies rules update $r --security-policy=moreinlaw-armor --no-preview
done
gcloud compute security-policies describe moreinlaw-armor \
  --format='table(rules[].priority,rules[].preview)'
```

**You should see** `preview` is `False` for 1000, 1001 and 2000. Then reload the site and sign in
once more: it should still work.

**Launch day and the week after:**

- [ ] Uptime alert: Console → Monitoring → Uptime checks → Create. HTTPS, host `morein.ph`,
      path `/backend/health`, every 5 minutes, email alert.
- [ ] Watch the backend log on day one (see [section 12](#12-if-it-fails)), and what Cloud Armor
      actually blocks (the command above with `enforcedSecurityPolicy` instead of
      `previewSecurityPolicy`).
- [ ] After a week of real use, check CPU and memory before committing to a 1-year discount.

---

## 12. If it fails

**Useful commands on the VM:**

```bash
cd /opt/autodrafter
DC="sudo docker compose -f docker-compose.deploy.yaml --env-file .env.deploy"
$DC ps                                   # what's running
$DC logs --tail 50 backend web           # recent logs
$DC logs -f backend                      # follow the backend log
cat .deployed-tag .deployed-version      # what's deployed
```

`$DC logs` only goes back to the last deploy. Every container's output for the last 30 days is in
Logs Explorer, with no login to the VM ([Logs in Cloud Logging](#logs-in-cloud-logging), below).

**Changed a setting in `.env.deploy`?** Recreate that container on the version that's already
running:

```bash
sudo IMAGE_TAG=$(cat .deployed-tag) APP_VERSION=$(cat .deployed-version) \
  docker compose -f docker-compose.deploy.yaml --env-file .env.deploy up -d --no-deps backend
```

Swap `backend` for `paywall`, `web`, `yjs` or `peerjs` as needed. For `coturn`, whose image never
changes with a deploy, `$DC up -d coturn` is enough.

| You see | It means | Do this |
|---|---|---|
| CI green but the test server didn't update | serverlan's autodeploy didn't run or failed | Check the deploy monitor, or deploy it yourself with `deploy-test.sh` (section 2). |
| `deploy-production.sh`: `is not on main` | The SHA isn't a merged commit | Paste the full 40 characters from section 4a. |
| `deploy-production.sh`: `… not found` | That version's images are gone (10 newer builds since) or it never reached the test server | QA approves a newer version; start again from 4a. |
| `deploy-production.sh`: `predates production support` | The commit is older than the production setup | Pick a newer commit. |
| `Could not log in to … over IAP after 3 attempts` | SSH through IAP refused. Nothing on the VM changed. | Re-run. If it keeps failing, check cd-deployer's OS Login role on the VM and the VM's disk space. |
| `service "db" is not running` | The database is down (or a new VM where 10i wasn't done) | `$DC up -d db`, then re-run the deploy. |
| `health check failed … rolling back` | The new version didn't come up; the old one was put back | `$DC logs --tail 50 backend web`. Fix forward with a new pull request. |
| `needs a person now` | The previous version failed its health check too | Check `$DC ps` and the logs straight away. Roll to a known-good SHA (section 5). |
| `==> applying 0XX_….sql` then an SQL error | A migration failed. It rolled back, and no container changed. | Fix with a new migration. Never edit the merged one. |
| Backend log: `AUTODRAFTER_SECRET is invalid` (or `CHAT_ENCRYPTION_KEY`) | That value isn't exactly 64 hex characters | Replace it with `openssl rand -hex 32` output, save it in the password manager, re-run the deploy. |
| Log: `PROBONO_CODE_HMAC_KEY not set` | Pro bono approvals are off, so no new bookings | Set it (section 8), recreate `backend` and `paywall`. |
| Logs: `signature does not verify` on yjs/peerjs | `JWT_SECRET` differs between services | All three read the same `.env.deploy` value. Recreate them all. |
| https://morein.ph: 502 / no healthy upstream | Health check hasn't caught up, or the site is down on the VM | Wait 2 minutes. Then on the VM: `curl -s -o /dev/null -w '%{http_code}\n' http://localhost/` should print `200`. If it does, suspect the `allow-lb-to-prod` firewall rule. |
| Signed in, but not a Super Admin | `BOOTSTRAP_SUPER_ADMIN_NPUB` was wrong, or added after the backend started | `$DC logs backend \| grep BOOTSTRAP`. "not an npub": fix the line. Added late: recreate `backend` (above). |
| Video calls fail only for people on mobile data | Relay misconfigured: wrong `TURN_PUBLIC_IP`/`TURN_INTERNAL_IP`, or the relay firewall rules don't reach the VM | Check both addresses (section 8), then the `allow-turn-*` rules. The in-call diagnostics panel names the failure. |
| Uploads work, then vanish after a deploy | `STORAGE_*` is missing, so files were saved inside the container | Fill the storage block (section 8) and recreate `backend`. Files from before are gone. |
| Backup log: `BACKUP_BUCKET is not set`, or 403 on upload | Missing setting, or the VM can't add to the bucket | Check the `BACKUP_BUCKET` line and the `objectCreator` binding (10e). |
| `Reauthentication failed` / token refresh errors | Your `gcloud` sign-in expired | `gcloud auth login`. |
| `$PVM` or `$ZONE` empty, "expected one argument" | New terminal; the exports from 10a are gone | Run 10a's block again. |
| `gcloud crashed (ConnectionError)` or `SSLError … UNEXPECTED_EOF` | The office network dropped one request | Re-run that one command. "already exists" on the re-run means the first try worked. |
| Certificate `FAILED_NOT_VISIBLE` | Google can't yet see DNS pointing at the LB | Check `dig +short morein.ph` shows only the LB address. Google keeps retrying for about an hour. |
| Certificate `FAILED_CAA_FORBIDDEN` | A CAA record blocks Google | Delete it, or allow both `pki.goog` and `letsencrypt.org`. |

### Logs in Cloud Logging

Each VM runs Google's Ops Agent. It sends every container's output and the VM's system journal
to Cloud Logging, where they stay for 30 days and survive deploys. It sends logs only, no graphs.
The VM's account can't write metrics, so nothing is billed while the project stays under Cloud
Logging's free 50 GB a month. If the agent stops or its config is wrong, only logging stops: the
app is unaffected.

**Give the VMs permission to write logs.** Both VMs share one account, so do this once. It needs a
project Owner.

```bash
# on your laptop
SA=$(gcloud compute instances describe autodrafter-video-test --zone=us-west1-b \
  --format='value(serviceAccounts[0].email)')
gcloud projects add-iam-policy-binding white-list-504802-c8 \
  --member="serviceAccount:$SA" --role=roles/logging.logWriter
```

Don't add `roles/monitoring.metricWriter`. Without it, the agent can't send anything Cloud
Monitoring bills for.

**Install the agent** (once per VM, test server and production):

```bash
# on the VM
curl -sSO https://dl.google.com/cloudagents/add-google-cloud-ops-agent-repo.sh
sudo bash add-google-cloud-ops-agent-repo.sh --also-install
rm add-google-cloud-ops-agent-repo.sh
sudo cp /opt/autodrafter/deploy/ops-agent/config.yaml /etc/google-cloud-ops-agent/config.yaml
sudo systemctl restart google-cloud-ops-agent
systemctl status google-cloud-ops-agent"*" --no-pager
```

**You should see** every unit listed as `active`, with no errors. A config error shows here, and
only logging is affected. A deploy updates `/opt/autodrafter/deploy/ops-agent/config.yaml` but not
the agent's own copy, so after a change to that file, repeat the `cp` and `restart` lines.

**Read the logs.** In the Console, go to **Logging → Logs Explorer** in project
`white-list-504802-c8`:

```
logName="projects/white-list-504802-c8/logs/docker"
labels."compute.googleapis.com/resource_name"="moreinlaw-prod"
jsonPayload.attrs."com.docker.compose.service"="backend"
```

- Use `autodrafter-video-test` for the test server. Swap `backend` for `paywall`, `web`, `yjs` or
  `peerjs`.
- Drop the last line to see every container. That includes `db` and `coturn`, whose lines carry no
  service name.
- Every unexpected server fault is logged as `[bug] …` with an `incident=` id of eight hex
  characters. The same id is on the `x-bug-incident` response header, and MoreInLaw on the phone
  quotes it in a web bug report's pull request, so search the id in Logs Explorer to read the full
  line. The phone can only ask for the faults its own signed-in user hit in the last 30 minutes,
  which the backend keeps in memory, so a restart empties that list but not Cloud Logging.
- `logs/system` in place of `logs/docker` is the VM's system journal: SSH logins, Docker, the
  backup timer.
- **Errors:** add `jsonPayload.message:"ERROR"`. Every entry shows severity "Default", so the
  Severity menu doesn't filter them.
- **Unexpected server faults:** add `jsonPayload.message:"[bug]"`. The backend tags every 500 it
  logs (database, internal and token errors) with `[bug]`; expected 4xx errors are not tagged.
  To produce one on purpose, sign in as the Host and open `/bug-testing` on the site, then press
  "Trigger a server error".
- **Production's per-request traffic** is in the load balancer's log, `resource.type="http_load_balancer"`.
  The app doesn't log each request.

The logs contain user details (npubs, IP addresses), so give log access to project Owners only.

**Cost guard.** Make a budget as in [10h](#10h-budget-alert), with **Services** narrowed to Cloud
Logging and Cloud Monitoring, an amount of $1, and an alert at 100%.
- Any logging charge then sends an email. A whole-project budget can't do this, because the VMs
  cost money every month.
- **Logging → Logs Storage** shows this month's volume against the free 50 GB.
- If the alert ever fires, run `sudo systemctl stop google-cloud-ops-agent"*"` on the VM. It stops
  logging there until the next reboot, and the app keeps running.

---

## 13. Related docs

- [CLAUDE.md](../../CLAUDE.md): CI jobs, migrations and coordination rules, environment variables
- [webrtc/docs/deployment-env-checklist.md](../../webrtc/docs/deployment-env-checklist.md):
  settings that fail silently, and how to re-audit them
- [webrtc/scripts/README.md](../../webrtc/scripts/README.md): the deploy, migration and release
  scripts
- [webrtc/.env.deploy.example](../../webrtc/.env.deploy.example): the commented settings template
- [webrtc/docker-compose.deploy.yaml](../../webrtc/docker-compose.deploy.yaml): every container
  and setting, with the reasons in comments
- [webrtc/docs/networking/gcp-video-field-test-guide.md](../../webrtc/docs/networking/gcp-video-field-test-guide.md):
  how a video call connects and how to diagnose one (its section 5 predates CD and describes the
  old manual deploy)
- [webrtc/docs/badges/host-setup.md](../../webrtc/docs/badges/host-setup.md): Host identity and
  badge settings
- [db/migrations/SHARED_DB_CATCHUP.md](../../db/migrations/SHARED_DB_CATCHUP.md): catching up the
  shared LAN dev database
- CI: [.ngit/act/workflows/ci.yml](../../.ngit/act/workflows/ci.yml); deploy scripts:
  [webrtc/scripts/deploy/](../../webrtc/scripts/deploy/), described in
  [webrtc/scripts/README.md](../../webrtc/scripts/README.md)
