#!/usr/bin/env python3
# Tests for web/setup_web.py, the setup page's server: who may use it, the port tests, and how it
# runs install.sh. A stub install.sh stands in for the real one; everything listens on 127.0.0.1
# at ports the system picks.
#
#   python3 webrtc/scripts/standard-setup/tests/web.test.py

import getpass
import http.client
import importlib.util
import json
import os
import socket
import ssl
import struct
import tempfile
import textwrap
import time
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
# The setup image packs web/ as it is, so importing it here must not leave a __pycache__ there.
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("setup_web", os.path.join(HERE, "..", "web", "setup_web.py"))
setup_web = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup_web)  # type: ignore[union-attr]

ANSWERS = {
    "DOMAIN": "moreinlaw.firmb.example", "ENDPOINT": "https://s3.example.invalid", "REGION": "auto",
    "KEY_ID": "KEYID", "KEY_SECRET": "SECRET KEY=with spaces", "NPUB": "", "FIRM": "Firm B Law",
    "PUBLIC_IP": "203.0.113.10",
}


def stub(body):
    return "#!/usr/bin/env bash\n" + textwrap.dedent(body)


class SetupWebTest(unittest.TestCase):
    install_body = """
        printf 'step\t1\tServer\n' >&"$MIL_EVENT_FD"
        exit 0
    """

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.install = os.path.join(self.dir, "install.sh")
        with open(self.install, "w") as f:
            f.write(stub(self.install_body))
        os.environ["STUB_DIR"] = self.dir
        self.setup = setup_web.Setup(
            install=self.install, workdir=tempfile.mkdtemp(dir=self.dir), summary="root, x86_64",
            version="v1.2.0", ip="127.0.0.1", code="ABCD-EFGH-JKMN-PQRS", http_port=0, https_port=0,
            udp_ports={"3478": 0, "49152": 0, "50175": 0}, bind="127.0.0.1", idle=self.idle(),
            own_ips=self.own_ips())
        self.setup.start()
        self.cookie = None

    def idle(self):
        return 60

    # The tests' browser is on 127.0.0.1; by default the page treats it as another computer.
    def own_ips(self):
        return set()

    def tearDown(self):
        self.setup.stop("test over")

    def request(self, method, path, body=None, cookie=True, https=True):
        port = self.setup.https_port if https else self.setup.http_port
        if https:
            conn = http.client.HTTPSConnection("127.0.0.1", port, timeout=5, context=ssl._create_unverified_context())
        else:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        headers = {"Host": "127.0.0.1"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        if cookie and self.cookie:
            headers["Cookie"] = self.cookie
        conn.request(method, path, json.dumps(body) if body is not None else None, headers)
        r = conn.getresponse()
        data = r.read()
        conn.close()
        return r, (json.loads(data) if r.getheader("Content-Type") == "application/json" else data)

    def sign_in(self):
        r, _ = self.request("POST", "/api/session", {"code": "abcd efgh jkmn pqrs"})
        self.assertEqual(r.status, 200)
        self.cookie = r.getheader("Set-Cookie").split(";")[0]

    def stun(self, label):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(2)
        tid = os.urandom(12)
        s.sendto(struct.pack("!HHI", 1, 0, setup_web.MAGIC) + tid, ("127.0.0.1", self.setup.udp_ports[label]))
        data, _ = s.recvfrom(2048)
        mine = s.getsockname()
        s.close()
        return data, tid, mine

    def open_every_port(self):
        self.request("GET", "/", https=False)
        for label in self.setup.udp_ports:
            self.stun(label)

    def run_install(self):
        self.open_every_port()
        r, body = self.request("POST", "/api/run", {"answers": ANSWERS, "tcp3478": True})
        self.assertEqual(r.status, 200, body)
        return self.wait_exit()

    def wait_exit(self):
        for _ in range(100):
            _, body = self.request("GET", "/api/events?since=0")
            if not body["running"] and body["exit"] is not None:
                return body
            time.sleep(0.05)
        self.fail("install.sh never finished")


class Session(SetupWebTest):
    def test_the_first_browser_with_the_code_gets_the_session(self):
        self.sign_in()
        r, body = self.request("GET", "/api/info")
        self.assertEqual(r.status, 200)
        self.assertEqual(body["summary"], "root, x86_64")
        r, body = self.request("POST", "/api/session", {"code": "ABCD-EFGH-JKMN-PQRS"}, cookie=False)
        self.assertEqual(r.status, 409)
        self.assertIn("another browser", body["error"])

    def test_the_api_needs_the_session_cookie(self):
        r, _ = self.request("GET", "/api/info", cookie=False)
        self.assertEqual(r.status, 401)
        r, _ = self.request("POST", "/api/run", {"answers": ANSWERS}, cookie=False)
        self.assertEqual(r.status, 401)

    def test_wrong_codes_are_refused_and_five_close_the_page(self):
        for _ in range(setup_web.MAX_WRONG_CODES):
            r, _ = self.request("POST", "/api/session", {"code": "WRONG"})
            self.assertEqual(r.status, 403)
        self.assertTrue(self.setup.done.wait(3), "still open after too many wrong codes")

    def test_a_post_without_json_is_refused(self):
        self.sign_in()
        conn = http.client.HTTPSConnection("127.0.0.1", self.setup.https_port, timeout=5, context=ssl._create_unverified_context())
        conn.request("POST", "/api/start", "{}", {"Cookie": self.cookie, "Content-Type": "text/plain"})
        self.assertEqual(conn.getresponse().status, 415)
        conn.close()

    def test_the_page_is_served_with_a_strict_policy(self):
        r, body = self.request("GET", "/", cookie=False)
        self.assertEqual(r.status, 200)
        self.assertIn(b"MoreInLaw", body)
        self.assertIn("frame-ancestors 'none'", r.getheader("Content-Security-Policy"))


class Ports(SetupWebTest):
    def test_port_80_sends_to_https_without_the_code_and_counts_as_open(self):
        r, _ = self.request("GET", "/?code=ABCD", https=False)
        self.assertEqual(r.status, 301)
        self.assertEqual(r.getheader("Location"), f"https://127.0.0.1:{self.setup.https_port}/")
        self.sign_in()
        _, body = self.request("GET", "/api/ports")
        self.assertTrue(body["tcp80"])

    def test_a_stun_request_gets_its_own_address_back_and_is_recorded(self):
        self.sign_in()
        data, tid, mine = self.stun("49152")
        mtype, length, magic = struct.unpack("!HHI", data[:8])
        self.assertEqual((mtype, magic, data[8:20]), (0x0101, setup_web.MAGIC, tid))
        atype, alen, _, family, xport, xip = struct.unpack("!HHBBHI", data[20:20 + length])
        self.assertEqual((atype, family), (0x0020, 1))
        self.assertEqual(xport ^ (setup_web.MAGIC >> 16), mine[1])
        self.assertEqual(socket.inet_ntoa(struct.pack("!I", xip ^ setup_web.MAGIC)), "127.0.0.1")
        _, body = self.request("GET", "/api/ports")
        self.assertEqual(body["udp"], {"3478": False, "49152": True, "50175": False})

    def test_a_new_test_forgets_the_old_results(self):
        self.sign_in()
        self.stun("3478")
        self.request("POST", "/api/ports/test", {})
        _, body = self.request("GET", "/api/ports")
        self.assertFalse(body["udp"]["3478"])

    def test_the_install_waits_until_every_port_is_open(self):
        self.sign_in()
        self.request("GET", "/", https=False)
        self.stun("3478")
        self.stun("49152")
        r, body = self.request("POST", "/api/run", {"answers": ANSWERS, "tcp3478": True})
        self.assertEqual(r.status, 400)
        self.assertIn("port", body["error"])
        self.stun("50175")
        r, _ = self.request("POST", "/api/run", {"answers": ANSWERS, "tcp3478": False})
        self.assertEqual(r.status, 400)


class Answers(SetupWebTest):
    install_body = """
        stat -c %a "$2" >"$STUB_DIR/mode"
        cp "$2" "$STUB_DIR/answers"
        exit 0
    """

    def test_answers_reach_install_sh_in_a_private_file_that_is_then_deleted(self):
        self.sign_in()
        self.run_install()
        with open(os.path.join(self.dir, "mode")) as f:
            self.assertEqual(f.read().strip(), "600")
        with open(os.path.join(self.dir, "answers")) as f:
            got = f.read().splitlines()
        self.assertIn("KEY_SECRET=SECRET KEY=with spaces", got)
        self.assertIn("PORTS_CONFIRMED=yes", got)
        self.assertFalse(os.path.exists(os.path.join(self.setup.workdir, "answers.env")))

    def test_answers_with_control_characters_or_too_long_are_refused(self):
        self.sign_in()
        self.open_every_port()
        for bad in ({**ANSWERS, "FIRM": "Firm\nB"}, {**ANSWERS, "FIRM": "x" * 5000}, {**ANSWERS, "EXTRA": "x"}, ["x"]):
            r, _ = self.request("POST", "/api/run", {"answers": bad, "tcp3478": True})
            self.assertEqual(r.status, 400, bad)


class Events(SetupWebTest):
    install_body = """
        printf 'step\t4\tDNS\n' >&"$MIL_EVENT_FD"
        printf 'stop\tit points elsewhere\tchange it\t\tTry again on this page\tNothing was changed on this server.\n' >&"$MIL_EVENT_FD"
        exit 1
    """

    def test_install_sh_events_reach_the_page_with_empty_fields_kept(self):
        self.sign_in()
        body = self.run_install()
        self.assertEqual(body["exit"], 1)
        self.assertEqual(body["events"], [
            ["step", "4", "DNS"],
            ["stop", "it points elsewhere", "change it", "", "Try again on this page", "Nothing was changed on this server."],
        ])
        r, _ = self.request("GET", "/api/settings")
        self.assertEqual(r.status, 404)


class Handover(SetupWebTest):
    install_body = """
        printf 'settings\t%s/env\n' "$STUB_DIR" >&"$MIL_EVENT_FD"
        printf 'handover\thttps://moreinlaw.firmb.example\n' >&"$MIL_EVENT_FD"
        echo "KEY=1" >"$STUB_DIR/env"
        IFS= read -r go
        echo "$go" >"$STUB_DIR/go"
        if (exec 3<>"/dev/tcp/127.0.0.1/$HTTPS_PORT") 2>/dev/null; then echo open; else echo closed; fi >"$STUB_DIR/port"
        exit 0
    """

    def test_start_frees_the_ports_before_install_sh_goes_on(self):
        os.environ["HTTPS_PORT"] = str(self.setup.https_port)
        self.sign_in()
        self.open_every_port()
        self.request("POST", "/api/run", {"answers": ANSWERS, "tcp3478": True})
        for _ in range(100):
            _, body = self.request("GET", "/api/events?since=0")
            if ["handover", "https://moreinlaw.firmb.example"] in body["events"]:
                break
            time.sleep(0.05)
        r, data = self.request("GET", "/api/settings")
        self.assertEqual(r.status, 200)
        self.assertEqual(data, b"KEY=1\n")
        self.assertIn("attachment", r.getheader("Content-Disposition"))
        r, _ = self.request("POST", "/api/start", {})
        self.assertEqual(r.status, 200)
        self.assertEqual(self.setup.wait(), 0)
        with open(os.path.join(self.dir, "go")) as f:
            self.assertEqual(f.read().strip(), "go")
        with open(os.path.join(self.dir, "port")) as f:
            self.assertEqual(f.read().strip(), "closed")


class OnTheServer(SetupWebTest):
    TICKS = {"tcp80": True, "udp3478": True, "udprange": True, "tcp3478": True}

    def own_ips(self):
        return {"127.0.0.1"}

    def test_a_browser_on_the_server_itself_confirms_each_port_by_a_tick(self):
        self.sign_in()
        _, body = self.request("GET", "/api/info")
        self.assertTrue(body["onServer"])
        r, _ = self.request("POST", "/api/run", {"answers": ANSWERS, "tcp3478": True, "ticks": {**self.TICKS, "udprange": False}})
        self.assertEqual(r.status, 400)
        r, body = self.request("POST", "/api/run", {"answers": ANSWERS, "ticks": self.TICKS})
        self.assertEqual(r.status, 200, body)


class Ticks(SetupWebTest):
    def test_ticks_count_for_nothing_from_another_computer(self):
        self.sign_in()
        _, body = self.request("GET", "/api/info")
        self.assertFalse(body["onServer"])
        r, _ = self.request("POST", "/api/run", {"answers": ANSWERS, "tcp3478": True, "ticks": OnTheServer.TICKS})
        self.assertEqual(r.status, 400)


class UpdateMode(SetupWebTest):
    script_body = """
        printf 'step\t1\tDownload\n' >&"$MIL_EVENT_FD"
        echo "$MIL_WEB|$#|$*" >"$STUB_DIR/args"
        exit ${STUB_EXIT:-0}
    """

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.script = os.path.join(self.dir, "update.sh")
        with open(self.script, "w") as f:
            f.write(stub(self.script_body))
        os.environ["STUB_DIR"] = self.dir
        os.environ.pop("STUB_EXIT", None)
        self.setup = setup_web.Setup(
            install=None, workdir=tempfile.mkdtemp(dir=self.dir), mode="update", script=self.script,
            current="v1.3.0", target="v1.4.0", code="ABCD-EFGH-JKMN-PQRS", https_port=0, linger=0.3)
        self.setup.start()
        self.cookie = None

    def args(self):
        with open(os.path.join(self.dir, "args")) as f:
            return f.read().strip()

    def test_update_mode_serves_https_on_localhost_only(self):
        self.assertEqual([s.server_address[0] for s in self.setup.servers], ["127.0.0.1"])
        self.assertEqual((self.setup.udp_socks, self.setup.udp_ports), ([], {}))
        r, body = self.request("GET", "/", cookie=False)
        self.assertEqual(r.status, 200)
        self.assertIn(b"MoreInLaw", body)

    def test_update_mode_needs_the_code(self):
        r, _ = self.request("GET", "/api/info", cookie=False)
        self.assertEqual(r.status, 401)
        r, _ = self.request("POST", "/api/run", {}, cookie=False)
        self.assertEqual(r.status, 401)
        r, _ = self.request("POST", "/api/session", {"code": "WRONG"})
        self.assertEqual(r.status, 403)
        self.sign_in()
        r, _ = self.request("GET", "/api/info")
        self.assertEqual(r.status, 200)

    def test_the_page_served_has_the_update_screens(self):
        _, body = self.request("GET", "/", cookie=False)
        for screen in (b'data-screen="confirm"', b'data-screen="checks"', b'data-screen="updated"', b'id="updated-keep"'):
            self.assertIn(screen, body)

    def test_update_info_reports_current_and_target(self):
        self.sign_in()
        _, body = self.request("GET", "/api/info")
        self.assertEqual((body["mode"], body["current"], body["target"]), ("update", "v1.3.0", "v1.4.0"))

    def test_update_run_needs_no_answers_or_ports_and_passes_the_target(self):
        self.sign_in()
        r, body = self.request("POST", "/api/run", {})
        self.assertEqual(r.status, 200, body)
        body = self.wait_exit()
        self.assertEqual((body["exit"], body["events"]), (0, [["step", "1", "Download"]]))
        self.assertEqual(self.args(), "1|1|v1.4.0")
        # Try again after a failure runs it again, and "latest" means no argument at all.
        self.setup.target = "latest"
        r, _ = self.request("POST", "/api/run", {})
        self.assertEqual(r.status, 200)
        self.wait_exit()
        self.assertEqual(self.args(), "1|0|")

    def test_a_finished_update_closes_the_page_after_it_was_read_and_returns_its_exit_code(self):
        os.environ["STUB_EXIT"] = "0"
        self.sign_in()
        self.request("POST", "/api/run", {})
        self.wait_exit()
        self.assertTrue(self.setup.done.wait(5), "the page stayed open after the exit was read")
        self.assertEqual(self.setup.wait(), 0)

    def test_a_failed_update_keeps_the_page_open_for_try_again(self):
        os.environ["STUB_EXIT"] = "1"
        self.sign_in()
        self.request("POST", "/api/run", {})
        self.assertEqual(self.wait_exit()["exit"], 1)
        self.assertFalse(self.setup.done.wait(2), "closed although the Host may press Try again")


class Terminal(unittest.TestCase):
    def test_the_link_is_clickable_only_on_a_terminal(self):
        url = "http://203.0.113.10/#code=ABCD"
        self.assertEqual(setup_web.terminal_link(url, False), url)
        self.assertEqual(setup_web.terminal_link(url, True), "\x1b]8;;" + url + "\x1b\\" + url + "\x1b]8;;\x1b\\")

    def fake(self, name, body):
        path = os.path.join(self.bin, name)
        with open(path, "w") as f:
            f.write(stub(body))
        os.chmod(path, 0o755)

    def setUp(self):
        self.bin = tempfile.mkdtemp()
        self.calls = os.path.join(self.bin, "calls")
        self.env = dict(os.environ)
        os.environ["PATH"] = self.bin + os.pathsep + os.environ["PATH"]
        os.environ["SUDO_USER"] = getpass.getuser()
        os.environ["CALLS"] = self.calls
        self.fake("runuser", 'echo "runuser $*" >>"$CALLS"\n')

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.env)

    def loginctl(self, remote):
        self.fake("loginctl", f"""
            case "$1 $4" in
              "show-user Display") echo 3 ;;
              "show-session Remote") echo {remote} ;;
              "show-session Type") echo x11 ;;
              "show-session Display") echo :0 ;;
            esac
        """)

    def called(self):
        time.sleep(0.3)
        return open(self.calls).read() if os.path.exists(self.calls) else ""

    def test_a_desktop_on_this_machine_opens_the_link_as_the_person_who_ran_sudo(self):
        self.loginctl("no")
        self.assertTrue(setup_web.open_on_desktop("http://127.0.0.1/#code=ABCD"))
        got = self.called()
        self.assertIn("-u " + getpass.getuser() + " -- env", got)
        self.assertIn("DISPLAY=:0", got)
        self.assertIn("xdg-open http://127.0.0.1/#code=ABCD", got)

    def test_a_remote_login_opens_nothing(self):
        self.loginctl("yes")
        self.assertFalse(setup_web.open_on_desktop("http://127.0.0.1/#code=ABCD"))
        self.assertEqual(self.called(), "")


class Idle(SetupWebTest):
    def idle(self):
        return 0.3

    def test_an_unused_page_closes_itself(self):
        self.assertTrue(self.setup.done.wait(3), "the page stayed open")
        with self.assertRaises(OSError):
            socket.create_connection(("127.0.0.1", self.setup.https_port), timeout=1)


if __name__ == "__main__":
    unittest.main()
