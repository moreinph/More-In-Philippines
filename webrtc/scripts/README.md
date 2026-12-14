# `setup-docker.sh`

One-time local setup so a new machine can run the integration test suite
(`./postman/run-all.sh`).

## What it does

1. Checks Docker is installed
2. Checks the `docker compose` v2 plugin is available
3. Checks the Docker daemon is actually running
4. Creates `webrtc/.env.test` if it doesn't exist yet — this file is gitignored on
   purpose (it's throwaway, local-only test config, never real secrets), so a fresh
   clone won't have it. Its `AUTODRAFTER_SECRET`/`CHAT_ENCRYPTION_KEY` values are
   freshly generated with `openssl rand -hex 32` each time it's created.
5. Builds the backend Docker image once, so the first real test run isn't also
   paying for that build time

It's safe to run more than once — it leaves `.env.test` alone if it already exists,
and Docker reuses cached layers on repeat builds.

## How to run it

From the `webrtc/` directory:

```bash
./scripts/setup-docker.sh
```

If it's not executable (permissions don't always survive a copy/clone):

```bash
chmod +x scripts/setup-docker.sh
./scripts/setup-docker.sh
```

## Requirements

- [Docker](https://docs.docker.com/get-docker/) with the Compose v2 plugin, running
- [`openssl`](https://www.openssl.org/) (already present on virtually every Linux/macOS
  install) — only needed the first time, to generate `.env.test`'s test-only keys

## After it finishes

Run the integration test suite:

```bash
./postman/run-all.sh
```

See `../postman/README.md` for how that test suite itself works (naming conventions,
fixtures, CI wiring, etc.) if you're adding new tests rather than just running them.

# `deploy-roll.sh` and `deploy-migrate.sh`

These two run on the **GCP test VM**, not on your machine. `deploy/deploy-test.sh` (and
`deploy/deploy-production.sh` for production) copies them to `/opt/autodrafter/scripts/` and runs
`deploy-roll.sh <commit-sha> <release-label>` over an IAP tunnel; `deploy/rollback.sh` runs it
with an earlier SHA. The release label is
`git describe` (`v0.9.0`, or `v0.9.0-3-gabc1234` three commits later), which the backend reports
at `GET /api/version` and the page puts in bug reports.

- `deploy-roll.sh` backs up the database, runs `deploy-migrate.sh`, swaps backend/paywall/web/yjs/peerjs
  to the new image tag, health-checks, and rolls back to the previous tag if the new one
  doesn't come up. `db` and `coturn` are never restarted. The health check goes through Caddy
  the way a browser does (HTTPS on the test server, plain HTTP on :80 when `.env.deploy` sets
  `CADDYFILE=Caddyfile.lb` behind the load balancer) and, for images that carry
  `caddy/routes.caddy`, also proves `/backend`, `/yjs` and `/peerjs` each reach their own service.
  Older images skip those route checks, so rolling back to one still works.
- `deploy-migrate.sh` applies each `db/migrations/*.sql` file the VM's `deploy_migrations`
  table doesn't list yet, one transaction per file. A new migration must not contain its own
  `BEGIN`/`COMMIT` or `CREATE INDEX CONCURRENTLY`.

- `make-deploy-bundle.sh <out.tgz> [test|production]` builds the tarball of files a deploy copies
  to a VM's `/opt/autodrafter` (compose file, relay config, database init files, deploy and backup
  scripts, the backup timer, migrations). Both deploy workflows use it; `production` leaves out
  the test snapshot `db/dump.sql`.

For a **new** production server:

- `make-prod-schema.sh` (run on a dev machine, needs Docker) regenerates `db/prod-schema.sql`:
  `dump.sql`'s schema with every replayable migration applied on top, no test accounts or data,
  the reference rows the app needs, and `deploy_migrations` pre-filled so the first deploy
  doesn't re-run migrations the schema already has. It prints how the result differs from
  `dump.sql` alone; only cosmetic differences are expected. A new server uses it by setting
  `DB_INIT_FILE=prod-schema.sql` in its `.env.deploy` before its database first starts. It
  contains no accounts at all; the first Super Admin is added separately.
