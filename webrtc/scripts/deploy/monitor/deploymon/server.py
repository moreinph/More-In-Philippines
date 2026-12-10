"""Polls every source on a timer, follows CI on the relays, and serves the page,
/api/state and /api/stream (the same state, pushed as Server-Sent Events), and on
request a CI job's log split into steps (/api/job-log), kept out of the pushed
state for its size."""

import json
import logging
import os
import re
import threading
import time as clock
from datetime import datetime, time, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs
from zoneinfo import ZoneInfo

from . import sources
from .actions import MAX_BODY, Actions, Refused, nak_publish
from .actlive import ActLogs
from .actlog import parse_act_log
from .audit import AuditClient, who_deployed
from .connection import Connection, RecheckRefused
from .board import (KIND_ADVERT, KIND_LABEL, KINDS, Board, decode_npub, pr_renames, pr_title, profile_name,
                    repo_maintainers)
from .estimate import Estimator
from .history import History
from .journal import parse_runs
from .releases import ReleasesWatcher
from .status import Snapshot, build_state, sha_from_label
from .stream import RelayStream, nak_events
from .workflow import add_needs, parse_jobs, run_list, workflow_key
from .docker import Docker
from .host import read_host

log = logging.getLogger("deploy-monitor")
STATIC = Path(__file__).resolve().parent.parent / "static"
ASSET_NAME = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9._-]*")
ASSET_TYPES = {".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
               ".png": "image/png", ".woff2": "font/woff2", ".map": "application/json"}
# A production deploy builds nothing, so it borrows cd-deployer minutes before
# the version changes; a by-hand test deploy builds first, which takes longer.
AUDIT_WINDOW = {"production": timedelta(minutes=30), "test": timedelta(minutes=90)}
# Two days of results give the recent table and the estimates enough runs; a
# reconnect asks for them again, so this also bounds what a restart re-reads.
CI_HISTORY = timedelta(days=2)
# A PR whose title or author no relay returns stops being asked for after this.
LOOKUP_ATTEMPTS = 3
ADVERT_REFRESH_SECS = 5 * 60


def env(name, default):
    return os.environ.get(name) or default


def repo_name(nostr_url):
    return nostr_url.rstrip("/").rsplit("/", 1)[-1]


def repo_owner(nostr_url):
    return decode_npub(nostr_url.removeprefix("nostr://").split("/", 1)[0])


