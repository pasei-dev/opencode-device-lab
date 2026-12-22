#!/usr/bin/env python3
"""Exercise Device Lab's live headless optional-iOS empty state and recovery flow."""

import argparse
import base64
import hashlib
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DEFAULT_APP = "/Applications/OpenCode.app/Contents/MacOS/OpenCode"
ENGINE_TRUST = "publisher:5NZ4Q7NXJ4"
ENGINE_BUNDLE = "OpenCode Browser Engine.app"
ENGINE_FILES = (
    "Contents/MacOS/opencode-browser-engine",
    "Contents/Frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework",
    "Contents/Frameworks/Chromium Embedded Framework.framework/Libraries/libcef_sandbox.dylib",
)
IOS_EMPTY_TEXT = "Real Safari · no Simulator installed"
IOS_CREATE_LABEL = "Create Simulator…"
IOS_MODE_LABEL = "iOS Simulator"
IOS_MODE_SELECTED = "iOS Simulator, selected"
METRIC_KEYS = ("ttfb", "fcp", "lcp", "load", "cls", "overflow")
METRIC_VALUE = re.compile(
    r"^(?:\d+(?:\.\d+)?\s*(?:ms|s|px)|-?\d+(?:\.\d+)?)$"
)
SOURCE_FILES = (
    "rune/init.js",
    "rune/plugin.toml",
    "client.js",
    "server.js",
    "index.html",
    "style.css",
    "observe.js",
    "benchmark.js",
    "ios.js",
    "devices.js",
    "simulator-app.js",
    "package.json",
    "package-lock.json",
)
FIXTURE_HTML = b"""<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Device Lab headless recovery fixture</title>
<style>
body { margin: 0; font: 16px -apple-system, sans-serif; }
h1 { margin: 24px 16px; }
button { width: 420px; height: 80px; margin: 16px; }
form { margin: 16px; }
</style>
<h1>Device Lab headless recovery fixture</h1>
<p>Measurable mobile content for emulation and recovery.</p>
<button>Fixture action</button>
<form action="/search"><input name="q" aria-label="Fixture search"></form>
"""


class VerificationError(RuntimeError):
    pass


class Termination(Exception):
    pass


def termination(signum, frame):
    raise Termination(f"terminated by signal {signum}")


def save_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")


def safe_name(value):
    return re.sub(r"[^A-Za-z0-9_.-]+", "-", value).strip("-") or "rpc"


def one_line(value, limit=600):
    text = " ".join(str(value).splitlines()).strip()
    return text[:limit] or "unspecified failure"


def write_fake_xcrun(path):
    path.write_text(
        "#!/bin/sh\n"
        "printf '%s\\n' \"$*\" >> \"$DEVICE_LAB_SIMCTL_LOG\"\n"
        "if [ \"$1\" != \"simctl\" ]; then\n"
        "    echo \"unexpected xcrun arguments: $*\" >&2\n"
        "    exit 90\n"
        "fi\n"
        "shift\n"
        "case \"$*\" in\n"
        "    \"list devices available --json\") printf '%s\\n' '{\"devices\":{}}' ;;\n"
        "    \"list runtimes --json\") printf '%s\\n' '{\"runtimes\":[]}' ;;\n"
        "    \"list devicetypes --json\") printf '%s\\n' '{\"devicetypes\":[]}' ;;\n"
        "    *) echo \"unexpected simctl arguments: $*\" >&2; exit 91 ;;\n"
        "esac\n",
        encoding="utf-8",
    )
    path.chmod(0o755)


def response_for_id(data, request_id):
    for line in data.splitlines(keepends=True):
        if not line.endswith(b"\n"):
            continue
        try:
            value = json.loads(line)
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue
        if isinstance(value, dict) and value.get("id") == request_id:
            return value
    try:
        value, _ = json.JSONDecoder().raw_decode(
            data.decode("utf-8", errors="replace").lstrip()
        )
    except json.JSONDecodeError:
        value = None
    if isinstance(value, dict) and value.get("id") == request_id:
        return value
    return None


@contextmanager
def working_directory(path):
    previous = Path.cwd()
    os.chdir(path)
    try:
        yield
    finally:
        os.chdir(previous)


def process_rows():
    result = subprocess.run(
        ["ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart=,args="],
        check=True,
        capture_output=True,
        text=True,
        timeout=15,
    )
    rows = {}
    for line in result.stdout.splitlines():
        parts = line.strip().split(None, 9)
        if len(parts) != 10 or not parts[0].isdigit():
            continue
        pid = int(parts[0])
        rows[pid] = {
            "pid": pid,
            "ppid": int(parts[1]),
            "pgid": int(parts[2]),
            "stat": parts[3],
            "start": " ".join(parts[4:9]),
            "args": parts[9],
        }
    return rows


def same_process(row, identity):
    return bool(
        row
        and identity
        and row.get("start") == identity.get("start")
        and row.get("args") == identity.get("args")
        and not row.get("stat", "").startswith("Z")
    )


def listener_rows(lsof):
    result = subprocess.run(
        [lsof, "-nP", "-iTCP", "-sTCP:LISTEN"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if result.returncode not in (0, 1):
        raise VerificationError(
            "lsof could not list listeners: " + one_line(result.stderr, 300)
        )
    rows = []
    for line in result.stdout.splitlines():
        parts = line.split()
        if len(parts) < 2 or not parts[1].isdigit():
            continue
        match = re.search(r"\bTCP\s+(\S+):(\d+)\s+\(LISTEN\)", line)
        if not match:
            continue
        rows.append(
            {
                "pid": int(parts[1]),
                "address": match.group(1),
                "port": int(match.group(2)),
                "line": line,
            }
        )
    return rows, result.stdout


def port_is_open(port):
    if port is None:
        return False
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as client:
        client.settimeout(0.5)
        return client.connect_ex(("127.0.0.1", port)) == 0


class Fixture:
    def __init__(self, artifacts):
        self.artifacts = artifacts
        self.requests_path = artifacts / "fixture-requests.jsonl"
        self.log_path = artifacts / "logs" / "fixture.log"
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.thread = None
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                fixture.respond(self)

            def log_message(self, format_string, *args):
                fixture.log(format_string % args)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}/"

    def log(self, message):
        with self.lock:
            with self.log_path.open("a", encoding="utf-8") as stream:
                stream.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {message}\n")

    def respond(self, handler):
        row = {"method": handler.command, "path": handler.path, "at": time.time()}
        with self.lock:
            with self.requests_path.open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(row) + "\n")
        handler.send_response(200)
        handler.send_header("Content-Type", "text/html; charset=utf-8")
        handler.send_header("Content-Length", str(len(FIXTURE_HTML)))
        handler.send_header("Cache-Control", "no-store")
        handler.end_headers()
        handler.wfile.write(FIXTURE_HTML)

    def start(self):
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            name="device-lab-fixture",
            daemon=True,
        )
        self.thread.start()
        self.log(f"listening on {self.url}")

    def request_rows(self):
        if not self.requests_path.exists():
            return []
        return [
            json.loads(line)
            for line in self.requests_path.read_text().splitlines()
            if line.strip()
        ]

    def close(self):
        if self.thread:
            self.server.shutdown()
            self.thread.join(timeout=10)
        self.server.server_close()
        if self.thread and self.thread.is_alive():
            raise VerificationError("fixture thread did not stop")
        self.log("stopped")