- `backup-to-gcs.sh` is the production VM's nightly backup: `pg_dump`, a `pg_restore --list`
  check, then an upload to `gs://$BACKUP_BUCKET/nightly/YYYY/MM/` (last 7 also kept on the VM).
  Run by `deploy/systemd/autodrafter-backup.timer` at 02:00 Philippine time; that file has the
  install commands. Production only, never the test server. With `BACKUP_BUCKET` unset it skips.
  How long the bucket keeps backups is its lifecycle rule, since the VM can only add files.

To run one by hand on the VM (emergency only):

```bash
gcloud compute ssh autodrafter-video-test --zone=us-west1-b --tunnel-through-iap
sudo bash /opt/autodrafter/scripts/deploy-roll.sh <tag> [label]   # a commit SHA, or `latest`
```

# `check-migrations.sh`

Gives every new `db/migrations/*.sql` file the strict run `deploy-migrate.sh` will give it on the
servers, before it gets there. CI's `migrations` job runs it on every PR and every push to
`main`; run it yourself before pushing a migration (needs Docker and python3, about a minute):

```bash
bash webrtc/scripts/check-migrations.sh            # working tree vs origin/main
bash webrtc/scripts/check-migrations.sh <base> <head>   # any two refs, e.g. a PR's range
```

It fails when:

- a migration already on the base branch was edited or renamed (servers track them by name);
- a new file has its own `BEGIN`/`COMMIT` or `CONCURRENTLY`;
- a new file errors on top of the base branch's `dump.sql`, or errors when run a second time;
- the result doesn't match `webrtc/db/dump.sql` structurally — i.e. the migration wasn't mirrored
  into `dump.sql`, or was mirrored differently. The diff it prints shows which side has what.

# Releases

Versions follow [SemVer](https://semver.org) and MoreInLaw - Offline's convention: tag `v0.9.0`, title
"MIL - Online 0.9.0 (alpha)". Cut one from GitHub → Actions → **Release** → Run workflow, with the
version (no `v`) and a stage. It only accepts a commit that already passed CI on `main`, labels
that commit's images in Artifact Registry with the version (nothing is rebuilt), and creates the
tag and a GitHub Release. `1.0.0-rc.1`-style versions are marked pre-release; the rest become the
repo's "latest" release.

The notes come from `release-notes.sh`: only the commits since the previous `v*` tag, grouped by
their conventional-commit type into Breaking changes / Features / Fixes, with tests, docs and CI
folded under "Other changes". Merge commits are left out. The workflow's optional **summary** input
goes on top. Preview a release's notes locally before cutting it:

```bash
git fetch --tags
bash webrtc/scripts/release-notes.sh v0.9.1 origin/main
```

This is why commit messages matter: a `fix(video): ...` subject is exactly the line QA reads.

- `0.9.x`: QA builds. `1.0.0-rc.N`: launch candidates. `1.0.0`: launch.
- Then: bug fix → PATCH, new feature → MINOR, a change that breaks the MoreInLaw - Offline app's use of
  the API → MAJOR.

# More-In-Philippines

More-In-Philippines is the copy of MoreInLaw that organizations fork to run their own instance:
MoreInLaw without the maintainer-only parts (`philippines/strip/`). Each release reaches it by
itself: on serverlan, `ph-sync.timer` runs `philippines/auto-to-philippines.sh` every 15 minutes,
which sends the newest `v*` tag through that release's own `philippines/to-philippines.sh`. Its
commit is a merge of More-In-Philippines' `main` and the release, keeps `db/migrations` (with
maintainer-only migrations stubbed so `update.sh` upgrades existing fork databases), and pushes a
lightweight `v*` release tag on the More-In-Philippines commit so forks can merge each release tag
without force. Check what it did with `journalctl -u ph-sync`.

