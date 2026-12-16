#!/usr/bin/env python3
# The setup page: lets a firm install MoreInLaw from a browser instead of answering questions in a
# terminal. install.sh --web starts it after its own server checks. It serves one page over HTTPS
# with a throwaway certificate, answers the page's port tests, then runs install.sh --answers and
# shows its progress; before the app starts it frees ports 80 and 443 and steps aside. Python's
# standard library only, so there is nothing to install on the server.
#
# --mode update is the same page for update.sh --web: HTTPS on this server's loopback only (the
# Host reaches it through an SSH tunnel, so nothing new is exposed and no firewall changes), no
# port tests, and it runs update.sh instead of install.sh. It never stops a running update.

import argparse
import hmac
import http.cookies
import http.server
import json
import os
import pwd
import re
import secrets
import shutil
import signal
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
# Crockford's base32, as for the admin claim code: survives being read aloud or retyped.
ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
FIELDS = ("DOMAIN", "ENDPOINT", "REGION", "KEY_ID", "KEY_SECRET", "NPUB", "FIRM", "PUBLIC_IP")
UDP_LABELS = ("3478", "49152", "50175")
MAX_WRONG_CODES = 5
MAX_BODY = 64 * 1024
MAGIC = 0x2112A442
COOKIE = "mil_setup"
IPV4 = re.compile(r"^\d{1,3}(\.\d{1,3}){3}$")
HOSTNAME = re.compile(r"^[A-Za-z0-9.-]+$")
PAGE = os.path.join(HERE, "index.html")
CSP = ("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: https:; "
       "connect-src 'self' https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


def new_code():
    raw = "".join(secrets.choice(ALPHABET) for _ in range(16))
    return "-".join(raw[i:i + 4] for i in range(0, 16, 4))


def norm_code(code):
    return re.sub(r"[\s-]", "", str(code)).upper()


def stun_reply(data, addr):
    """The Binding success response (RFC 5389) to a Binding request, or None for anything else."""
    if len(data) < 20:
        return None
    mtype, _, cookie = struct.unpack("!HHI", data[:8])
    if mtype != 0x0001 or cookie != MAGIC:
        return None
    ip = struct.unpack("!I", socket.inet_aton(addr[0]))[0] ^ MAGIC
    attr = struct.pack("!HHBBHI", 0x0020, 8, 0, 1, addr[1] ^ (MAGIC >> 16), ip)
    return struct.pack("!HHI", 0x0101, len(attr), MAGIC) + data[8:20] + attr


def answers_problem(answers):
    """Why these answers cannot go into the answers file, or None. install.sh judges the values."""
    if not isinstance(answers, dict) or set(answers) - set(FIELDS):
        return "The answers are not in the expected form."
    for key, value in answers.items():
        if not isinstance(value, str) or len(value.encode()) > 4096 or any(ord(c) < 32 or ord(c) == 127 for c in value):
            return f"{key} must be one line of text."
    return None


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, handler, mil):
        self.mil = mil
        super().__init__(address, handler)

    # A browser that first refuses the self-signed certificate drops the connection mid-handshake;
    # a traceback in the Host's terminal for that would only alarm them.
    def handle_error(self, request, client_address):
        pass


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "MoreInLaw-setup"
    sys_version = ""

    def log_message(self, format, *args):
        pass

    # Not "setup": BaseRequestHandler calls self.setup() for every connection.
    @property
    def mil(self):
        return self.server.mil

    def send(self, status, body: "bytes | dict | list" = b"", content_type="application/json", headers=()):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def error(self, status, message):
        self.send(status, {"error": message})

    def host(self):
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        return host if HOSTNAME.match(host) else (self.mil.ip or "localhost")


class RedirectHandler(Handler):
    # Reaching this proves TCP 80 is open. The one-time code travels in the link's #fragment,
    # which browsers keep across this redirect but never send, so it never crosses plain HTTP.
    def do_GET(self):
        self.mil.seen_80.add(self.client_address[0])
        port = "" if self.mil.https_port == 443 else f":{self.mil.https_port}"
        self.send(301, content_type="text/plain", headers=[("Location", f"https://{self.host()}{port}/")])

    do_HEAD = do_GET


