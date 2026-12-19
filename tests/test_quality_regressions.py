"""Регрессии живого аудита 2026-12: идентичность, агрегаты и provenance."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
from partest_atlas.artifacts import Scope

from veha.config import Config
from veha.core import graph, map_state, sources

REPO = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")


def test_api_id_ignores_placeholder_names_and_canonicalizes_invalid_ids():
    assert sources.api_id("GET", "/api/v1/splits/{splitId}") == \
        sources.api_id("GET", "/api/v1/splits/{id}")
    templates = ["/api/v1/splits/{splitId}", "/api/v1/splits/save", "/api/v1/users/{id}"]
    assert sources.canonical_path("/api/v1/splits/not-a-number", templates) == \
        "/api/v1/splits/{id}"
    assert sources.canonical_path("/api/v1/splits/save", templates) == "/api/v1/splits/save"
    assert sources.canonical_path("/api/v1/splits/package/abc/region/1.5", [
        "/api/v1/splits/package/{splitPackageId}/region/{regionId}",
    ]) == "/api/v1/splits/package/{id}/region/{id}"


def test_load_coverage_merges_aliases_instead_of_overwriting(tmp_path):
    path = tmp_path / "coverage.json"
    path.write_text(json.dumps({
        "endpoints": [
            {"method": "GET", "path": "/api/v1/users/{id}", "serviceLabel": "Users",
             "executed": ["RequestDefault"], "missing": ["RequestPermissions"],
             "coverage": 50, "status": "partial", "calls": 1,
             "timing": {"n": 1, "msAvg": 10, "msP95": 11, "msMin": 5, "msMax": 20,
                        "byType": {"RequestDefault": {"n": 1, "msAvg": 10}}}},
            {"method": "GET", "path": "/api/v1/users/{userId}", "serviceLabel": "Users",
             "executed": ["RequestPermissions"], "missing": ["RequestDefault"],
             "coverage": 50, "status": "partial", "calls": 2,
             "timing": {"n": 2, "msAvg": 20, "msP95": 22, "msMin": 6, "msMax": 30,
                        "byType": {"RequestDefault": {"n": 2, "msAvg": 20}}}},
        ],
    }), encoding="utf-8")

    rows, _, _ = sources.load_coverage(path)

    assert list(rows) == ["api:GET /api/v1/users/{id}"]
    row = rows["api:GET /api/v1/users/{id}"]
    assert row["executed"] == ["RequestDefault", "RequestPermissions"]
    assert row["missing"] == []
    assert row["coverage"] == 100 and row["status"] == "full" and row["calls"] == 3
    assert row["timing"]["n"] == 3 and row["timing"]["msAvg"] == 16.667
    assert row["timing"]["msMin"] == 5 and row["timing"]["msMax"] == 30
    assert "msP95" not in row["timing"]
    assert row["timing"]["byType"]["RequestDefault"]["n"] == 3


def test_graph_merges_observed_invalid_id_into_template(tmp_path):
    (tmp_path / "coverage.json").write_text(json.dumps({
        "endpoints": [{"method": "GET", "path": "/api/v1/users/{id}",
                       "serviceLabel": "Users", "executed": ["RequestDefault"],
                       "missing": ["RequestPermissions"], "coverage": 50,
                       "status": "partial", "calls": 1}],
    }), encoding="utf-8")
    (tmp_path / "allure-results").mkdir()
    (tmp_path / "allure-results" / "a-result.json").write_text(json.dumps({
        "name": "invalid id", "fullName": "tests.test_users#test_invalid_id",
        "status": "passed",
        "steps": [{"name": "HTTP GET /api/v1/users/not-a-number", "status": "passed"}],
    }), encoding="utf-8")

    document = graph.build(sources.load(Config(root=tmp_path, raw={}), Scope()))
    nodes = [n for n in document["nodes"] if n["kind"] == "endpoint"]

    assert len(nodes) == 1
    assert nodes[0]["id"] == "api:GET /api/v1/users/{id}"
    assert nodes[0]["meta"]["service"] == "Users"
    assert nodes[0]["meta"]["observed"][0]["test"] == "invalid id"


def test_saved_aliases_are_migrated_when_map_state_is_read(tmp_path):
    cfg = Config(root=tmp_path, raw={})
    state = map_state.state_path(cfg, Scope())
    state.parent.mkdir(parents=True)
    state.write_text(json.dumps({
        "version": 1,
        "coverage": {"endpoints": [
            {"id": "api:GET /api/v1/splits/{splitId}", "method": "GET",
             "path": "/api/v1/splits/{splitId}", "executed": ["RequestDefault"],
             "missing": ["RequestPermissions"], "coverage": 50, "status": "partial"},
            {"id": "api:GET /api/v1/splits/{id}", "method": "GET",
             "path": "/api/v1/splits/{id}", "executed": ["RequestPermissions"],
             "missing": ["RequestDefault"], "coverage": 50, "status": "partial"},
        ], "extras": {}},
    }), encoding="utf-8")

    loaded = map_state.apply(sources.load(cfg, Scope()))

    assert list(loaded.coverage) == ["api:GET /api/v1/splits/{id}"]
    row = loaded.coverage["api:GET /api/v1/splits/{id}"]
    assert row["coverage"] == 100 and row["status"] == "full" and row["missing"] == []


@pytest.mark.skipif(NODE is None, reason="нет node — JS-агрегат не исполнить")
def test_services_use_the_same_nodes_as_endpoints(tmp_path):
    source = (REPO / "veha" / "viz" / "static" / "dashboard.js").read_text(encoding="utf-8")
    start = source.index("  function serviceCoverage(graph)")
    end = source.index("  function attention(graph)", start)
    graph_data = {"nodes": [{
        "layer": "api", "meta": {"service": "Regions", "coverage": 50,
                                 "status": "partial", "calls": 1},
    }]}
    data = tmp_path / "graph.json"
    data.write_text(json.dumps(graph_data), encoding="utf-8")
    script = tmp_path / "services.js"
    script.write_text(
        "window = {vehaApi: null};\n" + source[start:end]
        + "\nconst g = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8'));"
        + "process.stdout.write(JSON.stringify(serviceCoverage(g)));\n",
        encoding="utf-8",
    )
    run = subprocess.run([NODE, str(script), str(data)], capture_output=True, text=True, timeout=30)

    assert run.returncode == 0, run.stderr
    row = json.loads(run.stdout)[0]
    assert row["service"] == "Regions" and row["avgCoverage"] == 50
    assert row["totalEndpoints"] == 1 and row["calls"] == 1 and row["partial"] == 1


def test_collector_failure_is_visible_instead_of_false_no_errors(tmp_path):
    diagnostics = tmp_path / ".veha" / "collector-diagnostics.json"
    diagnostics.parent.mkdir()
    diagnostics.write_text(json.dumps({
        "version": 1,
        "collectors": {"specs.requirements": {
            "state": "error", "message": "проверьте наличие DOCX из раздела specs",
        }},
    }), encoding="utf-8")

    loaded = sources.load_artifacts(Config(root=tmp_path, raw={}), Scope())
    status = loaded.statuses["specs.requirements"]

    assert status.state == "broken"
    assert status.problems == ["проверьте наличие DOCX из раздела specs"]


def test_unmarked_run_history_is_not_zero_runs():
    dock = (REPO / "veha" / "viz" / "static" / "dock.js").read_text(encoding="utf-8")
    dashboard = (REPO / "veha" / "viz" / "static" / "dashboard.js").read_text(encoding="utf-8")

    assert "s.runCount == null" in dock and "история не размечена" in dock
    assert "summary.runCount == null" in dashboard and "история не размечена" in dashboard
    assert "window.vehaDashboard.serviceCoverage(g)" in dock


def test_home_reset_uses_existing_expanded_set_and_back_stays_left():
    dock = (REPO / "veha" / "viz" / "static" / "dock.js").read_text(encoding="utf-8")
    index = (REPO / "veha" / "viz" / "static" / "index.html").read_text(encoding="utf-8")
    assert "\n  RS.collapsed.clear();" not in dock
    assert "RS.expanded.clear();" in dock
    assert index.index('id="dock-back"') < index.index('id="dock-tabs"')
    assert 'id="dock-back" disabled' in index
    assert "back.disabled = !trail.length" in dock


@pytest.mark.skipif(NODE is None, reason="нет node — stacked trend не исполнить")
def test_dashboard_trend_contains_all_statuses_and_periods(tmp_path):
    source = (REPO / "veha" / "viz" / "static" / "dashboard.js").read_text(encoding="utf-8")
    script = tmp_path / "trend.js"
    script.write_text(
        "window = globalThis; global.document = {querySelector: () => null};\n"
        + source
        + "\nconst now = Date.now() / 1000;"
        + "const html = vehaDashboard.runTrend({savedRuns: [{key:'a',suite:'api',"
        + "startedAt:now,total:10,passed:5,failed:2,broken:1,skipped:2}],"
        + "}, true);"
        + "for (const part of ['st-passed','st-failed','st-broken','st-skipped',"
        + "'data-trend-days=\"7\"','data-trend-days=\"30\"','data-trend-days=\"all\"'])"
        + "  if (!html.includes(part)) throw new Error('missing '+part);"
        + "if (html.includes('NaN')) throw new Error('NaN in trend');"
        + "process.stdout.write('ok');",
        encoding="utf-8",
    )
    run = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert run.returncode == 0, run.stderr
    assert run.stdout.strip() == "ok"
