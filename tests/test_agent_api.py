"""Публичный read-first контракт для агентов: компактность, пагинация и границы."""

from __future__ import annotations

import json
from urllib.parse import quote

from tests.conftest import make_client


def test_discovery_is_compact_self_describing_and_readonly(client, demo_root):
    response = client.get("/api/agent")
    assert response.status_code == 200
    body = response.json()
    assert body["schemaVersion"] == 1
    assert body["server"]["name"] == "veha" and body["server"]["readonly"] is True
    assert body["scope"]["chosen"] is True
    assert body["state"]["nodes"] > 100 and body["state"]["edges"] > 0
    assert body["state"]["run"]["total"] == 605
    assert body["state"]["runner"]["available"] is True
    assert body["capabilities"]["write"] == []
    assert "graph" in body["capabilities"]["read"]
    assert all(value.startswith("/api/") for value in body["links"].values())
    serialized = json.dumps(body, ensure_ascii=False)
    assert str(demo_root) not in serialized
    assert '"args"' not in serialized and "GITLAB_TOKEN" not in serialized


def test_discovery_lists_only_existing_write_capabilities_when_writable(small_root):
    client = make_client(small_root, readonly=False)
    body = client.get("/api/agent").json()
    assert body["server"]["readonly"] is False
    assert "runner.start" in body["capabilities"]["write"]
    assert "plugins.settings" in body["capabilities"]["write"]
    assert "shell" not in body["capabilities"]["write"]


def test_agent_runs_and_coverage_keep_selected_scope(client):
    runs = client.get("/api/agent/runs").json()
    assert runs["total"] == len(runs["runs"])
    assert runs["selected"]["total"] == 605
    if runs["runs"]:
        assert runs["selected"]["runKey"] == runs["runs"][-1]["snapshot"]
    assert all("path" not in row and "raw" not in row for row in runs["runs"])

    coverage = client.get("/api/agent/coverage").json()
    assert coverage["run"]["total"] == 605
    assert coverage["coverage"]["summary"]["avg"] == 66.05
    assert coverage["coverage"]["partialRun"] is False
    assert coverage["coverage"]["services"]


def test_agent_coverage_unknown_run_has_structured_404(client):
    response = client.get("/api/agent/coverage", params={"run": "missing"})
    assert response.status_code == 404
    detail = response.json()["detail"]
    assert detail["code"] == "run_not_found"
    assert "не найден" in detail["message"]


def test_agent_sources_have_no_filesystem_paths(client, demo_root):
    body = client.get("/api/agent/sources").json()
    assert body["scopeChosen"] is True
    assert body["config"] == {"exists": True, "valid": True}
    assert body["artifacts"]
    assert all(set(row) == {"kind", "state", "collectedAt", "problems"}
               for row in body["artifacts"])
    assert str(demo_root) not in json.dumps(body, ensure_ascii=False)


def test_agent_live_keeps_one_generation_and_relative_log_links(client):
    body = client.get("/api/agent/live").json()
    assert body["generation"]
    assert body["containers"]["enabled"] is True
    assert body["containers"]["total"] == 11
    assert body["mrs"]["opened"] == 3 and body["mrs"]["merged"] == 7
    for row in body["containers"]["containers"]:
        assert row["logs"].startswith("/api/live/container/")
        assert f"generation={quote(body['generation'], safe='')}" in row["logs"]


def test_tests_offset_limit_and_truncated_are_explicit(client):
    first = client.get("/api/tests", params={"status": "failed", "limit": 5}).json()
    second = client.get("/api/tests", params={"status": "failed", "limit": 5, "offset": 5}).json()
    assert first["total"] == second["total"] == 24
    assert len(first["tests"]) == len(second["tests"]) == 5
    assert first["offset"] == 0 and second["offset"] == 5
    assert first["limit"] == second["limit"] == 5
    assert first["truncated"] is True and second["truncated"] is True
    assert first["tests"] != second["tests"]
    beyond = client.get("/api/tests", params={"limit": 5, "offset": 9999}).json()
    assert beyond["tests"] == [] and beyond["truncated"] is False