class PageHandler(Handler):
    def signed_in(self):
        token = self.mil.token
        jar = http.cookies.SimpleCookie()
        try:
            jar.load(self.headers.get("Cookie") or "")
        except http.cookies.CookieError:
            return False
        got = jar[COOKIE].value if COOKIE in jar else ""
        return bool(token) and hmac.compare_digest(got.encode(), token.encode())

    def guard(self):
        if self.signed_in():
            self.mil.touch()
            return True
        self.error(401, "This setup page is open in another browser, or its link has expired.")
        return False

    def body(self):
        # JSON only: a form on another site cannot send it, so the cookie alone is not enough.
        if (self.headers.get("Content-Type") or "").split(";")[0].strip() != "application/json":
            self.error(415, "Send JSON.")
            return None
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            self.error(413, "Too large.")
            return None
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            data = None
        if not isinstance(data, dict):
            self.error(400, "Send a JSON object.")
            return None
        return data

    def do_GET(self):
        path, _, query = self.path.partition("?")
        if path in ("/", "/index.html"):
            with open(PAGE, "rb") as f:
                page = f.read()
            return self.send(200, page, "text/html; charset=utf-8", [("Content-Security-Policy", CSP)])
        if not path.startswith("/api/"):
            return self.error(404, "Not found.")
        if not self.guard():
            return
        s = self.mil
        if path == "/api/info":
            host, on_server = self.host(), self.client_address[0] in s.own_ips
            return self.send(200, {
                "summary": s.summary, "version": s.version,
                "publicIp": host if IPV4.match(host) and not on_server else s.ip,
                "udp": s.udp_ports, "httpPort": s.http_port, "onServer": on_server,
                **({"mode": "update", "current": s.current, "target": s.target} if s.mode == "update" else {})})
        if path == "/api/ports":
            return self.send(200, {"udp": dict(s.hits), "tcp80": self.client_address[0] in s.seen_80})
        if path == "/api/events":
            match = re.search(r"since=(\d+)", query)
            return self.send(200, s.events_since(int(match.group(1)) if match else 0))
        if path == "/api/settings":
            settings = s.event("settings")
            if not settings:
                return self.error(404, "The settings file is not written yet.")
            with open(settings[1], "rb") as f:
                data = f.read()
            return self.send(200, data, "application/octet-stream",
                             [("Content-Disposition", 'attachment; filename="moreinlaw-settings.env"')])
        self.error(404, "Not found.")

    def do_POST(self):
        data = self.body()
        if data is None:
            return
        s = self.mil
        if self.path == "/api/session":
            return self.session(data)
        if not self.guard():
            return
        if self.path == "/api/ports/test":
            s.hits = {label: False for label in s.udp_ports}
            return self.send(200, {})
        if self.path == "/api/run" and s.mode == "update":
            return self.send(200, {}) if s.run(None) else self.error(409, "The update is already running.")
        if self.path == "/api/run":
            problem = answers_problem(data.get("answers"))
            if problem:
                return self.error(400, problem)
            # A browser on this machine reaches it without passing the firewall, so its tests would
            # pass with every port closed; there the person ticks each port instead.
            if self.client_address[0] in s.own_ips:
                ticks = data.get("ticks") or {}
                ports_ok = all(ticks.get(k) is True for k in ("tcp80", "udp3478", "udprange", "tcp3478"))
            else:
                ports_ok = all(s.hits.values()) and data.get("tcp3478") is True and self.client_address[0] in s.seen_80
            if not ports_ok:
                return self.error(400, "Every port must be open first.")
            if not s.run(data["answers"]):
                return self.error(409, "The checks are already running.")
            return self.send(200, {})
        if self.path == "/api/buckets-ready":
            return self.send(200, {}) if s.tell("ready") else self.error(409, "Nothing is waiting for the buckets.")
        if self.path == "/api/start":
            if not s.event("handover") or s.handing_over:
                return self.error(409, "Not ready to start.")
            s.handing_over = True
            self.send(200, {})
            threading.Thread(target=s.hand_over, daemon=True).start()
            return
        self.error(404, "Not found.")

    def session(self, data):
        s = self.mil
        with s.lock:
            if self.signed_in():
                return self.send(200, {})
            if s.wrong >= MAX_WRONG_CODES:
                return self.error(403, "Too many wrong codes.")
            if not hmac.compare_digest(norm_code(data.get("code", "")).encode(), norm_code(s.code).encode()):
                s.wrong += 1
                if s.wrong >= MAX_WRONG_CODES:
                    threading.Thread(target=s.stop, daemon=True,
                                     args=("The setup page closed after too many wrong codes. Start it again with --web.",)).start()
                return self.error(403, "That code is not right. Copy the whole link from your server's terminal.")
            if s.token:
                return self.error(409, "Setup is already open in another browser. Carry on there, or press Ctrl+C in "
                                       "the server's terminal and start the setup page again.")
            s.token = secrets.token_urlsafe(32)
            s.touch()
        self.send(200, {}, headers=[("Set-Cookie", f"{COOKIE}={s.token}; HttpOnly; Secure; SameSite=Strict; Path=/")])


