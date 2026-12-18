"""Переносимый skill: реальные CLI-команды против локального HTTP-double."""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "skills" / "veha" / "scripts" / "veha_api.py"


class Handler(BaseHTTPRequestHandler):
    def _answer(self, document, status=200):
        raw = json.dumps(document, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        self.server.requests.append(("GET", self.path, self.headers.get("Authorization", "")))
        if self.path == "/api/agent":
            return self._answer({"capabilities": {"write": self.server.write},
                                 "server": {"readonly": not self.server.write}})
        if self.path.startswith("/api/agent/coverage"):
            return self._answer({"run": {"runKey": "r1"}, "coverage": {"summary": {}}})
        if self.path.startswith("/api/test-cases"):
            return self._answer({"total": 0, "items": [], "summary": {}, "truncated": False})
        if self.path.startswith("/api/tests"):
            return self._answer({"total": 0, "tests": [], "truncated": False})
        if self.path.startswith("/api/live/container/"):
            return self._answer({"lines": ["ok"]})
        return self._answer({"detail": {"code": "run_not_found", "message": "не найден"}}, 404)

    def do_POST(self):
        size = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(size) or b"{}")
        self.server.requests.append(("POST", self.path, body))
        self._answer({"accepted": True})

    def log_message(self, *args):
        return


@pytest.fixture
def server():
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    httpd.requests = []
    httpd.write = []
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield httpd
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def call(server, *args, auth=True, url=None):
    env = os.environ.copy()
    for key in list(env):
        if key.startswith("VEHA_"):
            env.pop(key)
    env["VEHA_URL"] = url or f"http://127.0.0.1:{server.server_port}"
    if auth:
        env["VEHA_USERNAME"] = "unit-user"
        env["VEHA_PASSWORD"] = "unit-password"
    return subprocess.run([sys.executable, str(SCRIPT), *args], env=env,
                          capture_output=True, text=True, check=False, timeout=10)


def test_status_command_uses_basic_auth_without_printing_it(server):
    result = call(server, "status")
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["server"]["readonly"] is True
    method, path, authorization = server.requests[0]
    assert (method, path) == ("GET", "/api/agent")
    assert authorization.startswith("Basic ")
    assert "unit-password" not in result.stdout + result.stderr


def test_read_commands_encode_run_filters_and_container(server):
    assert call(server, "coverage", "--run", "run with space").returncode == 0
    assert call(server, "cases", "--status", "issues", "--suite", "api").returncode == 0
    assert call(server, "tests", "--status", "failed", "--limit", "5", "--offset", "10").returncode == 0
    assert call(server, "live-log", "container/with slash", "--generation", "@legacy").returncode == 0
    paths = [row[1] for row in server.requests]
    assert "/api/agent/coverage?run=run+with+space" in paths
    assert "/api/test-cases?status=issues&suite=api&limit=50&offset=0" in paths
    assert "/api/tests?status=failed&limit=5&offset=10" in paths
    assert "/api/live/container/container%2Fwith%20slash/logs?tail=200&generation=%40legacy" in paths


def test_start_requires_capability_and_sends_only_allowlisted_suite(server):
    server.write = ["runner.start"]
    result = call(server, "start", "--suite", "smoke", "--yes")
    assert result.returncode == 0, result.stderr
    assert server.requests[-1] == ("POST", "/api/runner/start", {"suite": "smoke"})


def test_readonly_start_is_refused_before_post(server):
    result = call(server, "start", "--suite", "smoke", "--yes")
    assert result.returncode == 3
    assert "read-only" in result.stderr
    assert [row[0] for row in server.requests] == ["GET"]


def test_yes_is_mandatory_and_does_not_reach_server(server):
    result = call(server, "start", "--suite", "smoke")
    assert result.returncode == 2
    assert server.requests == []


def test_structured_404_is_concise(server):
    result = call(server, "node", "missing")
    assert result.returncode == 3
    assert "HTTP 404" in result.stderr and "не найден" in result.stderr
    assert "unit-password" not in result.stderr


def test_invalid_url_and_timeout_fail_without_traceback(server):
    bad_url = call(server, "status", url="http://user:password@127.0.0.1:8770")
    assert bad_url.returncode == 3 and "credentials" in bad_url.stderr
    assert "Traceback" not in bad_url.stderr
    env_timeout = os.environ.copy()
    env_timeout["VEHA_TIMEOUT"] = "not-a-number"
    # Прямая проверка обработчика конфигурации, без обращения к сети.
    result = subprocess.run([sys.executable, str(SCRIPT), "status"],
                            env={**env_timeout, "VEHA_URL": "http://127.0.0.1:1"},
                            capture_output=True, text=True, check=False, timeout=10)
    assert result.returncode == 3 and "VEHA_TIMEOUT" in result.stderr
    assert "Traceback" not in result.stderr


def test_skill_metadata_and_tls_boundary():
    text = (SCRIPT.parent.parent / "SKILL.md").read_text(encoding="utf-8")
    assert text.startswith("---\nname: veha\ndescription: ")
    assert "TLS verification не отключать" in text
    source = SCRIPT.read_text(encoding="utf-8")
    assert "CERT_NONE" not in source and "verify=False" not in source
    assert "shell=True" not in source
