"""Последнее состояние тест-кейса по прогонам, а не просто последний прогон."""

from veha.viz.cases import catalog


def test_cases_api_reads_current_raw_and_opens_detail(client):
    response = client.get("/api/test-cases", params={"limit": 2000})
    assert response.status_code == 200
    payload = response.json()
    assert payload["summary"]["total"] > 0
    assert payload["summary"]["issues"] > 0
    assert all(case["runKey"] == "__current__" for case in payload["items"])

    issues = client.get("/api/test-cases", params={"status": "issues", "limit": 5}).json()
    assert 0 < len(issues["items"]) <= 5
    assert all(case["status"] in {"failed", "broken"} for case in issues["items"])
    case = issues["items"][0]
    detail = client.get("/api/test", params={"file": case["file"], "run": case["runKey"]})
    assert detail.status_code == 200
    assert detail.json()["test"]["nodeid"] == case["nodeid"]


def _test(name, status, start, *, variant=""):
    return {
        "name": name, "nodeid": f"tests/test_demo.py::{name}", "variant": variant,
        "status": status, "start": start, "file": f"{name}-{start}.json",
        "feature": "Demo", "attachments": [],
    }


def test_catalog_keeps_latest_state_per_test_not_per_run():
    old = {"suite": "api", "label": "API", "snapshot": "old", "startedAt": 1}
    new = {"suite": "smoke", "label": "Smoke", "snapshot": "new", "startedAt": 2}
    result = catalog([
        (old, [_test("flaky", "failed", 1000), _test("stable", "passed", 1001)]),
        (new, [_test("flaky", "passed", 2000)]),
    ])

    assert result["summary"] == {
        "total": 2, "issues": 0, "passed": 2, "failed": 0, "broken": 0,
        "skipped": 0, "runCount": 2, "latestObservation": 2000000,
    }
    by_name = {case["name"]: case for case in result["items"]}
    assert by_name["flaky"]["status"] == "passed"
    assert by_name["flaky"]["runKey"] == "new"
    assert by_name["stable"]["runKey"] == "old"


def test_current_rerun_replaces_status_and_filters_latest_issues():
    saved = {"suite": "api", "label": "API", "snapshot": "saved", "startedAt": 1}
    current = {"suite": "current", "suiteLabel": "Ручной перезапуск",
               "snapshot": "__current__"}
    result = catalog([
        (saved, [_test("flaky", "passed", 1000), _test("broken", "passed", 1001)]),
        (current, [_test("flaky", "failed", 3000)]),
    ], status="issues")

    assert result["summary"]["issues"] == 1
    assert result["total"] == 1
    assert result["items"][0]["name"] == "flaky"
    assert result["items"][0]["runKey"] == "__current__"
    assert result["items"][0]["suiteLabel"] == "Ручной перезапуск"


def test_catalog_filters_after_merging_and_paginates():
    run = {"suite": "api", "label": "API", "snapshot": "run", "startedAt": 1}
    result = catalog([(run, [_test("alpha", "failed", 1000),
                             _test("beta", "failed", 1001)])], q="alpha", limit=1)

    assert result["summary"]["issues"] == 2
    assert result["total"] == 1
    assert len(result["items"]) == 1
    assert result["truncated"] is False
