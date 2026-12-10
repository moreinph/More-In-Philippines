# Deploy monitor

A page on the mini PC (`serverlan`) that shows where a deploy stands, what
each server runs, and what ngit-ci is running for
MoreInLaw - Online and Offline: **http://serverlan.local:8787**. A maintainer
can also cancel CI runs and deploy to the test server from it (see
[Buttons](#buttons)). For scripts:
`/api/state` (the same pushed live as Server-Sent Events at `/api/stream`), a
CI job's log split into steps at `/api/job-log?run=<id>&job=<name>`, and the connection checked again
now at `/api/connection/live` (at most every 30 seconds, however often asked).
`POST /api/connection/recheck/relays` and `POST /api/connection/recheck/speed`
back the Connection tab's two buttons: a relay check at once (refused with a
429 within 10 seconds of the last) and a saved speed test (429 within 5 minutes
of the last press, 409 while CI or a deploy runs).

The page is live: it holds `/api/stream` open and redraws on every change,
with no refresh. CI follows the relays as events arrive; the deploy sources
are checked every 10 seconds.

Four tabs sit in a sidebar (across the top on a phone, as icons below 480px),
each with its status beside it. Links open a tab (`#overview`, `#servers`,
`#ci`, `#ci-online`, `#ci-offline`, `#connection`) or a CI run (`#run-` and the run's first 8 hex
characters). Night mode, at the foot of the sidebar, switches between Auto (the
device's setting), Light and Dark, remembered per browser. The finer facts
(check interval, typical times, coordinator heartbeat, audit log) sit behind
**About this page**.

- **Overview**: one sentence saying what the auto deploy is doing (with the
  step, a progress bar and the expected finish while deploying), one warning
  line ("and N more"), a tile each for the test server, production and Online
  and Offline CI, and the five latest deploys and runs. Every tile and item
  opens its detail.
- **Servers**: `main` → test server → production side by side, each with its
  version, commit message, author and when it got there, and how far behind
  the one before it is. Below, the version history: a test deploy opens to its
  steps (cloning and checking CI, building, pushing, copying,
  backup/migrate/roll) with each one's start and length.
- **CI**, laid out like GitHub Actions: runs of the last two days, filterable
  by repository, with status, title, commit, author, branch, age and length,
  one line for the two runners, and the queue in start order with each run's
  estimated start and end (a repository filter keeps a run's place in the
  whole line, since both share the runners). A run opens to its jobs, a
  job to its steps and their log, with the failed step open. ngit-ci
  publishes every job's result and log only when the whole run ends, so
  while it runs, jobs and logs come from act's own output on the runner,
  refreshed every 5 seconds. A published log can be only the end of a long
  log, shown as "Earlier output".

- **Connection**: first, two columns, **CI** and **Deployment**, each listing
  what it reaches over the line and how fast: internet download and upload in
  Mbps, the CI relays' response time, the git servers' Mbps and response time,
  and for a deploy the image registry (`REGISTRY_URL`, where it pushes its four
  images; its 401 to anyone not signed in counts as an answer). Upload leads
  the Deployment column, as pushing the images is a deploy's longest step.
  While the tab is open the relays, git servers and registry are checked again
  every 30 seconds (`CONNECTION_LIVE_EVERY`); those checks are not saved, so the
  history below keeps one sample per 5 minutes. The internet's Mbps stays the
  30-minute speed test's, as testing it more often would slow CI, unless
  someone presses "Run speed test" (once per 5 minutes, never during CI or a
  deploy); "Recheck relays" checks them now, once per 10 seconds. Below them,
  the mini PC's internet, which is the CI coordinator's, since both run there: download, upload and response time from a speed test (10 MB
  down, 2 MB up from Cloudflare, every 30 minutes, about 250 MB a working day),
  and each relay's and git server's response time every 5 minutes. Each shows
  its normal (the middle value of the last 7 days) and usual range. The speed test waits
  while CI or a deploy runs, so it neither slows them nor records a falsely
  slow line. A test that runs out of time still counts what it moved; a
  failure is kept as a failure, not a zero, and left out of normal. Normal
  appears after 6 measurements. The git servers' speed is of their branch
  list, which is small, so it is rough.

The expected finish adds CI time left, the wait for the next timer check and
the deploy, each the median of the last five runs (CI times the monitor has
seen, deploy step times from the journal); until there are any, 15 min for CI
and about 25 min for a deploy. ngit-ci does not publish which dind (`dind` or
`dind-b`) a run uses, so runners are numbered in the order their runs started.

Warnings: CI is red or never started (with the `ngit ci trigger` command to
start it); the auto deploy has stopped checking; a deploy was stopped
part-way; a deploy or run should end after the mini PC's usual 5:04 PM
shutdown; the auto deploy counts a commit as done although the test server
runs something else (with the command that clears it); a server is not
answering; the CI coordinator's heartbeat has stopped; the relays are
unreachable; more runs report running than there are runners; the internet is
below half its normal speed; relays answer at over twice their normal time;
a relay or git server failed two checks in a row.

A pop-up appears when a `main`'s CI ends or the test server's version changes
(a desktop notification too, where the browser allows one: it needs HTTPS or
localhost, so not over plain `http://serverlan.local`).

## Where the facts come from

| What | Source |
|---|---|
| `main` and commit details | `git ls-remote`, plus a no-checkout clone kept in the `data` volume |
| CI result that gates the auto deploy | `ngit ci status --json` (ngit v3.0.5, checksum-pinned in the Dockerfile) |
| The CI tab, job logs included | the coordinator's signed events on the relays (Workflow Progress 39842, Workflow Result 9842, Job Result 9841, Advertisement 19843), followed live with `nak req --stream` (nak v0.20.7, checksum-pinned); PR titles (1618) and names (kind 0) looked up once each; renames (`ngit pr set-subject`, label 1985) re-read every 30 seconds, from the PR's author or a maintainer the repository announcement (30617) lists |
| A running CI run's jobs and logs | act's output as the coordinator's act guard copies it, `/data/act-logs` in the `ngit-ci_coordinator-data` volume, mounted read-only; readable through the coordinator's group (999), as the act guard writes it with umask 027. Without it, jobs show only once the run ends |
| Offline's `main` | `git ls-remote` |
| Who wrote a commit (deploys, servers, Online's push runs) | the commit's author in the no-checkout clone, so not for Offline, which has none; an npub shows as its kind 0 profile name once one is found |
| Auto deploy steps and timings | the host's journal for `autodeploy.service`, mounted read-only |
| Deploys made with the Deploy button | the same journal, for `autodeploy-manual.service` |
| Who asked to cancel a run | the monitor's memory of each signed Cancel, lost on restart |
| What each server runs | the public `/backend/api/version` and `/backend/api/status` |
| Which versions are published for Standard setup firms | the `v` tags in the no-checkout clone (fetched every `RELEASES_EVERY`, 2 min by default), and the setup image's tags in the public registry (`PUBLIC_REGISTRY_URL`), read without signing in |
| A server not up | its public `/backend/api/status`; anything but "up" raises an Overview notice |
| When production changed | the monitor's own record (`/data/history.json`), from the first change it sees |
| Internet speed | `curl` against `SPEEDTEST_DOWN_URL`/`SPEEDTEST_UP_URL` (Cloudflare's speed test by default), kept 30 days in `/data/connection.json` |
| Relay, git server and registry speed | `curl` of each relay's NIP-11 document, each git server's `info/refs` and the registry's `/v2/`, same file |
| Who deployed by hand (optional) | Google Cloud's audit log, below |

The container runs as an unprivileged user in the host's `systemd-journal`
group. It has a read-only root filesystem, no capabilities and no Docker
socket. It shows only the `==>` step lines, never the raw deploy logs. Its one
writable way out is the buttons' request folder, below.

## Host

The Docker and Host tabs only read. Nothing on them can start, stop or remove anything.

- **Docker.** The monitor never mounts the Docker socket. Instead it asks a
  `docker-socket-proxy` sidecar on an internal network. The sidecar answers only
  `GET` on containers (`CONTAINERS=1`, `POST=0`) and refuses images, exec and every
  write. A stopped `ci-*` or buildx container older than an hour is listed as a
  leftover the nightly prune missed. The tab only lists it.
- **Host.** A container can't see the host's units or sensors. So
  `deploymon-host.timer` runs `host-snapshot.sh` as `autodeploy` every 10 s. The script writes
  `/var/lib/deploymon/host/host.json`: load, memory, disks, temperatures and the
  watched units' state. The folder is mounted read-only into the monitor. A snapshot
  older than 60 s shows as stale. Install it once, as root:
  `sudo bash webrtc/scripts/deploy/install-deploymon-host.sh`.

## Buttons

- **Cancel**, on a running run (in the list and on its page), and **Cancel
  all running**, beside the runner line. The pull request then shows the run as
  failed, since ngit-ci has no cancelled state. Queued runs stay, and the next
  one starts at once. A queued run has a Cancel too: ngit-ci's queue cannot be
  edited, so the cancel is held, and the run is stopped as soon as its jobs
  start (after about a minute of cloning). Cancel all takes only the runs of repositories the
  signer maintains. A run spends its first minutes cloning before its jobs
  start, and only started jobs can be stopped: a Cancel pressed then shows
  "waits for the jobs to start", and the monitor sends it again as they do
  (it forgets this on restart).
- **Retry**, on a finished run that did not pass (in the list and on its
  page): the extension signs a Manual Trigger (kind 9840) naming the run's
  repository, commit and workflow hash, as `ngit ci trigger` would, and the
  monitor publishes it to the CI relays. The trigger is its own signature, so
  it takes no NIP-98 event; the monitor takes it only if it matches the run
  exactly, is under a minute old, used once and signed by a maintainer, and
  retries a run at most once in 10 minutes. A pull request's run keeps its
  pull request; a push run its branch.
- **Deploy to test**, on `main` and in every version history row's **⋯** menu:
  builds that commit and rolls it out as the auto deploy does. An older commit
  takes the test server back until the next new commit on `main`. It refuses
  a commit without green CI unless "Deploy even if CI isn't green" is ticked
  (`deploy-test.sh --skip-ci`); the history then says "CI check skipped". The
  auto deploy never skips it.
- **Deploy to production** only shows the `deploy-production.sh` command for
  the commit the test server runs, to run from a maintainer's own computer.
  It checks no CI: it needs only the images the test server's deploy built.
  The mini PC holds no production key (AD.1 in
  `webrtc/docs/gitworkshop/GITWORKSHOP_MIGRATION_REQUIREMENTS.md`).
- **Publish…**, in the Deploys tab's Publish images list, on a `v` version not yet published,
  only shows the `publish-images.sh <version>` command, to run from a maintainer's own
  computer with `PUBLIC_AR_HOST` in their deploy.env. The public registry is what every new
  firm installs (`setup:latest`), so the mini PC holds no key that can write to it. A version
  is published once `setup:<version>` is there, since that image is pushed after the four
  others. The list shows the newest 4 versions, plus the one `setup:latest` points to if it
  is older. A version made before the Standard setup (no `webrtc/Dockerfile.setup`) is left
  out, as the script refuses it.

A press needs a Nostr browser extension (nos2x, Alby) signed in with a key
the repository's announcement lists as a maintainer. The page asks it to sign
a NIP-98 event for that URL and body; the monitor checks it with `nak`, takes
it only within a minute of signing and only once, then writes a JSON file to
`/var/lib/deploymon/requests/{ci,deploy}/`. Two systemd path units on the host
start the helper for each, as `autodeploy`, which already holds
test-deployer's key and is in the `docker` group:

| Request | Unit | Helper |
|---|---|---|
| Cancel, Cancel all | `deploymon-ci.path` → `.service` | `ci-cancel.sh`: SIGINT to the run's `act` in the coordinator, only when exactly one matches |
| Deploy to test | `autodeploy-manual.path` → `.service` | `manual-deploy-test.sh`: `deploy-test.sh` under the timer's lock |

Install once on the mini PC, from a checkout of this repository (needs sudo):

```bash
cd webrtc/scripts/deploy
sudo install -d -o 10001 -g autodeploy -m 2770 /var/lib/deploymon/requests \
  /var/lib/deploymon/requests/ci /var/lib/deploymon/requests/deploy
sudo install -o autodeploy -g autodeploy -m 755 ci-cancel.sh manual-deploy-test.sh /home/autodeploy/deploy/
sudo install -m 644 systemd/deploymon-ci.{path,service} systemd/autodeploy-manual.{path,service} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now deploymon-ci.path autodeploy-manual.path
```

Then rebuild the monitor (below). The buttons appear once both request
folders exist. The folder is owned by the container's user (10001) and group
`autodeploy` with setgid, so the helpers can read and delete each request.
What happened shows in `journalctl -u deploymon-ci -u autodeploy-manual`.

## Run or update it

From this folder on the mini PC (a copy lives in `~/deploy-monitor`):

```bash
docker compose up -d --build
```

It restarts with the machine (`restart: unless-stopped`). History lives in
the `deploy-monitor_data` volume.

## Tests

```bash
python3 -m unittest discover -s tests -t .
bash ../tests/ci-cancel.test.sh && bash ../tests/manual-deploy-test.test.sh
```

The fixtures are a real `autodeploy.service` journal (2026-10-23 to
2026-10-30) and real `ngit ci status --json` output.

## Naming who deployed (off until a key is added)

Production is deployed from a maintainer's laptop, so the mini PC cannot see
who did it. Every maintainer deploy borrows `cd-deployer`, though, and Google
logs each borrow under the person's own account. With a read-only key, the
monitor names everyone who borrowed it shortly before a server's version
changed: 30 minutes for production, 90 for a by-hand test deploy.

1. In the Google Cloud console, create a service account `deploy-monitor` with
   the role **Private Logs Viewer** (`roles/logging.privateLogViewer`); the
   borrow records are data-access logs, which plain Logs Viewer cannot read.
   Create a JSON key for it.
2. On the mini PC, from `~/deploy-monitor`:
   ```bash
   cp ~/Downloads/<key>.json secrets/deploy-monitor.json
   sudo chown 10001:10001 secrets/deploy-monitor.json && sudo chmod 400 secrets/deploy-monitor.json
   docker compose restart
   ```
3. The page footer then says the audit log is on. Rotate the key like
   `test-deployer`'s.

This part has not run against the real audit log yet: the log filter
(`resource.labels.email_id`) is unconfirmed until a key exists. If the footer
shows an "audit log" error, that filter is the first suspect. If two
maintainers borrowed the account within the window, both are named.