class Setup:
    def __init__(self, install, workdir, summary="", version="", ip="", code=None, http_port=80,
                 https_port=443, udp_ports=None, bind="", idle=3600, own_ips=None, mode="install",
                 script=None, current="", target="latest", linger=30):
        self.install, self.workdir = install, workdir
        self.mode, self.script, self.current, self.target, self.linger = mode, script, current, target, linger
        self.exit_read = None
        self.own_ips = set(own_ips or ())
        self.summary, self.version, self.ip = summary, version, ip
        self.code = code or new_code()
        self.http_port, self.https_port, self.idle = http_port, https_port, idle
        # Not configurable in update mode: a loopback-only page is what makes it safe to leave the firewall alone.
        self.bind = "127.0.0.1" if mode == "update" else bind
        if mode == "update":
            udp_ports = {}
        self.udp_ports = dict(udp_ports) if udp_ports is not None else {label: int(label) for label in UDP_LABELS}
        self.lock = threading.Lock()
        self.token = None
        self.wrong = 0
        self.seen_80 = set()
        self.hits = {label: False for label in self.udp_ports}
        self.events = []
        self.run_id = 0
        self.proc = None
        self.exit = None
        self.handing_over = False
        self.handed_over = False
        self.serving = False
        self.last = time.monotonic()
        self.done = threading.Event()
        self.servers, self.udp_socks, self.threads = [], [], []

    def touch(self):
        self.last = time.monotonic()

    def start(self):
        cert, key = os.path.join(self.workdir, "cert.pem"), os.path.join(self.workdir, "key.pem")
        names = sorted({a for a in (self.ip, "127.0.0.1") if a and IPV4.match(a)})
        alt = [f"IP:{a}" for a in names] + (["DNS:localhost"] if self.mode == "update" else [])
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
                        "-subj", "/CN=MoreInLaw setup", "-addext", "subjectAltName=" + ",".join(alt),
                        "-keyout", key, "-out", cert], check=True, capture_output=True)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        os.remove(key)
        https_server = Server((self.bind, self.https_port), PageHandler, self)
        # The handshake then happens in the request's own thread, so one stalled browser cannot
        # hold up the rest.
        https_server.socket = context.wrap_socket(https_server.socket, server_side=True, do_handshake_on_connect=False)
        self.servers = [https_server]
        self.https_port = https_server.server_address[1]
        if self.mode != "update":
            http_server = Server((self.bind, self.http_port), RedirectHandler, self)
            self.servers.insert(0, http_server)
            self.http_port = http_server.server_address[1]
        for label, port in self.udp_ports.items():
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.bind((self.bind, port))
            sock.settimeout(0.3)
            self.udp_socks.append((label, sock))
            self.udp_ports[label] = sock.getsockname()[1]
        self.serving = True
        for server in self.servers:
            self.spawn(server.serve_forever)
        for label, sock in self.udp_socks:
            self.spawn(self.answer_stun, label, sock)
        threading.Thread(target=self.watch_idle, daemon=True).start()

    def spawn(self, target, *args):
        thread = threading.Thread(target=target, args=args, daemon=True)
        thread.start()
        self.threads.append(thread)

    def answer_stun(self, label, sock):
        while self.serving:
            try:
                data, addr = sock.recvfrom(2048)
            except socket.timeout:
                continue
            except OSError:
                return
            reply = stun_reply(data, addr)
            if reply:
                self.hits[label] = True
                sock.sendto(reply, addr)

    def close_listeners(self):
        if not self.serving:
            return
        self.serving = False
        for server in self.servers:
            server.shutdown()
            server.server_close()
        for thread in self.threads:
            thread.join(2)
        for _, sock in self.udp_socks:
            sock.close()

    def watch_idle(self):
        while not self.done.wait(min(1.0, self.idle / 4)):
            if self.exit_read is not None and time.monotonic() - self.exit_read > self.linger:
                self.stop("The update page closed. You can close the browser tab.")
            elif not self.handing_over and time.monotonic() - self.last > self.idle:
                self.stop("The setup page closed after an hour without the browser. Start it again with --web; "
                          "saved settings are kept.")

    def run(self, answers):
        with self.lock:
            if self.proc and self.proc.poll() is None:
                return False
            path = None
            if self.mode == "update":
                command = ["bash", self.script] + ([] if self.target == "latest" else [self.target])
                # Its own session: Ctrl+C in the terminal closes the page but must not interrupt a roll
                # half way through the containers.
                popen = dict(stdin=subprocess.DEVNULL, start_new_session=True)
            else:
                path = os.path.join(self.workdir, "answers.env")
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w") as f:
                    for key in FIELDS:
                        f.write(f"{key}={answers.get(key, '')}\n")
                    f.write("PORTS_CONFIRMED=yes\n")
                command = ["bash", self.install, "--answers", path]
                popen = dict(stdin=subprocess.PIPE)
            read_end, write_end = os.pipe()
            self.events, self.exit, self.exit_read = [], None, None
            self.run_id += 1
            env = dict(os.environ, MIL_WEB="1", MIL_EVENT_FD=str(write_end))
            self.proc = subprocess.Popen(command, pass_fds=(write_end,), env=env, **popen)
            os.close(write_end)
            reader = threading.Thread(target=self.read_events, args=(read_end,), daemon=True)
            reader.start()
            threading.Thread(target=self.wait_run, args=(self.proc, reader, path), daemon=True).start()
            return True

    def read_events(self, read_end):
        with os.fdopen(read_end, encoding="utf-8", errors="replace") as feed:
            for line in feed:
                with self.lock:
                    self.events.append(line.rstrip("\n").split("\t"))

    def wait_run(self, proc, reader, path):
        code = proc.wait()
        # Anything install.sh starts inherits the feed, so its end is not the run's end; the last
        # lines are read before the page hears the exit.
        reader.join(2)
        try:
            os.remove(path)
        except (OSError, TypeError):
            pass
        with self.lock:
            self.exit = code
        if self.handed_over:
            self.done.set()

    def events_since(self, since):
        with self.lock:
            # A failed update stays open: the Host may press Try again.
            if self.mode == "update" and self.exit == 0 and self.exit_read is None:
                self.exit_read = time.monotonic()
            return {"run": self.run_id, "events": self.events[since:], "next": len(self.events),
                    "running": self.proc is not None and self.exit is None, "exit": self.exit}

    def event(self, kind):
        with self.lock:
            return next((e for e in self.events if e[0] == kind), None)

    def tell(self, line):
        proc = self.proc
        if not proc or proc.poll() is not None:
            return False
        try:
            proc.stdin.write(line.encode() + b"\n")
            proc.stdin.flush()
        except OSError:
            return False
        return True

    def hand_over(self):
        self.close_listeners()
        print("\n  The setup page has closed and MoreInLaw is starting. Progress continues below.\n", flush=True)
        self.handed_over = True
        if self.tell("go"):
            self.proc.stdin.close()
        if self.exit is not None:
            self.done.set()

    def stop(self, reason):
        if self.done.is_set():
            return
        print(f"\n  {reason}", flush=True)
        self.close_listeners()
        proc = self.proc
        if proc and proc.poll() is None and not self.handed_over and self.mode != "update":
            proc.terminate()
        self.done.set()

    def wait(self):
        while not self.done.wait(0.5):
            pass
        if (self.handed_over or self.mode == "update") and self.proc:
            return self.proc.wait()
        return 1