class Config:
    def __init__(self):
        self.port = int(env("MONITOR_PORT", "8787"))
        self.repo = env("REPO_URL", "nostr://npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v/"
                                    "relay.ngit.dev/MoreInLaw-Online")
        self.repo_web = env("REPO_WEB", "https://gitworkshop.dev/npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v/"
                                        "relay.ngit.dev/MoreInLaw-Online")
        self.test_url = env("TEST_URL", "https://34-82-219-36.sslip.io")
        self.prod_url = env("PROD_URL", "https://morein.ph")
        self.unit = env("AUTODEPLOY_UNIT", "autodeploy.service")
        self.manual_unit = env("MANUAL_DEPLOY_UNIT", "autodeploy-manual.service")
        self.offline_repo = env("OFFLINE_REPO_URL", "nostr://npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v/"
                                                    "relay.ngit.dev/MoreInLaw-Offline")
        self.poll_secs = int(env("POLL_SECS", "10"))
        self.ci_poll_secs = int(env("CI_POLL_SECS", "60"))
        self.data = Path(env("DATA_DIR", "/data"))
        self.tz = ZoneInfo(env("TZ", "Asia/Manila"))
        shutdown = env("SHUTDOWN_AT", "17:04")
        self.shutdown_at = time.fromisoformat(shutdown) if shutdown != "none" else None
        self.coordinator = env("CI_COORDINATOR", "npub13u08yw72cu3lr7404ev73smjadvwhwf7pc8yuvfpgufwfdhyy99q2wafl5")
        self.workflow = env("CI_WORKFLOW", ".ngit/act/workflows/ci.yml")
        # NGIT_CI_MAX_CONCURRENT_JOBS on serverlan: one runner per slot.
        self.ci_capacity = int(env("CI_CAPACITY", "2"))
        # The coordinator's act-logs folder, mounted read-only; without it jobs show only what the relays say.
        self.act_logs = env("ACT_LOGS_DIR", "/act-logs")
        self.act_poll_secs = int(env("ACT_POLL_SECS", "5"))
        self.ci_relays = env("CI_RELAYS", "wss://relay.ngit.dev,wss://gitnostr.com,wss://index.ngit.dev").split(",")
        self.lookup_relays = env("LOOKUP_RELAYS", "wss://relay.ngit.dev,wss://gitnostr.com,wss://purplepag.es,"
                                                  "wss://relay.damus.io,wss://nos.lol").split(",")
        self.audit_key = Path(env("AUDIT_KEY_FILE", "/secrets/deploy-monitor.json"))
        self.gcp_project = env("GCP_PROJECT", "white-list-504802-c8")
        self.deploy_sa = env("DEPLOY_SA", "cd-deployer@white-list-504802-c8.iam.gserviceaccount.com")
        # Where the buttons' requests go for the host's helpers; without it the buttons are off.
        self.requests = Path(env("REQUESTS_DIR", "/requests"))
        self.speedtest_down = env("SPEEDTEST_DOWN_URL", "https://speed.cloudflare.com/__down?bytes=10000000")
        self.speedtest_up = env("SPEEDTEST_UP_URL", "https://speed.cloudflare.com/__up")
        self.speedtest_up_bytes = int(env("SPEEDTEST_UP_BYTES", "2000000"))
        # About 12 MB a test: every 30 minutes is about 250 MB over a working day.
        self.speedtest_every = int(env("SPEEDTEST_EVERY", "1800"))
        self.relay_probe_every = int(env("RELAY_PROBE_EVERY", "300"))
        self.git_servers = env("GIT_SERVERS", "relay.ngit.dev,gitnostr.com").split(",")
        # deploy-lib.sh's AR_HOST: where a deploy pushes its four images.
        self.registry_url = env("REGISTRY_URL", "https://asia-southeast1-docker.pkg.dev/v2/")
        # publish-images.sh's PUBLIC_AR_HOST, which Standard setup firms install from; read without signing in.
        self.public_registry_url = env("PUBLIC_REGISTRY_URL",
                                       "https://asia-southeast1-docker.pkg.dev/v2/moreinlaw-public-images/moreinlaw/").rstrip("/") + "/"
        self.releases_every = int(env("RELEASES_EVERY", "120"))
        # Rechecked this often only while the Connection tab is open; the history keeps relay_probe_every.
        self.live_every = int(env("CONNECTION_LIVE_EVERY", "30"))
        # Empty leaves the Docker tab saying it is not connected; compose sets it to the proxy.
        self.docker_proxy = env("DOCKER_PROXY_URL", "")
        self.host_snapshot = Path(env("HOST_SNAPSHOT", "/host/host.json"))
        self.system_every = int(env("SYSTEM_EVERY", "10"))


class CiWatcher(threading.Thread):
    """`ngit ci status` asks relays and takes up to a minute, so it runs on its
    own clock; a concluded result never changes and is kept."""

    def __init__(self, repo, interval):
        super().__init__(daemon=True)
        self.repo = repo
        self.interval = interval
        self.sha = None
        self.results = {}
        self.error = None
        self.wake = threading.Event()

    def watch(self, sha):
        if sha != self.sha:
            self.sha = sha
            self.wake.set()

    def get(self, sha):
        return self.results.get(sha)

    def run(self):
        while True:
            sha = self.sha
            cached = self.results.get(sha)
            if sha and not (cached and cached.state not in ("none", "running", "unknown")):
                try:
                    self.results[sha] = self.repo.ci_status(sha)
                    self.error = None
                except Exception as e:  # shown on the page, retried next round
                    self.error = f"ngit ci status: {e}"
                    log.warning(self.error)
            self.wake.wait(self.interval)
            self.wake.clear()


class Hub:
    """The latest state, and the browsers waiting for the next one."""

    def __init__(self):
        self.cond = threading.Condition()
        self.version = 0
        self.body = b"{}"

    def publish(self, state):
        body = json.dumps(state).encode()
        with self.cond:
            if body == self.body:
                return
            self.body = body
            self.version += 1
            self.cond.notify_all()

    def wait(self, seen, timeout):
        with self.cond:
            self.cond.wait_for(lambda: self.version != seen, timeout)
            return self.version, (self.body if self.version != seen else None)


