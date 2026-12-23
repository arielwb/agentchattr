"""Private fork guarantees: nothing leaves the machine, the UI stays same-origin and
private runtime files cannot be committed."""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

URL = re.compile(r"https?://[^\s'\"`)<>]+")
LOOPBACK = re.compile(r"https?://(127\.0\.0\.1|localhost|\[::1\])([:/]|$)")
# Every remote URL in code that runs, and why it is allowed: none is fetched automatically.
ALLOWED_URLS = {
    "static/index.html": {"https://discord.gg/qzfn5YTT9a", "https://buymeacoffee.com/bcurts"},  # links, on click only
    "static/chat.js": {"http://www.w3.org/2000/svg"},  # XML namespace, never fetched
    "config.toml": {"https://api.minimax.io/v1"},  # opt-in MiniMax agent, only used by start_minimax
    "mcp_proxy.py": {"http://host:port/path...", r"http://127\.0\.0\.1:\d+/"},  # comment and loopback regex
    "run.py": {"http://{host}:{port}", "http://{host}:{http_port}/mcp", "http://{host}:{sse_port}/sse"},  # banner
}

# Logs any connection or name lookup that is not loopback, without blocking it.
GUARD = '''
import os, socket
_log = os.environ["PRIVACY_GUARD_LOG"]
_ok = {"127.0.0.1", "::1", "localhost", "0.0.0.0", None, ""}
def _note(what, host):
    if isinstance(host, bytes):
        host = host.decode()
    if host not in _ok and not str(host).startswith("/"):
        with open(_log, "a") as f:
            f.write(f"{what} {host}\\n")
_connect, _connect_ex, _getaddrinfo = socket.socket.connect, socket.socket.connect_ex, socket.getaddrinfo
def connect(self, address):
    _note("connect", address[0] if isinstance(address, tuple) else address)
    return _connect(self, address)
def connect_ex(self, address):
    _note("connect", address[0] if isinstance(address, tuple) else address)
    return _connect_ex(self, address)
def getaddrinfo(host, *args, **kwargs):
    _note("resolve", host)
    return _getaddrinfo(host, *args, **kwargs)
socket.socket.connect, socket.socket.connect_ex, socket.getaddrinfo = connect, connect_ex, getaddrinfo
open(_log + ".loaded", "w").close()  # written only once interception is installed
'''


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _runtime_sources():
    for path in sorted(ROOT.glob("*.py")) + sorted((ROOT / "static").glob("*.*")) + [ROOT / "config.toml"]:
        if path.name != "build_release.py" and path.suffix in {".py", ".js", ".html", ".css", ".toml"}:
            yield path


class NoRemoteCallsInCode(unittest.TestCase):
    def test_no_release_check(self):
        import app
        self.assertFalse([r.path for r in app.app.routes if "version" in getattr(r, "path", "")])
        for path in _runtime_sources():
            text = path.read_text("utf-8")
            with self.subTest(path=path.name):
                self.assertNotIn("api.github.com", text)
                self.assertNotIn("version_check", text)

    def test_only_known_remote_urls(self):
        for path in _runtime_sources():
            rel = path.relative_to(ROOT).as_posix()
            found = {u for u in URL.findall(path.read_text("utf-8")) if not LOOPBACK.match(u)}
            with self.subTest(path=rel):
                self.assertEqual(found - ALLOWED_URLS.get(rel, set()), set())

    def test_vendor_scripts_do_not_open_connections(self):
        for path in (ROOT / "static" / "vendor").glob("*.js"):
            text = path.read_text("utf-8")
            for call in ("fetch(", "XMLHttpRequest", "sendBeacon", "WebSocket", "importScripts"):
                with self.subTest(path=path.name, call=call):
                    self.assertNotIn(call, text)

    def test_page_may_only_load_from_this_server(self):
        import run
        policy = dict(part.split(" ", 1) for part in run.CONTENT_SECURITY_POLICY.split("; "))
        for directive in ("default-src", "connect-src"):
            self.assertEqual(policy[directive], "'self'")
        for directive, value in policy.items():
            with self.subTest(directive=directive):
                self.assertNotRegex(value, r"https?:|\*|unsafe-eval")
        self.assertIn("CONTENT_SECURITY_POLICY", (ROOT / "run.py").read_text("utf-8").split("def index")[1])

    def test_servers_bind_to_loopback(self):
        import config_loader
        import mcp_bridge
        self.assertEqual(config_loader.load_config(ROOT)["server"]["host"], "127.0.0.1")
        for server in (mcp_bridge.mcp_http, mcp_bridge.mcp_sse):
            self.assertEqual(server.settings.host, "127.0.0.1")

    def test_opencode_plugin_talks_only_to_loopback(self):
        plugin = (ROOT / "opencode" / "index.js").read_text("utf-8")
        self.assertEqual({u for u in URL.findall(plugin) if not LOOPBACK.match(u)}, set())
        self.assertEqual(plugin.count("fetch("), 1)  # the one api() helper
        self.assertIn("loopbackUrl(options.url", plugin)
        self.assertIn("loopbackUrl(options.mcpUrl", plugin)


