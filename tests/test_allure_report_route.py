"""Read-only выдача опубликованного Allure, без traversal и битых ссылок."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from partest_atlas.artifacts import Scope
from partest_atlas.collect import history as atlas_history

from veha import allure_store
from veha.viz.app import create_app


def _publish(root: Path) -> str:
    (root / "atlas.yaml").write_text(
        "runner:\n  allure: {}\n  suites:\n    smoke:\n      args: [tests/smoke]\n",
        encoding="utf-8")
    raw = root / "input"
    raw.mkdir()

    def generate(_raw: Path, report: Path) -> None:
        (report / "index.html").write_text("<h1>published report</h1>", encoding="utf-8")

    result = allure_store.publish(root / ".veha" / "allure", system="default", env="default",
                                  suite="smoke", results=raw, generate=generate)
    path = Scope().path(root / "atlas", atlas_history.KIND)
    atlas_history.append(path, {
        "suite": "smoke", "status": "done", "complete": True,
        "startedAt": 1, "finishedAt": 2,
        "report": {"status": "published", "snapshot": result.run_id},
    }, scope=Scope())
    return result.run_id


def test_allure_route_serves_only_allowlisted_published_snapshots(tmp_path):
    run_id = _publish(tmp_path)
    store = tmp_path / ".veha" / "allure" / "default" / "default"
    for suite, snapshot in (("smoke", "run-unpublished"), ("other", "run-foreign")):
        report = store / suite / "runs" / snapshot
        report.mkdir(parents=True)
        (report / "index.html").write_text("not public", encoding="utf-8")
    client = TestClient(create_app(tmp_path))
    headers = {"Host": "127.0.0.1:8770"}

    response = client.get("/allure/smoke/latest/index.html", headers=headers)
    assert response.status_code == 200
    assert response.text == "<h1>published report</h1>"
    assert client.get(f"/allure/smoke/{run_id}/index.html", headers=headers).status_code == 200
    assert client.get("/allure/smoke/run-unpublished/index.html",
                      headers=headers).status_code == 404
    assert client.get("/allure/other/run-foreign/index.html", headers=headers).status_code == 404
    assert client.get("/allure/smoke/latest/..%2Fsecret.txt", headers=headers).status_code in (400, 404)


def test_allure_route_rejects_latest_link_outside_store(tmp_path):
    _publish(tmp_path)
    latest = tmp_path / ".veha" / "allure" / "default" / "default" / "smoke" / "latest"
    latest.unlink()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "index.html").write_text("secret", encoding="utf-8")
    try:
        os.symlink(outside, latest, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"ссылки в этом окружении недоступны: {exc}")
    client = TestClient(create_app(tmp_path))
    response = client.get("/allure/smoke/latest/index.html",
                          headers={"Host": "127.0.0.1:8770"})
    assert response.status_code in (400, 404)
    assert "secret" not in response.text