class Monitor:
    def __init__(self, cfg):
        self.cfg = cfg
        cfg.data.mkdir(parents=True, exist_ok=True)
        self.history = History(cfg.data / "history.json")
        self.repo = sources.Repo(cfg.data / "repo", cfg.repo)
        self.clones = {repo_name(u): sources.Shallow(cfg.data / "workflows" / repo_name(u), sources.https_url_of(u))
                       for u in (cfg.repo, cfg.offline_repo)}
        self.ci = CiWatcher(self.repo, cfg.ci_poll_secs)
        self.releases = ReleasesWatcher(self.repo, cfg.public_registry_url, cfg.releases_every)
        self.tags_fetched_at = None
        self.state = {"warnings": [{"level": "info", "text": "Starting up; the first check is running."}]}
        self.hub = Hub()
        self.head = None
        self.workflows = {}
        self.offline_head = None
        self.coordinator = decode_npub(cfg.coordinator)
        self.labels = {repo_name(cfg.repo): "Online", repo_name(cfg.offline_repo): "Offline"}
        self.board = Board(self.coordinator, labels=self.labels, capacity=cfg.ci_capacity)
        self.board_state = {}
        self.prs, self.names, self.lookup_tries = {}, {}, {}
        self.authors = {}
        # Both replaced whole, never changed in place: the board thread reads them.
        self.renames, self.maintainers = {}, {}
        self.act_logs = ActLogs(cfg.act_logs)
        self.dirty = threading.Event()
        self.started = clock.monotonic()
        self.stream = RelayStream(self.stream_command, self.on_ci_event)
        self.runs, self.manual_runs = [], []
        self.audit_cache = {}
        self.repo_owners = {repo_name(u): repo_owner(u) for u in (cfg.repo, cfg.offline_repo)}
        self.actions = Actions(cfg.requests, ActionWorld(self), repo_name(cfg.repo), publish=nak_publish(cfg.ci_relays))
        # Every git server holds the same repository at the same path, as ngit pushes to all of them.
        repo_path = sources.https_url_of(cfg.repo).split("/", 3)[3]
        self.connection = Connection(cfg.data / "connection.json", relays=[*cfg.ci_relays, *cfg.lookup_relays],
                                     git_urls=[f"https://{host}/{repo_path}" for host in cfg.git_servers],
                                     down_url=cfg.speedtest_down, up_url=cfg.speedtest_up,
                                     up_bytes=cfg.speedtest_up_bytes, speedtest_every=cfg.speedtest_every,
                                     ci_relays=cfg.ci_relays, registry_url=cfg.registry_url or None,
                                     live_every=cfg.live_every)
        self.connection_state = self.connection.summary(datetime.now(cfg.tz))
        self.docker = Docker(cfg.docker_proxy) if cfg.docker_proxy else None
        self.docker_state = {"ok": False, "error": "Reading containers…"}
        self.host_state = {"ok": False, "error": "Reading the host snapshot…"}
        self.audit = None
        if cfg.audit_key.is_file():
            try:
                self.audit = AuditClient(cfg.audit_key, cfg.gcp_project, cfg.deploy_sa)
                log.info("audit log: on")
            except Exception as e:
                log.warning("audit log: key unreadable (%s); off", e)

    def who(self, env):
        cur = self.history.current(env)
        if not self.audit or not cur or not cur["changed_at"]:
            return None
        key = (env, cur["version"], cur["changed_at"].isoformat())
        if key not in self.audit_cache:
            window = AUDIT_WINDOW[env]
            since = (cur["last_seen_before"] or cur["changed_at"]) - window
            imps = self.audit.impersonations(since)
            self.audit_cache[key] = who_deployed(imps, cur["changed_at"], cur["last_seen_before"], window)
        return self.audit_cache[key]

    def stream_command(self):
        since = int((datetime.now(self.cfg.tz) - CI_HISTORY).timestamp())
        kinds = [arg for k in KINDS for arg in ("-k", str(k))]
        return ["nak", "req", "--stream", "-a", self.coordinator, *kinds, "-s", str(since), *self.cfg.ci_relays]

    def on_ci_event(self, event):
        if not self.board.add(event):
            return
        commit = next((t[1] for t in event.get("tags", []) if t[:1] == ["c"] and len(t) > 1), None)
        if commit and commit == self.head:
            self.ci.wake.set()
        self.dirty.set()

    def current(self):
        conn = self.connection_state
        return {**self.state, "warnings": [*self.state.get("warnings", []), *conn["warnings"]],
                "connection": conn, "ci_board": self.board_state, "ci_stream": self.stream.status(),
                "docker": self.docker_state, "host": self.host_state,
                "actions": {"enabled": self.actions.enabled(), "cancelled": self.actions.cancelled(),
                            "cancel_waiting": self.actions.waiting(self.act_logs.started),
                            "maintainers": self.actions.world.by_label(self.labels)}}

    def job_steps(self, run_id, job):
        if not (run_id and job):
            return None
        log = self.board.job_log(run_id, job) or self.act_logs.job_log(run_id, job)
        return parse_act_log(log) if log else None

    def connection_live(self):
        self.connection_state = self.connection.live(datetime.now(self.cfg.tz))
        self.dirty.set()
        return self.connection_state

    def connection_recheck(self, what):
        now = datetime.now(self.cfg.tz)
        if what == "relays":
            self.connection_state = self.connection.recheck_relays(now)
        elif what == "speed":
            self.connection_state = self.connection.recheck_speed(now, self.busy())
        else:
            raise KeyError(what)
        self.dirty.set()
        return self.connection_state

    def busy(self):
        return bool(self.board.running()) or self.state.get("pipeline", {}).get("state") in ("deploying", "retrying")

    def system_loop(self):
        while True:
            started = clock.monotonic()
            now = datetime.now(self.cfg.tz)
            try:
                self.host_state = read_host(self.cfg.host_snapshot, now)
                self.docker_state = self.docker.snapshot(now) if self.docker else {
                    "ok": False, "error": "Not connected: DOCKER_PROXY_URL is unset, so the docker-proxy service is missing."}
                self.dirty.set()
            except Exception:  # both tabs keep their last reading
                log.exception("system check failed")
            clock.sleep(max(self.cfg.system_every - (clock.monotonic() - started), 2))

    def connection_loop(self):
        while True:
            started = clock.monotonic()
            try:
                now = datetime.now(self.cfg.tz)
                self.connection.round(now, self.busy())
                self.connection_state = self.connection.summary(now)
                self.dirty.set()
            except Exception:  # the tab keeps its last numbers; the rest of the page is untouched
                log.exception("connection check failed")
            clock.sleep(max(self.cfg.relay_probe_every - (clock.monotonic() - started), 30))

    def load_workflows(self):
        """Reads each shown run's workflow at the run's own commit: Offline's chained jobs exist only on
        main-dev, and a pull request may change its workflow."""
        loaded = False
        for key in {workflow_key(r) for r in run_list(self.board_state)} - {None} - self.workflows.keys():
            repo, sha, path = key
            if repo not in self.clones or self.lookup_tries.get(key, 0) >= LOOKUP_ATTEMPTS:
                continue
            try:
                self.workflows[key] = parse_jobs(self.clones[repo].show(sha, path))
                loaded = True
                self.dirty.set()
            except Exception as e:
                self.lookup_tries[key] = self.lookup_tries.get(key, 0) + 1
                log.warning("workflow %s unreadable at %s %s: %s", path, repo, sha[:8], e)
        return loaded

    def workflow_loop(self):
        while True:
            try:
                self.load_workflows()
            except Exception:  # graphs fall back to one box per run; the rest of the page is untouched
                log.exception("Loading workflows failed")
            clock.sleep(15)

    def rebuild_board(self):
        cfg = self.cfg
        state = self.board.build(datetime.now(cfg.tz), heads={repo_name(cfg.repo): self.head,
                                                               repo_name(cfg.offline_repo): self.offline_head},
                                 tz=cfg.tz, shutdown_at=cfg.shutdown_at, prs=self.prs, names=self.names,
                                 authors=self.authors, renames=self.renames, live=self.act_logs.live())
        stream = self.stream.status()
        if not stream["connected"] and clock.monotonic() - self.started > 60:
            state["warnings"].insert(0, {"level": "error", "text": (
                f"Not connected to the relays, so the CI view is not live: {stream['error'] or 'connecting'}.")})
        self.board_state = add_needs(state, self.workflows)

    def board_loop(self):
        while True:
            self.dirty.wait(self.cfg.poll_secs)
            self.dirty.clear()
            # Events arrive in bursts (a run's result and its jobs together).
            clock.sleep(0.3)
            try:
                self.rebuild_board()
                self.hub.publish(self.current())
            except Exception:  # the page keeps the last good state
                log.exception("CI board build failed")

    def act_loop(self):
        while True:
            try:
                if self.act_logs.poll(self.board.unfinished()):
                    self.dirty.set()
                # Unfinished, not just running: a cancel pressed while its run is queued must outlive the queue.
                for run_id in self.actions.resend_cancels(self.board.unfinished(), self.act_logs.started):
                    log.info("act started on cancelled CI run %s; sent the cancel again", run_id[:8])
                    self.dirty.set()
            except Exception:  # live job states are a nicety; the relays' results still arrive
                log.exception("Reading act's output failed")
            clock.sleep(self.cfg.act_poll_secs)

    def lookup(self, wanted, store, command, key_of, value_of):
        if not wanted:
            return False
        found = {}
        for e in nak_events(command(sorted(wanted))):
            k, v = key_of(e), value_of(e)
            if k in wanted and v and (k not in found or e["created_at"] > found[k][0]):
                found[k] = (e["created_at"], v)
        for k in wanted:
            if k in found:
                store[k] = found[k][1]
            else:
                self.lookup_tries[k] = self.lookup_tries.get(k, 0) + 1
                if self.lookup_tries[k] >= LOOKUP_ATTEMPTS:
                    store[k] = ""
        return bool(found)

    def refresh_maintainers(self, shown):
        found = dict(self.maintainers)
        # The two monitored repositories always, since the buttons ask about them with no PR shown.
        repos = {(o, r) for _, o, r in shown.values() if o} | {(o, r) for r, o in self.repo_owners.items()}
        for owner, repo in repos:
            events = nak_events(["nak", "req", "-k", "30617", "-a", owner, "-d", repo, *self.cfg.lookup_relays])
            if events:
                found[(owner, repo)] = repo_maintainers(max(events, key=lambda e: e["created_at"]))
        self.maintainers = found

    def refresh_renames(self, shown):
        """Re-read every shown PR's renames: a title can change at any time, unlike its author's name."""
        if not shown:
            return False
        # Until the repository's maintainers are known, its owner stands in for them.
        allowed = {pr: {author, owner, *self.maintainers.get((owner, repo), ())} - {None}
                   for pr, (author, owner, repo) in shown.items()}
        events = nak_events(["nak", "req", "-k", str(KIND_LABEL), "-t", "L=#subject",
                             *[a for pr in sorted(shown) for a in ("-e", pr)], *self.cfg.lookup_relays])
        renames = pr_renames(events, allowed, self.renames)
        changed = renames != self.renames
        self.renames = renames
        return changed

    def lookup_loop(self):
        relays = self.cfg.lookup_relays
        next_advert = 0
        while True:
            try:
                want = self.board.wanted(self.prs, self.names, self.authors)
                changed = self.lookup(want["prs"], self.prs,
                                      lambda ids: ["nak", "req", "-k", "1618", *[a for i in ids for a in ("-i", i)], *relays],
                                      lambda e: e.get("id"), pr_title)
                changed |= self.lookup(want["names"], self.names,
                                       lambda pks: ["nak", "req", "-k", "0", *[a for p in pks for a in ("-a", p)], *relays],
                                       lambda e: e.get("pubkey"), profile_name)
                shown = self.board.shown_prs()
                if clock.monotonic() >= next_advert:
                    self.refresh_maintainers(shown)
                changed |= self.refresh_renames(shown)
                if changed:
                    self.dirty.set()
                if clock.monotonic() >= next_advert:
                    # The advertisement lives only on index.ngit.dev, whose
                    # connection drops; the stream does not win it back on its own.
                    next_advert = clock.monotonic() + ADVERT_REFRESH_SECS
                    for event in nak_events(["nak", "req", "-k", str(KIND_ADVERT), "-a", self.coordinator, "-l", "1",
                                             *self.cfg.ci_relays]):
                        self.on_ci_event(event)
            except Exception as e:  # names and the advertisement are niceties; the board works without them
                log.warning("PR, rename, name and advertisement lookup: %s", e)
            clock.sleep(30)

    def poll(self):
        cfg, errors = self.cfg, []
        now = datetime.now(cfg.tz)
        servers = {"test": sources.read_server(cfg.test_url), "production": sources.read_server(cfg.prod_url)}
        for name, srv in servers.items():
            self.history.observe_server(name, srv["version"], now)

        try:
            self.head = self.repo.head() or self.head
            self.repo.ensure(self.head)
        except Exception as e:
            errors.append(f"gitworkshop: {e}")
        try:
            self.offline_head = sources.ls_remote_head(sources.https_url_of(cfg.offline_repo)) or self.offline_head
        except Exception as e:
            errors.append(f"gitworkshop (Offline): {e}")
        # Tags otherwise arrive only with a new main commit or an unknown server version, so a release
        # tagged between those would be missing from Publish images until one came.
        if self.tags_fetched_at is None or clock.monotonic() - self.tags_fetched_at >= cfg.releases_every:
            self.tags_fetched_at = clock.monotonic()
            try:
                self.repo.fetch_tags()
                self.releases.wake.set()
            except Exception as e:
                errors.append(f"tags: {e}")
        if self.releases.state.get("error"):
            errors.append(self.releases.state["error"])
        self.board.prune(now - CI_HISTORY - timedelta(days=1))
        self.ci.watch(self.head)
        ci = self.ci.get(self.head)
        if self.ci.error:
            errors.append(self.ci.error)
        if self.head and ci:
            self.history.observe_ci(self.head, ci.state, now)

        try:
            self.runs = parse_runs(sources.read_journal(cfg.unit))
            self.manual_runs = parse_runs(sources.read_journal(cfg.manual_unit), unit=cfg.manual_unit)
        except Exception as e:
            errors.append(f"journal: {e}")

        shas = {self.head, *(r.sha for r in self.runs[-60:]), *(r.sha for r in self.manual_runs[-30:])}
        tag_labels = set()
        for srv in servers.values():
            ver = srv["version"]
            short = sha_from_label(ver)
            if short:
                shas.add(short)
            elif ver and ver.startswith("v"):
                tag_labels.add(ver)
        for env in ("test", "production"):
            for c in self.history.changes(env):
                ver = c["version"]
                short = sha_from_label(ver)
                if short:
                    shas.add(short)
                elif ver and ver.startswith("v"):
                    tag_labels.add(ver)

        tag_shas = {}
        fetched_tags = False
        for tag in tag_labels:
            resolved = None
            for ref in (f"refs/tags/{tag}", f"refs/tags/test-{tag}"):
                resolved = self.repo.resolve(ref)
                if resolved:
                    break
            if not resolved and not fetched_tags:
                try:
                    self.repo.fetch_tags()
                except Exception:
                    pass
                fetched_tags = True
                for ref in (f"refs/tags/{tag}", f"refs/tags/test-{tag}"):
                    resolved = self.repo.resolve(ref)
                    if resolved:
                        break
            if resolved:
                tag_shas[tag] = resolved
                shas.add(resolved)

        commits = {}
        for short in filter(None, shas):
            try:
                full = self.repo.resolve(short)
                if full:
                    commits[full] = self.repo.commit(full)
            except Exception:  # a commit from before the move is not in the repository
                pass

        authors = {sha: c["author"] for sha, c in commits.items() if c.get("author")}
        for sha in self.board.wanted(self.prs, self.names, self.authors, repo_name(cfg.repo))["commits"]:
            try:
                if self.repo.has(sha):
                    authors[sha] = self.repo.commit(sha)["author"]
            except Exception:  # an author is a nicety; the run shows without one
                pass
        # Replaced whole, never changed in place: the board and lookup threads read it.
        self.authors = {**self.authors, **authors}

        def full_of(env):
            ver = servers[env]["version"]
            short = sha_from_label(ver) or tag_shas.get(ver)
            return next((s for s in commits if short and s.startswith(short)), None)

        test_sha, prod_sha = full_of("test"), full_of("production")
        counts = {}
        if test_sha and self.head:
            counts["test_behind_main"] = self.repo.count(test_sha, self.head)
        if test_sha and prod_sha:
            counts["production_behind_test"] = self.repo.count(prod_sha, test_sha)

        audit = {}
        for name in ("test", "production"):
            try:
                names = self.who(name)
                if names is not None:
                    audit[name] = names
            except Exception as e:
                errors.append(f"audit log: {e}")

        trigger = (f"ngit ci trigger --workflow {cfg.workflow} --ref refs/heads/main {cfg.coordinator} "
                   f"{self.head[:8]}") if self.head else None
        snap = Snapshot(
            now=now, main_sha=self.head, commits=commits, ci=ci, runs=self.runs, manual_runs=self.manual_runs,
            servers=servers,
            history=self.history, counts=counts, audit=audit, shutdown_at=cfg.shutdown_at, tz=cfg.tz,
            repo_web=cfg.repo_web, ci_trigger=trigger, names=dict(self.names), tag_shas=tag_shas,
            releases=self.releases.state,
            meta={"errors": errors, "audit_log": self.audit is not None, "poll_secs": cfg.poll_secs,
                  "shutdown_at": cfg.shutdown_at.strftime("%H:%M") if cfg.shutdown_at else None},
        )
        self.state = build_state(snap, Estimator(self.runs, self.history.ci_durations()))
        self.history.save()
        self.dirty.set()

    def loop(self):
        while True:
            started = clock.monotonic()
            try:
                self.poll()
            except Exception:  # the page keeps the last good state
                log.exception("poll failed")
            clock.sleep(max(self.cfg.poll_secs - (clock.monotonic() - started), 1))


