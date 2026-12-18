"""Ручной запуск allow-listed lifecycle plugin с фиксацией результата."""

from __future__ import annotations

import json
import sys

import yaml
from fastapi.testclient import TestClient

from veha import lifecycle
from veha.viz.app import create_app


def test_manual_plugin_run_records_result_and_time(tmp_path):
    (tmp_path / "scripts").mkdir()
    (tmp_path / "scripts" / "cleanup.py").write_text(
        "import json\nfrom pathlib import Path\n"
        "Path('cleanup-ran.txt').write_text('done', encoding='utf-8')\n"
        "print(json.dumps({'status':'passed','summary':'clean','metrics':{}}))\n",
        encoding="utf-8")
    config = {"lifecycle_plugins": {"cleanup": {
        "label": "Cleanup", "kind": "command",
        "command": [sys.executable, "scripts/cleanup.py"], "cwd": ".",
        "stages": ["recovery"], "required": True, "timeout": 30,
    }}}
    (tmp_path / "atlas.yaml").write_text(yaml.safe_dump(config), encoding="utf-8")
    client = TestClient(create_app(tmp_path, readonly=False))
    response = client.post("/api/plugins/cleanup/run",
                           headers={"Host": "127.0.0.1:8770"})

    assert response.status_code == 200, response.text
    assert (tmp_path / "cleanup-ran.txt").read_text(encoding="utf-8") == "done"
    payload = response.json()
    assert payload["result"][0]["status"] == "passed"
    assert payload["plugins"][0]["last"]["status"] == "passed"
    assert payload["plugins"][0]["last"]["finishedAt"] > 0


def test_manual_plugin_run_is_forbidden_in_readonly(tmp_path):
    (tmp_path / "atlas.yaml").write_text("lifecycle_plugins: {}\n", encoding="utf-8")
    client = TestClient(create_app(tmp_path, readonly=True))
    response = client.post("/api/plugins/cleanup/run",
                           headers={"Host": "127.0.0.1:8770"})
    assert response.status_code in (403, 409)


def _writable_project(tmp_path):
    (tmp_path / "scripts").mkdir()
    (tmp_path / "scripts" / "cleanup.py").write_text(
        "import json\nfrom pathlib import Path\n"
        "Path('cleanup-ran.txt').write_text('done', encoding='utf-8')\n"
        "print(json.dumps({'status':'passed','summary':'clean','metrics':{}}))\n",
        encoding="utf-8")
    config = {"lifecycle_plugins": {"cleanup": {
        "label": "Cleanup", "kind": "command",
        "command": [sys.executable, "scripts/cleanup.py"], "cwd": ".",
        "stages": ["recovery"], "required": True, "timeout": 30,
    }}}
    (tmp_path / "atlas.yaml").write_text(yaml.safe_dump(config), encoding="utf-8")
    return create_app(tmp_path, readonly=False)


def test_manual_plugin_run_respects_maintenance_admission(tmp_path):
    app = _writable_project(tmp_path)
    app.state.veha.runner.set_maintenance(True)
    client = TestClient(app)

    response = client.post("/api/plugins/cleanup/run",
                           headers={"Host": "127.0.0.1:8770"})

    assert response.status_code == 409
    assert not (tmp_path / "cleanup-ran.txt").exists()


def test_manual_plugin_run_uses_shared_lifecycle_lock(tmp_path):
    app = _writable_project(tmp_path)
    lock = lifecycle.FileLock(lifecycle.state_dir(app.state.veha.cfg) / "runner.lock")
    assert lock.acquire()
    client = TestClient(app)
    try:
        response = client.post("/api/plugins/cleanup/run",
                               headers={"Host": "127.0.0.1:8770"})
    finally:
        lock.release()

    assert response.status_code == 409
    assert not (tmp_path / "cleanup-ran.txt").exists()