class DenyProxy:
    def __init__(self, artifacts):
        self.requests_path = artifacts / "deny-proxy-requests.jsonl"
        self.lock = threading.Lock()
        self.thread = None
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            def reject(self):
                proxy.record(self.command, self.path)
                self.send_response(403)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True

            do_CONNECT = reject
            do_GET = reject
            do_HEAD = reject
            do_POST = reject
            do_PUT = reject
            do_DELETE = reject
            do_OPTIONS = reject

            def log_message(self, format_string, *args):
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"

    def record(self, method, target):
        with self.lock:
            with self.requests_path.open("a", encoding="utf-8") as stream:
                stream.write(json.dumps({"method": method, "target": target, "at": time.time()}) + "\n")

    def start(self):
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            name="device-lab-deny-proxy",
            daemon=True,
        )
        self.thread.start()

    def request_rows(self):
        if not self.requests_path.exists():
            return []
        return [
            json.loads(line)
            for line in self.requests_path.read_text().splitlines()
            if line.strip()
        ]

    def close(self):
        if self.thread:
            self.server.shutdown()
            self.thread.join(timeout=10)
        self.server.server_close()
        if self.thread and self.thread.is_alive():
            raise VerificationError("deny proxy thread did not stop")


class Inspector:
    def __init__(self, cwd, artifacts):
        self.cwd = cwd
        self.rpc_dir = artifacts / "rpc"
        self.next_id = 0
        self.warnings = []

    def raw(self, method, params=None, timeout=30):
        self.next_id += 1
        request_id = self.next_id
        request = {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params or {},
        }
        data = b""
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(timeout)
            # A relative socket avoids the short Unix-socket path limit on macOS.
            with working_directory(self.cwd):
                client.connect("inspect.sock")
            client.sendall(
                json.dumps(request, separators=(",", ":")).encode() + b"\n"
            )
            while True:
                chunk = client.recv(65536)
                if not chunk:
                    break
                data += chunk
                response = response_for_id(data, request_id)
                if response is not None:
                    return response
        raw_path = self.rpc_dir / f"{safe_name(method)}-{request_id}-no-response.raw"
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(data)
        raise VerificationError(
            f"{method}: no JSON-RPC response ({len(data)} bytes)"
        )

    def save_response(self, name, response):
        save_json(self.rpc_dir / f"{safe_name(name)}.json", response)
        tree = response.get("result", {}).get("tree") if isinstance(response, dict) else None
        if isinstance(tree, dict):
            for warning in tree.get("warnings", []):
                self.warnings.append({"tree": name, "warning": warning})

    def call(self, method, params, name, timeout=30):
        response = self.raw(method, params, timeout=timeout)
        self.save_response(name, response)
        if "error" in response:
            raise VerificationError(f"{name}: {method}: {response['error']}")
        return response

    def tree(self, name):
        return self.call("tree", {}, name)