class ActionWorld:
    """What the buttons' checks ask of the monitor (see actions.Actions)."""

    def __init__(self, monitor):
        self.m = monitor

    def maintainers(self, repo):
        owner = self.m.repo_owners.get(repo)
        if owner is None:
            return frozenset()
        return self.m.maintainers.get((owner, repo))

    def by_label(self, labels):
        """For the page's sign-in chip: None while a repository's announcement is unread."""
        return {label: None if (found := self.maintainers(repo)) is None else sorted(found) for repo, label in labels.items()}

    def run(self, run_id):
        return self.m.board.find(run_id, datetime.now().timestamp())

    def retry_template(self, run_id):
        return self.m.board.retry_template(run_id)

    def running_runs(self):
        return self.m.board.running()

    def has_commit(self, sha):
        return self.m.repo.has(sha)

    def name(self, pubkey):
        return self.m.names.get(pubkey)


def handler_for(monitor):
    class Handler(BaseHTTPRequestHandler):
        def send(self, code, body, ctype, cache="no-store"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", cache)
            self.end_headers()
            self.wfile.write(body)

        def asset(self, name):
            # Vite writes flat, content-hashed names, so anything with a slash or a leading
            # dot is not ours and could climb out of the folder.
            f = STATIC / "assets" / name
            if not ASSET_NAME.fullmatch(name) or not f.is_file():
                self.send(404, b"not found\n", "text/plain")
                return
            self.send(200, f.read_bytes(), ASSET_TYPES.get(f.suffix, "application/octet-stream"),
                      "public, max-age=31536000, immutable")

        def do_GET(self):
            path = self.path.split("?")[0]
            if path in ("/", "/index.html"):
                self.send(200, (STATIC / "index.html").read_bytes(), "text/html; charset=utf-8")
            elif path.startswith("/assets/"):
                self.asset(path.removeprefix("/assets/"))
            elif path == "/api/state":
                self.send(200, monitor.hub.body, "application/json")
            elif path == "/api/stream":
                self.stream()
            elif path == "/api/job-log":
                q = parse_qs(self.path.partition("?")[2])
                steps = monitor.job_steps((q.get("run") or [None])[0], (q.get("job") or [None])[0])
                self.send(200, json.dumps({"steps": steps}).encode(), "application/json")
            elif path == "/api/connection/live":
                self.send(200, json.dumps(monitor.connection_live()).encode(), "application/json")
            elif path == "/api/actions/retry-template":
                q = parse_qs(self.path.partition("?")[2])
                try:
                    self.send(200, json.dumps(monitor.actions.retry_template((q.get("run") or [None])[0])).encode(),
                              "application/json")
                except Refused as e:
                    self.send(e.status, json.dumps(e.body()).encode(), "application/json")
            elif path == "/healthz":
                self.send(200, b"ok\n", "text/plain")
            else:
                self.send(404, b"not found\n", "text/plain")

        def do_POST(self):
            path = self.path.split("?")[0]
            if path.startswith("/api/connection/recheck/"):
                return self.recheck(path.removeprefix("/api/connection/recheck/"))
            try:
                if not path.startswith("/api/actions/"):
                    raise Refused(404, "not_found", "Not found.")
                length = int(self.headers.get("Content-Length") or 0)
                if length > MAX_BODY:
                    raise Refused(413, "too_large", "The request is too large.")
                body = self.rfile.read(length) if length else b""
                # The browser signs the URL it sees, so it is rebuilt from the Host it used,
                # and from the scheme nginx terminated TLS for (https://192.168.1.90 on dev-1).
                scheme = self.headers.get("X-Forwarded-Proto", "http")
                url = f"{scheme}://{self.headers.get('Host', '')}{path}"
                if path == "/api/actions/retry":
                    result = monitor.actions.retry(body)
                else:
                    result = monitor.actions.handle(path.removeprefix("/api/actions/"),
                                                    self.headers.get("Authorization"), url, body)
                self.send(202, json.dumps(result).encode(), "application/json")
            except Refused as e:
                if e.status == 413:
                    self.close_connection = True
                self.send(e.status, json.dumps(e.body()).encode(), "application/json")
            except Exception:  # a handler error answers 500; the monitor keeps running
                log.exception("action %s failed", path)
                self.send(500, json.dumps({"error": "The monitor could not take the request.",
                                           "code": "internal", "details": None}).encode(), "application/json")

        def recheck(self, what):
            # Unsigned, like the live GET it forces; the gaps in Connection are what keep it cheap.
            status = {"too_soon": 429, "busy": 409, "running": 409}
            try:
                body, code = monitor.connection_recheck(what), 200
            except KeyError:
                body, code = {"error": "Not found.", "code": "not_found", "details": None}, 404
            except RecheckRefused as e:
                body, code = {"error": e.message, "code": e.code,
                              "details": {"retry_in": e.retry_in} if e.retry_in is not None else None}, status[e.code]
            except Exception:  # a failed check answers 500; the monitor keeps running
                log.exception("connection recheck %s failed", what)
                body, code = {"error": "The monitor could not run the check.", "code": "internal", "details": None}, 500
            self.send(code, json.dumps(body).encode(), "application/json")

        def stream(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            seen = None
            try:
                while True:
                    # The keepalive lets a dead connection surface as an error
                    # here, freeing its thread, instead of lingering.
                    seen, body = monitor.hub.wait(seen, timeout=15)
                    self.wfile.write(b"data: " + body + b"\n\n" if body else b": keepalive\n\n")
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                return

        def log_message(self, *args):
            pass

    return Handler


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    cfg = Config()
    monitor = Monitor(cfg)
    monitor.ci.start()
    monitor.releases.start()
    monitor.stream.start()
    monitor.hub.publish(monitor.current())
    for target in (monitor.loop, monitor.board_loop, monitor.lookup_loop, monitor.workflow_loop, monitor.act_loop,
                   monitor.connection_loop, monitor.system_loop):
        threading.Thread(target=target, daemon=True).start()
    log.info("listening on :%d", cfg.port)
    httpd = ThreadingHTTPServer(("0.0.0.0", cfg.port), handler_for(monitor))
    httpd.daemon_threads = True
    httpd.serve_forever()


if __name__ == "__main__":
    main()