class NoOutboundTrafficAtRuntime(unittest.TestCase):
    """Start the real server and use it; any non-loopback lookup or connection fails the test."""

    def test_startup_messaging_attachments_and_idle(self):
        import run
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        (tmp / "guard").mkdir()
        (tmp / "guard" / "sitecustomize.py").write_text(GUARD)
        log = tmp / "outbound.log"
        port, http_port, sse_port = _free_port(), _free_port(), _free_port()
        env = {**os.environ, "PYTHONPATH": str(tmp / "guard"), "PRIVACY_GUARD_LOG": str(log)}
        proc = subprocess.Popen(
            [sys.executable, "run.py", "--data-dir", str(tmp / "data"), "--upload-dir", str(tmp / "uploads"),
             "--port", str(port), "--mcp-http-port", str(http_port), "--mcp-sse-port", str(sse_port)],
            cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.addCleanup(proc.wait, 10)
        self.addCleanup(proc.terminate)
        base = f"http://127.0.0.1:{port}"
        html, headers = self._get(base + "/")
        self.assertEqual(headers["Content-Security-Policy"], run.CONTENT_SECURITY_POLICY)
        self.assertEqual(headers["Referrer-Policy"], "no-referrer")
        token = re.search(r'__SESSION_TOKEN__="([0-9a-f]+)"', html).group(1)

        agent = self._post(base + "/api/register", {"base": "opencode"})
        sent = self._post(base + "/api/send", {"text": "synthetic privacy check", "channel": "general"},
                          headers={"Authorization": f"Bearer {agent['token']}"})
        self.assertEqual(sent["sender"], agent["name"])
        boundary = uuid.uuid4().hex
        body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\n"
                f"Content-Type: text/plain\r\n\r\nsynthetic\r\n--{boundary}--\r\n").encode()
        upload = self._post(base + "/api/upload", body, raw=True, headers={
            "X-Session-Token": token, "Content-Type": f"multipart/form-data; boundary={boundary}"})
        self.assertTrue((tmp / "uploads" / Path(upload["url"]).name).is_file())
        self._post(f"http://127.0.0.1:{http_port}/mcp", {
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}},
            headers={"Accept": "application/json, text/event-stream"}, parse=False)
        time.sleep(3)  # idle background loops
        self.assertIsNone(proc.poll(), proc.stdout.read().decode() if proc.poll() is not None else "")
        self.assertTrue(Path(f"{log}.loaded").exists(), "network guard did not load")
        self.assertFalse(log.exists() and log.read_text(), log.read_text() if log.exists() else "")

    def _get(self, url):
        for _ in range(100):
            try:
                with urllib.request.urlopen(url, timeout=2) as r:
                    return r.read().decode(), r.headers
            except OSError:
                time.sleep(0.1)
        self.fail("server did not start")

    def _post(self, url, data, headers=None, raw=False, parse=True):
        body = data if raw else json.dumps(data).encode()
        req = urllib.request.Request(url, data=body, method="POST",
                                     headers={"Content-Type": "application/json", **(headers or {})})
        with urllib.request.urlopen(req, timeout=5) as r:
            out = r.read().decode()
        return json.loads(out) if parse else out


class PrivateFilesStayLocal(unittest.TestCase):
    PRIVATE = ["data/agentchattr_log.jsonl", "data/registry.json", "uploads/a.png", "config.local.toml",
               ".env", ".env.local", ".venv/bin/python", "opencode/node_modules/x/index.js", "server.log",
               "elsewhere/x_queue.jsonl", "certs/me.pem", "private/jobs.json", "private/summaries.json",
               "private/session_runs.json", "other.local.toml", "data/server.pid",
               "private/registry.tmp"]
    # Uploads in a relocated upload directory have random hex names only the hook can match.
    HOOK_ONLY = ["files/0123456789abcdef0123456789abcdef.png", "files/0123abcd.png", "data/é.jsonl", "notes/ü.log"]

    @unittest.skipUnless(shutil.which("git") and (ROOT / ".git").exists(), "needs the git checkout")
    def test_gitignore_covers_private_files(self):
        for path in self.PRIVATE:
            with self.subTest(path=path):
                result = subprocess.run(["git", "check-ignore", "-q", "--no-index", path], cwd=ROOT)
                self.assertEqual(result.returncode, 0)
        tracked = subprocess.run(["git", "ls-files"], cwd=ROOT, capture_output=True, text=True).stdout.split()
        self.assertFalse([p for p in tracked if p.startswith(("data/", "uploads/")) or p.endswith(".jsonl")])

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_hook_refuses_force_added_private_files(self):
        repo = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, repo, ignore_errors=True)
        git = lambda *a: subprocess.run(["git", *a], cwd=repo, capture_output=True, text=True)
        git("init", "-q")
        hook = ROOT / ".githooks" / "pre-commit"
        (repo / "ok.py").write_text("x = 1\n")
        git("add", "ok.py")
        self.assertEqual(subprocess.run([str(hook)], cwd=repo).returncode, 0)
        for path in self.PRIVATE + self.HOOK_ONLY:
            with self.subTest(path=path):
                target = repo / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("secret")
                git("add", "-f", path)
                result = subprocess.run([str(hook)], cwd=repo, capture_output=True, text=True)
                self.assertEqual(result.returncode, 1, result.stderr)
                git("rm", "-q", "--cached", path)


if __name__ == "__main__":
    unittest.main()
