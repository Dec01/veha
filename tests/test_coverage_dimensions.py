"""Three independent dimensions: reach, methodology, requirements and load."""

from __future__ import annotations

from veha.core.coverage import build_dimensions


def _node(path, *, status, kind, calls, coverage, depth=None):
    return {
        "layer": "api",
        "meta": {
            "method": "GET",
            "path": path,
            "status": status,
            "kind": kind,
            "calls": calls,
            "coverage": coverage,
            "depth": depth,
        },
    }


def _load(operation, *, total=100, run_id="run-1"):
    return {
        "operation": {
            "method": "GET",
            "path": operation,
            "canonicalPath": "/items/{}",
            "key": f"GET {operation}",
        },
        "profile": {"name": "steady", "type": "linear"},
        "run": {
            "id": run_id,
            "startedAt": "2026-12-21T10:00:00+00:00",
            "finishedAt": "2026-12-21T10:05:00+00:00",
            "status": "completed",
        },
        "metrics": {"totalRequests": total, "actualRps": 20.0, "latencyMs": {"p95": 50.0}},
        "events": [],
        "evidence": "measured",
    }


def _graph():
    return {
        "meta": {"uiTests": 480},
        "coverage": {"meta": {"avgRule": 2}},
        "specs": {
            "requirements": [
                {"how": "direct", "testCount": 1},
                {"how": "anchor", "testCount": 2},
                {"how": "table", "testCount": 1},
                {"how": "none", "testCount": 0},
            ]
        },
        "nodes": [
            _node(
                "/items/{id}",
                status="full",
                kind="full",
                calls=1,
                coverage=100.0,
                depth={"cells": 2, "status": 2, "schema": 1},
            ),
            _node("/unseen", status="empty", kind="unseen", calls=0, coverage=0.0),
            _node(
                "/empty",
                status="empty",
                kind="empty",
                calls=1,
                coverage=0.0,
                depth={"cells": 1, "status": 1, "schema": 0},
            ),
        ],
    }


def test_three_dimensions_keep_their_own_denominators_and_depth():
    dimensions = build_dimensions(_graph(), [_load("/items/{itemId}")])
    functional = dimensions["functional"]
    assert functional["score"] == 50.0
    assert functional["observedRatio"] == 66.67
    assert functional["summary"]["unknownOperations"] == 1
    assert functional["summary"]["depth"] == {
        "cells": 3,
        "status": 3,
        "schema": 1,
        "values": None,
        "statusPct": 100.0,
        "schemaPct": 33.33,
    }
    assert functional["ui"] == {
        "measured": True,
        "observations": 480,
        "score": None,
        "note": "наблюдения есть; единый процент UI-методики не вычисляется",
    }

    requirements = dimensions["requirements"]
    assert requirements["score"] == 50.0
    assert requirements["observedRatio"] == 75.0
    assert requirements["confidence"] == {
        "direct": 1,
        "anchor": 1,
        "table": 1,
        "feature": 0,
        "none": 1,
    }

    load = dimensions["load"]
    assert load["score"] == 33.33
    assert load["coveredOperations"] == 1
    assert load["unknownOperations"] == 2
    assert load["operations"][0]["operation"]["key"] == "GET /items/{itemId}"
    assert dimensions["overall"] == {
        "status": "ready",
        "label": "три измерения доступны",
        "weakest": "Нагрузка",
        "score": None,
    }


def test_missing_load_is_not_a_zero_and_overall_is_not_measured():
    dimensions = build_dimensions(_graph(), [])
    assert dimensions["load"]["score"] is None
    assert dimensions["load"]["measured"] is False
    assert dimensions["overall"]["status"] == "not_measured"
    assert dimensions["overall"]["score"] is None


def test_an_empty_load_measurement_does_not_cover_an_operation():
    dimensions = build_dimensions(_graph(), [_load("/items/{itemId}", total=0)])
    assert dimensions["load"]["coveredOperations"] == 0
    assert dimensions["load"]["score"] == 0.0  # a real measurement with no covered operations


def test_current_contract_is_primary_and_legacy_has_its_own_slice():
    graph = _graph()
    graph["contractOperations"] = [
        {"method": "GET", "path": "/items/{id}"},
        {"method": "GET", "path": "/empty"},
    ]
    graph["nodes"][0]["meta"]["kind"] = "unseen"
    graph["nodes"][0]["meta"]["calls"] = 267  # inconsistent legacy merge still observed

    dimensions = build_dimensions(graph, [_load("/items/{itemId}")])

    functional = dimensions["functional"]
    assert functional["score"] == 50.0
    assert functional["observedRatio"] == 100.0
    assert functional["summary"]["operations"] == 2
    assert functional["summary"]["unknownOperations"] == 0
    assert functional["summary"]["allOperations"]["observedRatio"] == 0.6667
    assert functional["summary"]["legacy"]["note"].startswith("снятые операции")
    assert dimensions["load"]["score"] == 50.0