def terminal_link(url, on):
    """url as a hyperlink most terminals open with a click (OSC 8), or plain where that would show as junk."""
    return f"\x1b]8;;{url}\x1b\\{url}\x1b]8;;\x1b\\" if on else url


def loginctl(kind, name, prop):
    r = subprocess.run(["loginctl", "show-" + kind, name, "--property", prop, "--value"],
                       capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else ""


def open_on_desktop(url):
    """Opens url in the browser of the person who ran sudo, when they are logged in at this machine's
    own screen. Over SSH there is no browser here to open, so it returns False and the link is all."""
    user = os.environ.get("SUDO_USER")
    if not user or not shutil.which("loginctl"):
        return False
    session = loginctl("user", user, "Display")
    if not session or loginctl("session", session, "Remote") != "no":
        return False
    kind = loginctl("session", session, "Type")
    if kind not in ("x11", "wayland"):
        return False
    try:
        runtime = f"/run/user/{pwd.getpwnam(user).pw_uid}"
        env = [f"XDG_RUNTIME_DIR={runtime}", f"DBUS_SESSION_BUS_ADDRESS=unix:path={runtime}/bus",
               f"DISPLAY={loginctl('session', session, 'Display') or ':0'}"]
        # shortcut: assumes the first Wayland socket; a second Wayland login on one machine would miss it.
        if kind == "wayland":
            env.append("WAYLAND_DISPLAY=wayland-0")
        # Never as root: a browser running as root could change anything on the server.
        subprocess.Popen(["runuser", "-u", user, "--", "env", *env, "xdg-open", url],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except (KeyError, OSError):
        return False
    return True


def print_update_link(setup):
    port = setup.https_port
    print(f"""
  On your own computer, open a terminal and run (the part before @ is the login you use for this
  server, the part after it is its address):

    ssh -L {port}:localhost:{port} <you>@<server>

  Leave that window open, then open this link in your own computer's browser:

    {terminal_link(f"https://localhost:{port}/#code={setup.code}", sys.stdout.isatty() and not os.environ.get("NO_COLOR"))}

  Your browser will warn that the connection is not private. That is expected for this one-time
  page: choose Advanced, then Proceed (in Safari: Show Details, then visit this website).

  Keep this window open. Ctrl+C closes the page; an update that has started keeps running.
""", flush=True)


def print_link(setup, internal_ip):
    host = setup.ip or "<your server's public IP>"
    port = "" if setup.http_port == 80 else f":{setup.http_port}"
    url = f"http://{host}{port}/#code={setup.code}"
    if open_on_desktop(f"http://127.0.0.1{port}/#code={setup.code}"):
        print("\n  Opening the setup page in this computer's browser. To use another computer, open:")
    else:
        print("\n  Open this link in a browser on your own computer (click it, or Ctrl+click):")
    print(f"""
    {terminal_link(url, sys.stdout.isatty() and not os.environ.get("NO_COLOR"))}
""")
    if not setup.ip:
        print(f"  The public IP could not be detected: it is in your server provider's console (this server's own\n"
              f"  network address is {internal_ip or 'unknown'}, which works only inside its network).\n")
    print("""  Your browser will warn that the connection is not private. That is expected for this one-time
  setup page: choose Advanced, then Proceed (in Safari: Show Details, then visit this website).
  If the page does not open within 2 minutes, TCP 80 and 443 are closed in your provider's
  firewall. Open them; the same link works then, without starting again.

  Keep this window open. Ctrl+C closes the setup page.
""", flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description="The MoreInLaw setup page; started by install.sh --web.")
    parser.add_argument("--summary", default="")
    parser.add_argument("--version", default="")
    parser.add_argument("--ip", default="")
    parser.add_argument("--internal-ip", default="")
    parser.add_argument("--mode", choices=("install", "update"), default="install")
    parser.add_argument("--script", default="")
    parser.add_argument("--current", default="")
    parser.add_argument("--target", default="latest")
    args = parser.parse_args(argv)
    env = os.environ
    udp = env.get("MIL_WEB_UDP_PORTS")
    workdir = tempfile.mkdtemp(prefix="moreinlaw-setup-")
    update = args.mode == "update"
    setup = Setup(install=None if update else os.path.join(HERE, "..", "install.sh"), workdir=workdir,
                  summary=args.summary, version=args.version or args.current, ip=args.ip,
                  http_port=int(env.get("MIL_WEB_HTTP_PORT", 80)),
                  https_port=int(env.get("MIL_WEB_HTTPS_PORT", 8443 if update else 443)),
                  udp_ports=dict(zip(UDP_LABELS, map(int, udp.split(",")))) if udp else None,
                  bind=env.get("MIL_WEB_BIND", ""), own_ips={"127.0.0.1", "::1", args.ip, args.internal_ip} - {""},
                  mode=args.mode, script=args.script, current=args.current, target=args.target)
    try:
        setup.start()
    except (OSError, subprocess.CalledProcessError) as e:
        setup.close_listeners()
        shutil.rmtree(workdir, ignore_errors=True)
        if update:
            print(f"✖ the update page could not start: {e}\n\n STOPPED  Nothing was changed on this server.\n"
                  f"  Fix:   set MIL_WEB_HTTPS_PORT to a free port (8443 is the default), or run update.sh without --web\n"
                  f"  Then:  sudo {env.get('MIL_ROOT', '/opt/moreinlaw')}/scripts/standard-setup/update.sh --web", flush=True)
            return 1
        print(f"✖ the setup page could not start: {e}\n\n STOPPED  Nothing was changed on this server.\n"
              f"  Fix:   stop whatever holds ports 80, 443, 3478, 49152 or 50175, or run the installer without --web\n"
              f"  Then:  sudo {os.path.realpath(setup.install)} --web", flush=True)
        return 1
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: threading.Thread(target=setup.stop, daemon=True,
                                                       args=("The setup page was closed. Nothing more was changed.",)).start())
    if update:
        print_update_link(setup)
    else:
        print_link(setup, args.internal_ip)
    try:
        return setup.wait()
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