class Verifier:
    def __init__(self, args, run_dir, artifacts):
        self.project_root = Path(__file__).resolve().parent.parent
        self.rune_dir = self.project_root / "rune"
        self.opencode = Path(args.opencode).expanduser().resolve()
        self.app = Path(args.app).expanduser().resolve()
        self.engine_root = (
            Path(args.engine_root).expanduser().resolve()
            if args.engine_root
            else Path.home() / "Library" / "Application Support" / "co.anomaly.opencode" / "browser-engine"
        )
        self.run_dir = run_dir
        self.artifacts = artifacts
        self.fake_xcrun = run_dir / "fake-xcrun"
        self.simctl_log = run_dir / "simctl-calls.log"
        self.logs_dir = artifacts / "logs"
        self.password = secrets.token_urlsafe(32)
        self.authorization = base64.b64encode(
            f"opencode:{self.password}".encode()
        ).decode()
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.fixture = None
        self.deny_proxy = None
        self.engine_scratch_root = None
        self.inspector = Inspector(run_dir, artifacts)
        self.processes = {}
        self.process_logs = {}
        self.process_identities = {}
        self.owned_targets = {"app": {}, "server": {}}
        self.api_origin = None
        self.api_port = None
        self.session_id = None
        self.checks = {}
        self.width_summaries = []
        self.device_lab_warnings = []
        self.owned_listener_ports = set()
        self.source_hashes_before = None
        self.run_log_path = artifacts / "logs" / "verification.log"
        self.run_log_path.parent.mkdir(parents=True, exist_ok=True)
        self.lsof = None

    def log(self, message):
        line = f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {message}"
        print(line, flush=True)
        with self.run_log_path.open("a", encoding="utf-8") as stream:
            stream.write(line + "\n")

    def environment(self):
        env = os.environ.copy()
        for key in list(env):
            if key.startswith(("OPENCODE_", "RUNE_", "DEVICE_LAB_")):
                del env[key]
        home = self.run_dir / "home"
        if not self.deny_proxy:
            raise VerificationError("deny proxy must be running before any child process starts")
        for key in (
            "ALL_PROXY", "all_proxy",
            "HTTPS_PROXY", "https_proxy",
            "HTTP_PROXY", "http_proxy",
        ):
            env[key] = self.deny_proxy.url
        env.update(
            {
                "HOME": str(home),
                "XDG_CONFIG_HOME": str(home / ".config"),
                "XDG_DATA_HOME": str(home / ".local" / "share"),
                "XDG_CACHE_HOME": str(home / ".cache"),
                "RUNE_DIRS_ROOT": str(self.run_dir / "profile"),
                "OPENCODE_CONFIG_DIR": str(self.run_dir / "config"),
                "OPENCODE_CONFIG_CONTENT": "{}",
                "OPENCODE_SERVER_PASSWORD": self.password,
                "OPENCODE_BROWSER_LIVE_TEST": "1",
                "OPENCODE_DISABLE_MODELS_FETCH": "1",
                "OPENCODE_DISABLE_PROJECT_CONFIG": "1",
                "DEVICE_LAB_RESULTS": str(self.run_dir / "results"),
                "DEVICE_LAB_DOWNLOADS": str(self.run_dir / "downloads"),
                "DEVICE_LAB_SIMULATOR_ID_FILE": str(self.run_dir / "missing-simulator-id"),
                "DEVICE_LAB_XCRUN": str(self.fake_xcrun),
                "DEVICE_LAB_SIMCTL_LOG": str(self.simctl_log),
                "PLAYWRIGHT_BROWSERS_PATH": "0",
                "UV_OFFLINE": "1",
                "npm_config_offline": "true",
                "NO_PROXY": "127.0.0.1,localhost,::1",
                "no_proxy": "127.0.0.1,localhost,::1",
            }
        )
        return env

    def provision_engine(self):
        candidates = []
        if self.engine_root.is_dir():
            for path in self.engine_root.iterdir():
                match = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)\.(\d+)", path.name)
                if match and path.is_dir() and not path.is_symlink():
                    candidates.append((tuple(int(value) for value in match.groups()), path))
        problems = []
        for version, source in sorted(candidates, reverse=True):
            bundle = source / ENGINE_BUNDLE
            required = [bundle / relative for relative in ENGINE_FILES]
            cef_version = ".".join(str(value) for value in version[:3])
            cef_source = self.engine_root / "cef" / cef_version
            if bundle.is_symlink() or not bundle.is_dir() or any(
                path.is_symlink() or not path.is_file() for path in required
            ):
                problems.append(f"{source.name}: incomplete engine bundle")
                continue
            if (source / "trust").read_text().strip() != ENGINE_TRUST:
                problems.append(f"{source.name}: untrusted engine marker")
                continue
            if (
                cef_source.is_symlink()
                or not cef_source.is_dir()
                or (cef_source / "trust").read_text().strip() != ENGINE_TRUST
            ):
                problems.append(f"{source.name}: missing or untrusted CEF {cef_version} cache")
                continue
            signed = subprocess.run(
                ["/usr/bin/codesign", "-vvv", str(bundle)],
                capture_output=True,
                text=True,
                timeout=60,
            )
            if signed.returncode:
                problems.append(f"{source.name}: codesign failed: {one_line(signed.stderr)}")
                continue

            destination_root = (
                self.run_dir / "profile" / "state" / "co.anomaly.opencode" / "browser-engine"
            )
            destination = destination_root / source.name
            cef_destination = destination_root / "cef" / cef_version
            self.engine_scratch_root = destination_root
            destination_root.mkdir(parents=True, exist_ok=True)
            cef_destination.parent.mkdir(parents=True, exist_ok=True)
            for source_dir, destination_dir in (
                (source, destination),
                (cef_source, cef_destination),
            ):
                copied = subprocess.run(
                    ["/bin/cp", "-c", "-R", "-p", str(source_dir), str(destination_dir)],
                    capture_output=True,
                    text=True,
                    timeout=180,
                )
                if copied.returncode:
                    raise VerificationError(
                        f"could not provision {source_dir.name} offline: {one_line(copied.stderr)}"
                    )
            destination_required = [destination / ENGINE_BUNDLE / relative for relative in ENGINE_FILES]
            if any(path.is_symlink() or not path.is_file() for path in destination_required):
                raise VerificationError("copied engine failed the destination complete-file check")
            save_json(
                self.artifacts / "engine.json",
                {
                    "revision": int(source.name.rsplit(".", 1)[1]),
                    "version": source.name,
                    "cef_version": cef_version,
                    "trust": ENGINE_TRUST,
                    "source_root": str(self.engine_root),
                    "scratch_root": str(destination_root),
                    "copy": "cp -c -R -p (clonefile when supported)",
                },
            )
            self.log(f"provisioned existing engine {source.name} and CEF {cef_version} offline")
            return
        detail = f"; {'; '.join(problems)}" if problems else ""
        raise VerificationError(
            f"no complete trusted engine found under {self.engine_root}{detail}. "
            "Provision the signed app's current engine through its normal approved setup or pass "
            "--engine-root; this verifier will not download one."
        )

    def prepare(self):
        for label, executable in (("OpenCode CLI", self.opencode), ("signed app", self.app)):
            if not executable.is_file() or not os.access(executable, os.X_OK):
                raise VerificationError(f"{label} is not executable: {executable}")
        for relative in SOURCE_FILES:
            if not (self.project_root / relative).is_file():
                raise VerificationError(f"production file is missing: {relative}")
        if not shutil.which("node"):
            raise VerificationError("Node is required on PATH")
        self.lsof = shutil.which("lsof")
        if not self.lsof:
            raise VerificationError("lsof is required to verify listener cleanup")
        if not shutil.which("ps"):
            raise VerificationError("ps is required to verify process cleanup")

        for relative in (
            "home",
            "profile",
            "config",
            "work",
            "results",
            "downloads",
            "logs",
        ):
            path = self.run_dir / relative if relative != "logs" else self.logs_dir
            path.mkdir(parents=True, exist_ok=True)
        write_fake_xcrun(self.fake_xcrun)
        plugins = self.run_dir / "home" / "Library" / "Application Support" / "rune-opencode" / "plugins"
        plugins.mkdir(parents=True, exist_ok=True)
        install_link = plugins / "device-lab"
        install_link.symlink_to(self.rune_dir, target_is_directory=True)
        resolved_rune = Path(os.path.realpath(install_link))
        spawn_directory = resolved_rune.parent
        if resolved_rune != self.rune_dir.resolve() or spawn_directory != self.project_root.resolve():
            raise VerificationError(
                "scratch HOME symlink does not resolve to the production companion"
            )
        self.provision_engine()
        layout = {
            "plugin_dir": str(self.rune_dir),
            "scratch_install_link": str(install_link),
            "resolved_rune": str(resolved_rune),
            "production_spawn_directory": str(spawn_directory),
            "production_server": str(self.project_root / "server.js"),
            "results": str(self.run_dir / "results"),
            "downloads": str(self.run_dir / "downloads"),
        }
        save_json(self.artifacts / "production-layout.json", layout)
        self.source_hashes_before = self.hash_sources()
        save_json(self.artifacts / "source-hashes-before.json", self.source_hashes_before)
        listeners, raw = listener_rows(self.lsof)
        save_json(self.artifacts / "listeners-baseline.json", listeners)
        (self.artifacts / "logs" / "listeners-baseline.log").write_text(raw)

    def hash_sources(self):
        return {
            relative: hashlib.sha256((self.project_root / relative).read_bytes()).hexdigest()
            for relative in SOURCE_FILES
        }

    def start_process(self, name, arguments, cwd):
        log_path = self.logs_dir / f"{name}.log"
        stream = log_path.open("wb")
        try:
            process = subprocess.Popen(
                [str(value) for value in arguments],
                cwd=cwd,
                env=self.environment(),
                stdin=subprocess.DEVNULL,
                stdout=stream,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        except Exception:
            stream.close()
            raise
        self.processes[name] = process
        self.process_logs[name] = stream
        save_json(
            self.artifacts / f"{name}-command.json",
            {
                "pid": process.pid,
                "pgid": process.pid,
                "args": [str(value) for value in arguments],
            },
        )
        rows = process_rows()
        if process.pid in rows:
            self.process_identities[name] = rows[process.pid]
        self.log(f"started {name} pid {process.pid}")
        return process

    def log_tail(self, name):
        path = self.logs_dir / f"{name}.log"
        if not path.exists():
            return "no log"
        return path.read_text(errors="replace")[-2000:].strip()

    def engine_network_lines(self):
        path = self.logs_dir / "app.log"
        if not path.exists():
            return []
        return [
            line
            for line in path.read_text(errors="replace").splitlines()
            if re.search(
                r"browser engine: downloading|browser engine \S+ installed in|browser engine \S+ is current",
                line,
            )
        ]

    def fail_on_engine_network(self):
        lines = self.engine_network_lines()
        if lines:
            raise VerificationError(
                "signed app attempted an engine download or update-index read: " + " | ".join(lines)
            )

    def start_deny_proxy(self):
        self.deny_proxy = DenyProxy(self.artifacts)
        self.deny_proxy.start()
        self.log(f"external HTTP proxy refused at {self.deny_proxy.url}")

    def start_fixture(self):
        self.fixture = Fixture(self.artifacts)
        self.fixture.start()
        self.log(f"fixture ready at {self.fixture.url}")

    def api_request(self, method, path, body=None, name="api", timeout=15):
        if not self.api_origin:
            raise VerificationError("API origin is not known")
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(
            self.api_origin + path,
            data=data,
            method=method,
            headers={
                "Authorization": "Basic " + self.authorization,
                "Content-Type": "application/json",
            },
        )
        try:
            with self.opener.open(request, timeout=timeout) as response:
                raw = response.read()
                status = response.status
        except urllib.error.HTTPError as error:
            raw = error.read()
            status = error.code
        try:
            value = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            value = {"raw": raw.decode("utf-8", errors="replace")}
        save_json(
            self.artifacts / "api" / f"{safe_name(name)}.json",
            {"status": status, "response": value},
        )
        return status, value

    def start_server(self):
        process = self.start_process(
            "server",
            [
                self.opencode,
                "serve",
                "--hostname",
                "127.0.0.1",
                "--port",
                "0",
            ],
            self.run_dir / "work",
        )
        deadline = time.monotonic() + 45
        last_error = None
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise VerificationError(
                    f"opencode serve exited ({process.returncode}): {self.log_tail('server')}"
                )
            log_text = (self.logs_dir / "server.log").read_text(errors="replace")
            match = re.search(r"server listening on http://127\.0\.0\.1:(\d+)", log_text)
            if match:
                self.api_port = int(match.group(1))
                self.api_origin = f"http://127.0.0.1:{self.api_port}"
                try:
                    status, _ = self.api_request("GET", "/api/project", name="api-project")
                    if status == 200:
                        self.log(f"isolated API ready at {self.api_origin}")
                        return
                    last_error = f"API project status {status}"
                except (OSError, urllib.error.URLError) as error:
                    last_error = str(error)
            time.sleep(0.25)
        raise VerificationError(f"opencode serve did not become ready: {last_error}")

    def create_session(self):
        status, created = self.api_request(
            "POST",
            "/api/session",
            {"location": {"directory": str(self.run_dir / "work")}},
            "api-session-create",
        )
        if status >= 300:
            raise VerificationError(f"session creation returned HTTP {status}: {created}")
        info = created.get("data", created) if isinstance(created, dict) else created
        session_id = info.get("id") if isinstance(info, dict) else None
        if not isinstance(session_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", session_id):
            raise VerificationError("session creation returned no usable session id")
        self.session_id = session_id
        save_json(self.artifacts / "session.json", {"id": session_id})
        status, _ = self.api_request(
            "GET", f"/api/session/{session_id}", name="api-session-created"
        )
        if status != 200:
            raise VerificationError(f"created session returned HTTP {status}")
        self.log(f"created real API session {session_id}")

    def start_app(self):
        process = self.start_process(
            "app",
            [
                self.app,
                "--live",
                "--server",
                self.api_origin,
                "--realtime",
                "--inspect-socket",
                "inspect.sock",
                "--inspect-background",
                # Development harness only: this intentionally keeps the legacy
                # Process.Spawn path; it is not the documented installation method.
                "--plugin-dir",
                self.rune_dir,
                "--size",
                "1600x1200",
                "--scale",
                "1",
            ],
            self.run_dir,
        )
        deadline = time.monotonic() + 60
        last_error = None
        while time.monotonic() < deadline:
            self.fail_on_engine_network()
            if process.poll() is not None:
                raise VerificationError(
                    f"signed app exited ({process.returncode}): {self.log_tail('app')}"
                )
            try:
                response = self.inspector.raw("tree", timeout=3)
                if "error" not in response:
                    self.inspector.save_response("initial-tree", response)
                    self.log("headless inspector ready")
                    return
                last_error = response["error"]
            except (OSError, VerificationError) as error:
                last_error = str(error)
            time.sleep(0.25)
        raise VerificationError(f"inspector did not become ready: {last_error}")

    def elements(self, response):
        return response.get("result", {}).get("tree", {}).get("elements", [])

    def element(self, response, key):
        return next(
            (item for item in self.elements(response) if item.get("key") == key), None
        )

    def texts(self, response):
        return [
            item["text"]
            for item in self.elements(response)
            if isinstance(item.get("text"), str)
        ]

    def real_session(self, response):
        keys = {item.get("key") for item in self.elements(response)}
        return (
            f"session-body-{self.session_id}" in keys
            or f"session-header-{self.session_id}" in keys
        )

    def wait_for(self, predicate, name, timeout=60, check_app=True):
        deadline = time.monotonic() + timeout
        last_response = None
        last_error = None
        while time.monotonic() < deadline:
            self.fail_on_engine_network()
            app = self.processes.get("app")
            if check_app and app and app.poll() is not None:
                raise VerificationError(
                    f"signed app exited while waiting for {name}: {self.log_tail('app')}"
                )
            try:
                response = self.inspector.raw("tree", timeout=10)
                if "error" in response:
                    last_error = str(response["error"])
                else:
                    last_response = response
                    last_error = None
                    if predicate(response):
                        self.inspector.save_response(name, response)
                        return response
            except (OSError, VerificationError) as error:
                last_error = str(error)
            time.sleep(0.25)
        if last_response is not None:
            self.inspector.save_response(name + "-timeout", last_response)
        raise VerificationError(f"timed out waiting for {name}: {last_error or 'state did not match'}")

    def fresh_action(self, key, action, name):
        for attempt in range(20):
            before = self.inspector.raw("tree", timeout=10)
            if "error" in before:
                raise VerificationError(f"{name}: could not read tree: {before['error']}")
            self.inspector.save_response(name + "-pre", before)
            revision = before.get("result", {}).get("revision", 0)
            response = self.inspector.raw(
                "action",
                {"key": key, "action": action, "revision": revision},
                timeout=15,
            )
            suffix = "" if attempt == 0 else f"-retry-{attempt}"
            self.inspector.save_response(name + suffix, response)
            if "error" not in response:
                return response
            if "stale tree revision" not in str(response["error"]):
                raise VerificationError(f"{name}: {response['error']}")
            time.sleep(0.15)
        raise VerificationError(f"{name}: tree revision kept changing")

    def input_event(self, event, name):
        return self.inspector.call("input", {"event": event}, name)

    def key(self, name, cmd=False, label=None):
        event = {"type": "key", "name": name}
        if cmd:
            event["cmd"] = True
        return self.input_event(event, label or "key-" + name.lower())

    def ensure_real_session(self):
        initial = self.wait_for(
            lambda response: self.element(response, "prompt") is not None,
            "session-initial",
            timeout=45,
        )
        if self.real_session(initial):
            self.record_check("real_api_session_open", True, "real API session is open")
            return
        row_key = f"r-{self.session_id}"
        if self.element(initial, row_key) is None:
            home = next(
                (
                    item
                    for item in self.elements(initial)
                    if item.get("key") == "home" and item.get("role") == "button"
                ),
                None,
            )
            if home:
                self.fresh_action("home", "click", "open-home")
            current = self.wait_for(
                lambda response: self.element(response, row_key) is not None
                or self.real_session(response),
                "session-row-ready",
                timeout=30,
            )
        else:
            current = initial
        if not self.real_session(current):
            if self.element(current, row_key) is None:
                raise VerificationError(f"created session row {row_key} is absent")
            self.fresh_action(row_key, "click", "open-api-session")
        opened = self.wait_for(
            lambda response: self.real_session(response)
            and self.element(response, "prompt") is not None,
            "real-session-open",
            timeout=30,
        )
        self.record_check(
            "real_api_session_open",
            self.real_session(opened),
            "created API session did not open",
        )

    def metric_values(self, response, key):
        group = self.element(response, key)
        if not group or not group.get("path"):
            return []
        prefix = group["path"] + "/"
        return [
            item["text"]
            for item in self.elements(response)
            if item.get("path", "").startswith(prefix)
            and isinstance(item.get("text"), str)
            and METRIC_VALUE.fullmatch(item["text"])
        ]

    def metrics_evidence(self, response):
        values = {key: self.metric_values(response, key) for key in METRIC_KEYS}
        return {
            "panel": self.element(response, "plugin-device-lab-simulation") is not None,
            "live": "Live" in self.texts(response),
            "values": values,
            "all_values_present": all(values.values()),
        }

    def metrics_ready(self, response):
        evidence = self.metrics_evidence(response)
        return evidence["panel"] and evidence["live"] and evidence["all_values_present"]

    def mode_enabled(self, response):
        mode = self.element(response, "device-lab-mode")
        return bool(
            mode
            and not mode.get("disabled", False)
            and mode.get("focusable") is True
            and not mode.get("inert", False)
        )

    def ios_ready(self, response):
        mode = self.element(response, "device-lab-mode")
        create = self.element(response, "device-lab-create-simulator")
        return bool(
            self.element(response, "plugin-device-lab-simulation")
            and IOS_EMPTY_TEXT in self.texts(response)
            and create
            and create.get("label") == IOS_CREATE_LABEL
            and mode
            and mode.get("label") == IOS_MODE_SELECTED
            and self.mode_enabled(response)
        )

    def recovered_ready(self, response):
        mode = self.element(response, "device-lab-mode")
        return bool(
            self.metrics_ready(response)
            and mode
            and mode.get("label") == IOS_MODE_LABEL
            and self.mode_enabled(response)
        )

    def record_check(self, name, condition, message):
        self.checks[name] = bool(condition)
        save_json(self.artifacts / "checks.json", self.checks)
        if not condition:
            raise VerificationError(message)

    def check_device_warnings(self, response, name):
        warnings = [
            warning
            for warning in response.get("result", {}).get("tree", {}).get("warnings", [])
            if "device-lab" in str(warning)
        ]
        self.device_lab_warnings.extend(
            {"state": name, "warning": warning} for warning in warnings
        )
        self.record_check(
            f"device_lab_warnings_{name}",
            not warnings,
            f"Device Lab host warning in {name}: {warnings}",
        )

    def enter_slash_command(self, url):
        command = "/device-lab " + url
        typed = None
        for attempt in range(2):
            self.fresh_action("prompt", "focus", f"slash-focus-{attempt}")
            time.sleep(0.2)
            self.key("a", cmd=True, label=f"slash-select-all-{attempt}")
            self.input_event(
                {"type": "type", "text": command, "every": 0.01},
                f"slash-type-{attempt}",
            )
            typed = self.inspector.tree(f"slash-typed-{attempt}")
            prompt = self.element(typed, "prompt")
            if prompt and prompt.get("text") == command:
                break
            self.key("Escape", label=f"slash-clear-{attempt}")
        prompt = self.element(typed, "prompt") if typed else None
        self.record_check(
            "slash_command_entered",
            bool(prompt and prompt.get("text") == command),
            "slash command was not present in the real session prompt",
        )
        self.key("Enter", label="slash-submit")
        ready = self.wait_for(self.metrics_ready, "emulation-ready", timeout=120)
        self.check_device_warnings(ready, "initial")
        self.record_check(
            "initial_emulation_metrics",
            self.metrics_ready(ready) and self.real_session(ready),
            "initial emulation metrics are incomplete",
        )
        save_json(self.artifacts / "emulation-metrics.json", self.metrics_evidence(ready))
        return ready

    def snap(self, name):
        path = self.artifacts / f"{name}.png"
        self.inspector.call("snap", {"path": str(path)}, name + "-snap", timeout=30)
        self.record_check(
            name + "_png",
            path.is_file()
            and path.stat().st_size > 8
            and path.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"),
            f"inspector did not capture {name} PNG",
        )

    def read_simulator_calls(self):
        if not self.simctl_log.exists():
            return []
        return self.simctl_log.read_text(encoding="utf-8").splitlines()

    def probe_simulator_inventory(self):
        probe = self.run_dir / "probe-simulator-inventory.mjs"
        probe.write_text(
            "import { simulatorInventory } from "
            + json.dumps(str(self.project_root / "simulator.js"))
            + ";\n"
            "const inventory = await simulatorInventory();\n"
            "if (inventory.devices.length || inventory.deviceTypes.length)\n"
            "    throw Error('the scratch xcrun fake returned a non-empty inventory');\n",
            encoding="utf-8",
        )
        result = subprocess.run(
            [shutil.which("node"), str(probe)],
            env=self.environment(),
            capture_output=True,
            text=True,
            timeout=120,
        )
        if result.returncode != 0:
            raise VerificationError(
                "scratch Simulator inventory probe failed: "
                + one_line(result.stderr or result.stdout)
            )
        return self.read_simulator_calls()

    def toolbar_geometry(self, response, width):
        tree = response["result"]["tree"]
        panel = self.element(response, "plugin-device-lab-simulation")
        if not panel or not panel.get("rect"):
            raise VerificationError(f"Device Lab panel is absent at width {width}")
        panel_x, _, panel_width, _ = panel["rect"]
        panel_path = panel.get("path", "")
        toolbar = []
        overflow = []
        for item in self.elements(response):
            path = item.get("path", "")
            if not path.startswith(panel_path):
                continue
            remainder = path[len(panel_path):]
            if "/#0/" not in remainder and not remainder.endswith("/#0"):
                continue
            rect = item.get("rect")
            if not rect or len(rect) != 4:
                continue
            entry = {
                key: item.get(key)
                for key in ("key", "path", "role", "label", "text", "rect")
                if key in item
            }
            toolbar.append(entry)
            x, _, item_width, _ = rect
            if x < panel_x - 1 or x + item_width > panel_x + panel_width + 1:
                overflow.append(entry)
        warnings = tree.get("warnings", [])
        device_warnings = [
            warning for warning in warnings if "device-lab" in str(warning)
        ]
        self.device_lab_warnings.extend(
            {"width": width, "warning": warning} for warning in device_warnings
        )
        return {
            "width": width,
            "height": 1400,
            "actual_viewport": tree.get("viewport"),
            "panel_rect": panel["rect"],
            "toolbar_element_count": len(toolbar),
            "toolbar_horizontal_overflow": overflow,
            "host_warnings": warnings,
            "device_lab_warnings": device_warnings,
        }

    def check_widths(self):
        for width in (1150, 1704, 2424):
            self.inspector.call(
                "window.resize",
                {"width": width, "height": 1400, "offscreen": True},
                f"width-{width}-resize",
            )

            def resized(response, expected=width):
                viewport = response.get("result", {}).get("tree", {}).get("viewport", [])
                return (
                    len(viewport) == 2
                    and abs(viewport[0] - expected) < 0.1
                    and abs(viewport[1] - 1400) < 0.1
                    and self.metrics_ready(response)
                )

            response = self.wait_for(
                resized, f"width-{width}-tree", timeout=30, check_app=True
            )
            summary = self.toolbar_geometry(response, width)
            self.width_summaries.append(summary)
            save_json(self.artifacts / "width-geometry.json", self.width_summaries)
            save_json(self.artifacts / "host-warnings.json", self.inspector.warnings)
            save_json(self.artifacts / "device-lab-warnings.json", self.device_lab_warnings)
            self.record_check(
                f"toolbar_overflow_{width}",
                summary["toolbar_element_count"] > 0
                and not summary["toolbar_horizontal_overflow"],
                f"Device Lab toolbar overflows at width {width}",
            )
            self.record_check(
                f"device_lab_warnings_{width}",
                not summary["device_lab_warnings"],
                f"Device Lab host warning at width {width}: {summary['device_lab_warnings']}",
            )

    def run(self):
        self.prepare()
        self.start_deny_proxy()
        self.start_fixture()
        self.start_server()
        self.create_session()
        self.start_app()
        self.ensure_real_session()
        ready = self.enter_slash_command(self.fixture.url)
        initial_mode = self.element(ready, "device-lab-mode")
        self.record_check(
            "initial_mode_enabled",
            self.mode_enabled(ready)
            and bool(initial_mode)
            and initial_mode.get("label") == IOS_MODE_LABEL,
            "initial iOS Simulator mode button is not enabled",
        )
        # Native metrics can arrive one presentation frame before the embed image.
        time.sleep(1.0)
        self.wait_for(self.metrics_ready, "emulation-before-snap", timeout=10)
        self.snap("emulation")

        self.fresh_action("device-lab-mode", "click", "click-ios-mode")
        ios = self.wait_for(self.ios_ready, "ios-empty-tree", timeout=30)
        self.check_device_warnings(ios, "ios-empty")
        mode = self.element(ios, "device-lab-mode")
        create = self.element(ios, "device-lab-create-simulator")
        self.record_check(
            "ios_empty_hint",
            IOS_EMPTY_TEXT in self.texts(ios),
            "empty-Simulator hint is absent",
        )
        self.record_check(
            "ios_empty_create_control",
            bool(create and create.get("label") == IOS_CREATE_LABEL),
            "Create Simulator control is absent",
        )
        self.record_check(
            "ios_mode_enabled_selected",
            self.mode_enabled(ios)
            and bool(mode)
            and mode.get("label") == IOS_MODE_SELECTED,
            "selected iOS Simulator mode button is not enabled",
        )
        save_json(
            self.artifacts / "ios-empty-evidence.json",
            {
                "hint": IOS_EMPTY_TEXT,
                "hint_element_count": self.texts(ios).count(IOS_EMPTY_TEXT),
                "create": create,
                "mode": mode,
                "metrics": self.metrics_evidence(ios),
            },
        )
        self.snap("ios-empty")

        self.fresh_action("device-lab-emulate", "click", "click-recovery-mode")
        recovered = self.wait_for(
            self.recovered_ready, "emulation-recovered-tree", timeout=90
        )
        self.check_device_warnings(recovered, "recovered")
        recovered_mode = self.element(recovered, "device-lab-mode")
        self.record_check(
            "recovered_emulation_metrics",
            self.metrics_ready(recovered),
            "emulation metrics did not return",
        )
        self.record_check(
            "recovered_mode_label",
            self.mode_enabled(recovered)
            and bool(recovered_mode)
            and recovered_mode.get("label") == IOS_MODE_LABEL,
            "recovered iOS Simulator mode label is incorrect",
        )
        save_json(
            self.artifacts / "recovered-metrics.json", self.metrics_evidence(recovered)
        )
        self.check_widths()

        fixture_rows = self.fixture.request_rows()
        fixture_loads = sum(
            row.get("method") == "GET" and row.get("path") == "/"
            for row in fixture_rows
        )
        self.record_check(
            "fixture_reloaded_for_recovery",
            fixture_loads >= 2,
            "fixture was not loaded for both emulation runs",
        )
        ui_simulator_calls = self.read_simulator_calls()
        self.record_check(
            "simulator_ui_unchanged",
            not ui_simulator_calls,
            f"the empty-Simulator panel flow ran Simulator commands: {ui_simulator_calls}",
        )
        simulator_calls = self.probe_simulator_inventory()
        allowed_simulator_calls = {
            "simctl list devices available --json",
            "simctl list runtimes --json",
            "simctl list devicetypes --json",
        }
        self.record_check(
            "simulator_inventory_isolated",
            len(simulator_calls) == 3
            and set(simulator_calls) == allowed_simulator_calls,
            f"unexpected Simulator commands: {simulator_calls}",
        )
        save_json(
            self.artifacts / "simulator-calls.json",
            {"ui": ui_simulator_calls, "probe": simulator_calls},
        )
        self.record_check(
            "pristine_sources_unchanged",
            self.source_hashes_before == self.hash_sources(),
            "production plugin or companion files changed during verification",
        )
        save_json(self.artifacts / "source-hashes-after.json", self.hash_sources())
        save_json(self.artifacts / "host-warnings.json", self.inspector.warnings)
        save_json(self.artifacts / "device-lab-warnings.json", self.device_lab_warnings)
        save_json(
            self.artifacts / "verdict.json",
            {
                "all_checks_pass": all(self.checks.values()),
                "checks": self.checks,
                "session_id": self.session_id,
                "fixture_loads": fixture_loads,
                "simulator_calls": simulator_calls,
                "widths": self.width_summaries,
                "companion_downloads": [
                    str(path.relative_to(self.run_dir))
                    for path in (self.run_dir / "downloads").rglob("*")
                ],
                "engine_network_warnings": self.engine_network_lines(),
                "blocked_external_requests": (
                    self.deny_proxy.request_rows() if self.deny_proxy else []
                ),
            },
        )
        self.fail_on_engine_network()
        self.log("all live recovery assertions passed; starting cleanup")

    def remember_targets(self, name, rows):
        self.owned_targets[name].update(rows)

    def current_owned_rows(self, name):
        process = self.processes.get(name)
        if not process:
            return {}
        rows = process_rows()
        identity = self.process_identities.get(name)
        root = rows.get(process.pid)
        root_valid = same_process(root, identity)
        remembered = {
            pid: row
            for pid, row in rows.items()
            if pid in self.owned_targets[name]
            and same_process(row, self.owned_targets[name][pid])
        }
        if not root_valid and not remembered:
            return {}
        found = dict(remembered)
        if root_valid:
            found[process.pid] = root
        if root_valid or any(row["pgid"] == process.pid for row in remembered.values()):
            for pid, row in rows.items():
                if row["pgid"] == process.pid and not row["stat"].startswith("Z"):
                    found[pid] = row
        changed = True
        while changed:
            changed = False
            for pid, row in rows.items():
                if row["ppid"] in found and pid not in found and not row["stat"].startswith("Z"):
                    found[pid] = row
                    changed = True
        self.remember_targets(name, found)
        return found

    def snapshot_owned(self):
        snapshot = {}
        for name in ("app", "server"):
            rows = self.current_owned_rows(name)
            snapshot[name] = list(rows.values())
        save_json(self.artifacts / "processes-before-cleanup.json", snapshot)
        if self.lsof:
            listeners, raw = listener_rows(self.lsof)
            (self.artifacts / "logs" / "listeners-before-cleanup.log").write_text(raw)
            save_json(self.artifacts / "listeners-before-cleanup.json", listeners)
            owned_pids = {
                pid for targets in self.owned_targets.values() for pid in targets
            }
            self.owned_listener_ports.update(
                row["port"] for row in listeners if row["pid"] in owned_pids
            )

    def active_targets(self, name, pids=None):
        rows = process_rows()
        identities = self.owned_targets[name]
        selected = set(pids) if pids is not None else set(identities)
        return {
            pid
            for pid in selected
            if pid in rows and same_process(rows[pid], identities.get(pid))
        }

    def wait_for_exit(self, name, pids=None, timeout=10):
        deadline = time.monotonic() + timeout
        remaining = self.active_targets(name, pids)
        while remaining and time.monotonic() < deadline:
            time.sleep(0.2)
            remaining = self.active_targets(name, pids)
        return remaining

    def signal_owned(self, name, sig):
        process = self.processes.get(name)
        if not process:
            return
        rows = self.current_owned_rows(name)
        if not rows:
            return
        group_members = [
            row for row in rows.values() if row["pgid"] == process.pid
        ]
        if group_members:
            try:
                os.killpg(process.pid, sig)
            except ProcessLookupError:
                pass
        for pid, row in rows.items():
            if row["pgid"] == process.pid:
                continue
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass

    def close_companion_and_app(self):
        app = self.processes.get("app")
        if not app:
            return {}, {}
        disposal = {"attempted": False, "error": None}
        quit_result = {"attempted": False, "response": None, "error": None}
        if app.poll() is None:
            try:
                before = self.inspector.raw("tree", timeout=10)
                self.inspector.save_response("cleanup-before-disposal", before)
                if self.element(before, "plugin-device-lab-simulation"):
                    disposal["attempted"] = True
                    close_key = "side-tab-close-device-lab-simulation"
                    if self.element(before, close_key):
                        self.fresh_action(close_key, "click", "dispose-device-lab-panel")
                        self.wait_for(
                            lambda response: self.element(
                                response, "plugin-device-lab-simulation"
                            )
                            is None,
                            "companion-disposed",
                            timeout=15,
                            check_app=False,
                        )
            except Exception as error:
                disposal["error"] = str(error)
            try:
                quit_result["attempted"] = True
                response = self.inspector.raw("quit", {"confirm": True}, timeout=10)
                quit_result["response"] = response
                self.inspector.save_response("quit", response)
            except Exception as error:
                quit_result["error"] = str(error)
        save_json(self.artifacts / "disposal.json", disposal)
        save_json(self.artifacts / "quit.json", quit_result)

        remaining = self.wait_for_exit("app", {app.pid}, timeout=20)
        if remaining:
            self.signal_owned("app", signal.SIGTERM)
            remaining = self.wait_for_exit("app", timeout=10)
        else:
            # Plugin disposal closes companion stdin; match drive.js's 70 s watchdog.
            remaining = self.wait_for_exit("app", timeout=70)
        if remaining:
            self.signal_owned("app", signal.SIGTERM)
            remaining = self.wait_for_exit("app", timeout=10)
        if remaining:
            self.signal_owned("app", signal.SIGKILL)
            remaining = self.wait_for_exit("app", timeout=5)
        return disposal, {
            **quit_result,
            "remaining_after_cleanup": sorted(remaining),
        }

    def stop_server(self):
        process = self.processes.get("server")
        if not process:
            return set()
        if process.poll() is None:
            self.signal_owned("server", signal.SIGTERM)
        remaining = self.wait_for_exit("server", timeout=15)
        if remaining:
            self.signal_owned("server", signal.SIGKILL)
            remaining = self.wait_for_exit("server", timeout=5)
        return remaining

    def cleanup(self):
        errors = []
        disposal = {}
        quit_result = {}
        try:
            self.snapshot_owned()
        except Exception as error:
            errors.append("process snapshot: " + str(error))
        try:
            disposal, quit_result = self.close_companion_and_app()
        except Exception as error:
            errors.append("app cleanup: " + str(error))
            try:
                self.signal_owned("app", signal.SIGKILL)
            except Exception as signal_error:
                errors.append("app signal: " + str(signal_error))
        try:
            remaining_server = self.stop_server()
            if remaining_server:
                errors.append(f"server processes remain: {sorted(remaining_server)}")
        except Exception as error:
            errors.append("server cleanup: " + str(error))
        try:
            if self.fixture:
                self.fixture.close()
        except Exception as error:
            errors.append("fixture cleanup: " + str(error))
        try:
            if self.deny_proxy:
                self.deny_proxy.close()
        except Exception as error:
            errors.append("deny proxy cleanup: " + str(error))
        try:
            network_lines = self.engine_network_lines()
            if network_lines:
                errors.append("engine download or update-index read: " + " | ".join(network_lines))
        except Exception as error:
            errors.append("engine network check: " + str(error))
        engine_copy_removed = False
        remaining_app = set()
        try:
            remaining_app = self.active_targets("app")
            if remaining_app:
                errors.append(f"app/companion processes remain: {sorted(remaining_app)}")
        except Exception as error:
            errors.append("final process check: " + str(error))

        open_ports = []
        final_listeners = []
        scratch_processes = []
        try:
            if self.lsof:
                final_listeners, raw = listener_rows(self.lsof)
                (self.artifacts / "logs" / "listeners-after-cleanup.log").write_text(raw)
                save_json(self.artifacts / "listeners-after-cleanup.json", final_listeners)
                owned_pids = {
                    pid for targets in self.owned_targets.values() for pid in targets
                }
                scratch_listeners = [
                    row
                    for row in final_listeners
                    if row["pid"] in owned_pids or str(self.run_dir) in row["line"]
                ]
                if scratch_listeners:
                    errors.append(f"scratch listeners remain: {scratch_listeners}")
            flat_ports = {
                self.api_port,
                self.fixture.port if self.fixture else None,
                self.deny_proxy.port if self.deny_proxy else None,
            }
            flat_ports.update(self.owned_listener_ports)
            open_ports = sorted(
                port for port in flat_ports if port_is_open(port)
            )
            if open_ports:
                errors.append(f"scratch loopback ports still accept connections: {open_ports}")
            rows = process_rows()
            scratch_processes = [
                row
                for row in rows.values()
                if str(self.run_dir) in row.get("args", "")
                and not row.get("stat", "").startswith("Z")
            ]
            if scratch_processes:
                errors.append(f"scratch processes remain: {scratch_processes}")
        except Exception as error:
            errors.append("final cleanup check: " + str(error))
        try:
            root = self.engine_scratch_root
            expected = (
                self.run_dir / "profile" / "state" / "co.anomaly.opencode" / "browser-engine"
            )
            if root and root.exists() and not errors:
                if root != expected or root.is_symlink():
                    raise VerificationError(f"refusing to remove unexpected engine path: {root}")
                shutil.rmtree(root)
                engine_copy_removed = True
        except Exception as error:
            errors.append("engine copy cleanup: " + str(error))

        report = {
            "ok": not errors,
            "errors": errors,
            "disposal": disposal,
            "quit": quit_result,
            "remaining_app_targets": sorted(remaining_app),
            "open_ports": open_ports,
            "scratch_processes": scratch_processes,
            "engine_copy_removed": engine_copy_removed,
            "final_listeners": final_listeners,
        }
        save_json(self.artifacts / "cleanup.json", report)
        save_json(self.artifacts / "host-warnings.json", self.inspector.warnings)
        save_json(self.artifacts / "device-lab-warnings.json", self.device_lab_warnings)
        for stream in self.process_logs.values():
            stream.close()
        if errors:
            raise VerificationError("; ".join(errors))
        self.log("cleanup verified; no owned processes or scratch listeners remain")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description=(
            "Verify Device Lab emulation -> optional-iOS empty state -> emulation recovery "
            "in a real isolated headless Rune/OpenCode session."
        ),
        epilog="""Preconditions:
  Run from device-lab. Supply the OpenCode CLI with --opencode. Node, Playwright,
  and its Chromium shell must already be installed with: npm install && npm run setup
  A complete trusted OpenCode engine and matching CEF cache must already exist
  under the current user's engine root or --engine-root. The script copies them
  with cp -c (clonefile when supported) and fails before launch if they are unavailable;
  it never downloads an engine. Standard macOS ps, lsof, cp, and codesign are required.
  The signed app must support --live, --realtime, --inspect-socket, and
  --inspect-background. A scratch xcrun fake supplies empty Simulator inventory
  and rejects every command except read-only device, runtime, and device-type inventory.

What it runs:
  A loopback HTTP fixture and opencode serve --hostname 127.0.0.1 --port 0, a real
  Basic-auth API session, and the signed app with pristine production rune/ via
  --plugin-dir. This intentionally selects the legacy Process.Spawn development
  path; it is not the documented installation method. A scratch-HOME symlink
  resolves the unmodified plugin spawn command to the production companion. Ports
  and the scratch-only password are random.
  All six HTTP/HTTPS proxy variables point to a loopback deny proxy; only exact
  loopback hosts bypass it. Engine download or successful update-index log lines fail.
  DEVICE_LAB_RESULTS, DEVICE_LAB_DOWNLOADS, DEVICE_LAB_SIMULATOR_ID_FILE,
  DEVICE_LAB_XCRUN, and DEVICE_LAB_SIMCTL_LOG point into scratch. The nonexistent
  Simulator ID file keeps production configuration unread. The fake xcrun returns
  empty inventory and logs calls; any boot, creation, or other command fails the
  check. The test expects missing-default guidance and empty/setup controls without
  invoking setup or booting/focusing Apple Simulator.
  Inspector input/action/resize/snap/quit calls are used; no visible-window focus,
  fixture-only Rune mode, npm install/setup, or Simulator setup is used.

Exit codes:
  0  all UI, metric, PNG, geometry, warning, offline, source-integrity, and cleanup checks pass
  1  runtime, assertion, interruption, or cleanup failure
  2  command-line usage error (argparse)

Artifacts:
  A unique run directory is created under --scratch-root (or the system temp directory).
  The script-owned engine/CEF copy is removed after an otherwise clean cleanup and
  preserved for diagnosis after a failure. RPC trees, JSON evidence, logs, fixture
  requests, and emulation/ios-empty PNGs are preserved on pass and failure.
  The final marker is:
    HEADLESS_RECOVERY_OK <artifact-dir>
    HEADLESS_RECOVERY_FAILED <artifact-dir>: <reason> (stderr)
""",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--opencode", required=True, help="path to the OpenCode CLI")
    parser.add_argument("--app", default=DEFAULT_APP, help=f"signed app binary (default: {DEFAULT_APP})")
    parser.add_argument(
        "--engine-root",
        help="existing browser-engine directory (default: the current user's OpenCode engine root)",
    )
    parser.add_argument(
        "--scratch-root",
        help="existing or new parent directory for the unique preserved scratch run",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    base = Path(args.scratch_root).expanduser() if args.scratch_root else Path(tempfile.gettempdir())
    artifact_dir = base.resolve() / "device-lab-headless-recovery-unallocated" / "artifacts"
    verifier = None
    failures = []
    previous_signals = {}
    for name in ("SIGINT", "SIGTERM", "SIGHUP"):
        signum = getattr(signal, name, None)
        if signum is not None:
            previous_signals[signum] = signal.signal(signum, termination)
    try:
        try:
            base = base.resolve()
            base.mkdir(parents=True, exist_ok=True)
            run_dir = Path(
                tempfile.mkdtemp(prefix="device-lab-headless-recovery-", dir=base)
            )
            artifact_dir = run_dir / "artifacts"
            artifact_dir.mkdir()
            verifier = Verifier(args, run_dir, artifact_dir)
            verifier.run()
        except (Exception, KeyboardInterrupt) as error:
            failures.append("interrupted" if isinstance(error, KeyboardInterrupt) else str(error))
    finally:
        for signum in previous_signals:
            signal.signal(signum, signal.SIG_IGN)
        if verifier:
            try:
                verifier.cleanup()
            except (Exception, KeyboardInterrupt) as error:
                failures.append("cleanup: " + ("interrupted" if isinstance(error, KeyboardInterrupt) else str(error)))
        for signum, previous in previous_signals.items():
            signal.signal(signum, previous)

    password = verifier.password if verifier else ""
    authorization = verifier.authorization if verifier else ""
    clean_failures = []
    for failure in failures:
        reason = one_line(failure)
        if password:
            reason = reason.replace(password, "<redacted>")
        if authorization:
            reason = reason.replace(authorization, "<redacted>")
        clean_failures.append(reason)
    final = {
        "ok": not clean_failures,
        "artifact_dir": str(artifact_dir),
        "errors": clean_failures,
    }
    try:
        save_json(artifact_dir / "final-result.json", final)
    except Exception as error:
        if not clean_failures:
            clean_failures.append("could not write final result: " + one_line(error))
    if clean_failures:
        print(
            f"HEADLESS_RECOVERY_FAILED {artifact_dir}: {'; '.join(clean_failures)}",
            file=sys.stderr,
        )
        return 1
    print(f"HEADLESS_RECOVERY_OK {artifact_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
