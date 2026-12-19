"""Реестр тест-кейсов: последнее наблюдение каждого variant по всем доступным raw."""

from __future__ import annotations

from typing import Any, Dict, Iterable, List, Tuple

from veha.core.sources import test_identity


_BAD = {"failed", "broken"}
_RANK = {"failed": 0, "broken": 1, "skipped": 2, "passed": 3}


def _milliseconds(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return 0
    return int(value if value >= 1e12 else value * 1000)


def _case(entry: dict, test: dict, observed: int) -> dict:
    attachments = test.get("attachments") or []
    case = {
        "id": test_identity(test),
        "name": test.get("name") or test.get("nodeid") or "тест без имени",
        "nodeid": test.get("nodeid") or "",
        "variant": test.get("variant") or "",
        "status": test.get("status") or "unknown",
        "suite": entry.get("suite") or "",
        "suiteLabel": entry.get("suiteLabel") or entry.get("label") or entry.get("suite") or "",
        "allureSuite": test.get("suite") or "",
        "runKey": entry.get("snapshot") or entry.get("key") or "",
        "observedAt": observed,
        "ms": test.get("ms") or 0,
        "feature": test.get("feature") or "",
        "story": test.get("story") or "",
        "epic": test.get("epic") or "",
        "parentSuite": test.get("parentSuite") or "",
        "tags": test.get("tags") or "",
        "params": test.get("params") or [],
        "isUi": bool(test.get("isUi")),
        "attachmentCount": len(attachments),
        "file": test.get("file") or "",
    }
    if test.get("error"):
        case["error"] = test["error"]
    return case


def catalog(payloads: Iterable[Tuple[dict, List[dict]]], *, q: str = "", status: str = "",
            suite: str = "", offset: int = 0, limit: int = 200) -> Dict[str, Any]:
    """Свести последние состояния и применить фильтры уже к ним, а не к отдельным runs."""
    latest: Dict[str, Tuple[Tuple[int, int], dict]] = {}
    run_count = 0
    for sequence, (entry, tests) in enumerate(payloads):
        run_count += 1
        run_started = _milliseconds(entry.get("startedAt"))
        for test in tests:
            if not isinstance(test, dict):
                continue
            key = test_identity(test)
            if not key:
                continue
            observed = _milliseconds(test.get("start")) or run_started
            order = (observed, sequence)
            if key in latest and order <= latest[key][0]:
                continue
            latest[key] = (order, _case(entry, test, observed))

    cases = [item[1] for item in latest.values()]
    cases.sort(key=lambda case: (_RANK.get(case["status"], 4), -case["observedAt"],
                                 str(case["name"]).lower(), case["id"]))
    summary = {
        "total": len(cases),
        "issues": sum(case["status"] in _BAD for case in cases),
        "passed": sum(case["status"] == "passed" for case in cases),
        "failed": sum(case["status"] == "failed" for case in cases),
        "broken": sum(case["status"] == "broken" for case in cases),
        "skipped": sum(case["status"] == "skipped" for case in cases),
        "runCount": run_count,
        "latestObservation": max((case["observedAt"] for case in cases), default=0),
    }
    suites = sorted({(case["suite"], case["suiteLabel"]) for case in cases}, key=lambda x: x[1])
    low = (q or "").strip().lower()
    rows = [case for case in cases if (not suite or case["suite"] == suite)
            and (not status or (case["status"] in _BAD if status == "issues"
                                else case["status"] == status))
            and (not low or low in " ".join(str(case.get(key) or "") for key in
                 ("name", "nodeid", "feature", "parentSuite", "suiteLabel")).lower())]
    offset = max(0, int(offset))
    limit = max(1, min(int(limit), 2000))
    items = rows[offset:offset + limit]
    return {
        "summary": summary,
        "suites": [{"key": key, "label": label} for key, label in suites],
        "total": len(rows),
        "offset": offset,
        "limit": limit,
        "truncated": offset + len(items) < len(rows),
        "items": items,
    }