When a release fails with "refresh strip/online-to-ph.patch", the release changed a stripped
file. Refresh the patch (see the top of `to-philippines.sh`), merge it to `main`, and cut a new
release; the failed one is not tried again.

By hand, to test a copy before anything is sent, or once more after MoreInLaw's history is
rewritten:

```bash
webrtc/scripts/philippines/to-philippines.sh --out /tmp/ph v0.9.6      # build and check only
webrtc/scripts/philippines/to-philippines.sh --push --restart v0.9.6   # replace main by force
```

Setting it up on serverlan, once: as `autodeploy`, `ngit account login` with a More-In-Philippines
co-maintainer's key; copy `philippines/auto-to-philippines.sh` to `/home/autodeploy/deploy/`
(each release brings its own `to-philippines.sh`) and `deploy/systemd/ph-sync.*` to `/etc/systemd/system/`;
write the release More-In-Philippines already holds to `~/.local/state/ph-sync/released` (its
commit id), then `sudo systemctl daemon-reload && sudo systemctl enable --now ph-sync.timer`.
Tests: `bash webrtc/scripts/philippines/tests/to-philippines.test.sh` and
`auto-to-philippines.test.sh` beside it.

# Deploy settings: `deploy.env`

Every script in `deploy/` reads its settings from one file, `deploy/deploy.env` beside them, which git
ignores (or the file `DEPLOY_ENV_FILE` names). None has a built-in default. A fork that kept
MoreInLaw's project, registry or repository would otherwise build and deploy into ours, so a
missing setting stops the script, naming it, before anything is touched. A value set in your
shell wins over the file.

Set it up once per machine: copy `deploy/deploy.env.example` to `deploy/deploy.env` and
fill it in. The example lists every setting and which script needs it: `TEAM_REPO`,
`GCP_PROJECT`, `AR_HOST`, `GCP_DEPLOY_SA`, `VM_NAME`, `VM_ZONE`, `PROD_VM_NAME`,
`PROD_VM_ZONE` and `CHUNK_BUCKET`. MoreInLaw's own values are in `docs/deployment/DEPLOYMENT.md`,
"Deploy settings: MoreInLaw's `deploy.env`"; never commit a filled-in copy.

**serverlan** keeps the same file beside its copy of the scripts, `/home/autodeploy/deploy/deploy.env`. The
`autodeploy` units load it too, so it also holds the key-file sign-in
(`CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE`, `CLOUDSDK_CORE_PROJECT`, `CLOUDSDK_CORE_ACCOUNT`)
that used to sit in the units, and `TEAM_REPO` replaces the old `AUTODEPLOY_REPO`. When
updating serverlan's copy of these scripts and units, in this order:

1. Write `deploy.env` there from the old `autodeploy.env` and the three `CLOUDSDK_*`/`GCP_DEPLOY_SA`
   lines the units had, with `AUTODEPLOY_REPO` renamed `TEAM_REPO`.
2. Copy the scripts to `/home/autodeploy/deploy/` and the units to `/etc/systemd/system/`, then
   `sudo systemctl daemon-reload`.
3. Press *Deploy to test* on the deploy monitor once and check it reaches the test server.

Until step 2, serverlan runs its old copy unchanged.

# `deploy/deploy-test.sh`

Nothing deploys from CI: a maintainer deploys one commit of gitworkshop's `main` to the test
server from their own machine, building the images, rolling the VM and uploading the code chunks.

```bash
webrtc/scripts/deploy/deploy-test.sh [--repo <nostr-url>] [--no-chunks] <commit-id>
```

It refuses a commit that is not on gitworkshop's `main`, one without a green maintainer-directed
ngit-ci run, or an expired Google sign-in (`gcloud auth login`), before building anything. Then it
acts as `cd-deployer` (your Google account needs Service Account Token Creator on it), builds the
four images from that commit, pushes them and runs `deploy-roll.sh` on the VM. Google's logs
record who did it. Tests: `bash webrtc/scripts/deploy/tests/deploy-test.test.sh`.

