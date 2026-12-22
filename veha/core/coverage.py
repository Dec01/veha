"""Three coverage dimensions, derived from observations rather than blended into one KPI."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, Iterable, List, Mapping, Optional

from veha.core.sources import api_id, norm_path


def _number(value: Any) -> Optional[float]:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _observed(row: Mapping[str, Any]) -> bool:
    status = row.get("status")
    calls = row.get("calls")
    if isinstance(calls, (int, float)) and not isinstance(calls, bool) and calls > 0:
        return True  # legacy merge could leave kind=unseen even with observed calls
    if status == "unseen":
        return False
    kind = row.get("kind")
    if isinstance(kind, str) and kind:
        return kind != "unseen"
    if isinstance(calls, (int, float)) and not isinstance(calls, bool):
        return status == "exception"
    # A legacy row without call count can prove observation only by an actual result;
    # an empty zero is not that result.
    return status not in ("empty", "unseen", None) and _number(row.get("coverage")) is not None


def _depth(endpoints: Iterable[Mapping[str, Any]]) -> Optional[dict]:
    cells = status = schema = 0
    for row in endpoints:
        if row.get("status") == "exception":
            continue
        depth = row.get("depth")
        if not isinstance(depth, Mapping):
            continue
        counts = [depth.get(key) for key in ("cells", "status", "schema")]
        if any(not isinstance(value, int) or isinstance(value, bool) or value < 0 for value in counts):
            continue
        cells += counts[0]
        status += counts[1]
        schema += counts[2]
    if not cells:
        return None
    return {
        "cells": cells,
        "status": status,
        "schema": schema,
        "values": None,
        "statusPct": round(status / cells * 100.0, 2),
        "schemaPct": round(schema / cells * 100.0, 2),
    }


def functional_summary(endpoints: List[Mapping[str, Any]], *, avg_rule: int = 2) -> dict:
    """Additive observation/depth fields shared by state and the three-dimension model."""
    total = len(endpoints)
    observed_rows = [row for row in endpoints if _observed(row)]
    assessed = [row for row in endpoints if avg_rule != 2 or row.get("status") != "exception"]
    methodology = [
        row["coverage"] for row in observed_rows
        if (avg_rule != 2 or row.get("status") != "exception")
        and isinstance(row.get("coverage"), (int, float)) and not isinstance(row.get("coverage"), bool)
    ]
    return {
        "observedOperations": len(observed_rows),
        "assessedOperations": len(assessed),
        "unknownOperations": total - len(observed_rows),
        "observedRatio": round(len(observed_rows) / total, 4) if total else None,
        "methodologyAvg": round(sum(methodology) / len(methodology), 2) if methodology else None,
        "depth": _depth(endpoints),
    }


def _contract_ids(graph: Mapping[str, Any]) -> set[str]:
    return {
        api_id(row.get("method"), row.get("path"))
        for row in graph.get("contractOperations") or []
        if not row.get("deprecated")
    }


def _functional(graph: Mapping[str, Any]) -> dict:
    summary = dict((graph.get("coverage") or {}).get("summary") or {})
    rule = ((graph.get("coverage") or {}).get("meta") or {}).get("avgRule") or 1
    rows = [
        {
            **(node.get("meta") or {}),
            "method": (node.get("meta") or {}).get("method"),
            "path": (node.get("meta") or {}).get("path"),
        }
        for node in graph.get("nodes") or [] if node.get("layer") == "api"
    ]
    all_operations = functional_summary(rows, avg_rule=rule)
    contract_ids = _contract_ids(graph)
    if contract_ids:
        current_rows = [row for row in rows if api_id(row.get("method"), row.get("path")) in contract_ids]
        legacy_rows = [row for row in rows if api_id(row.get("method"), row.get("path")) not in contract_ids]
        summary.update(functional_summary(current_rows, avg_rule=rule))
        observed = summary["observedOperations"]
        summary["operations"] = len(contract_ids)
        summary["unknownOperations"] = len(contract_ids) - observed
        summary["observedRatio"] = round(observed / len(contract_ids), 4)
        legacy = functional_summary(legacy_rows, avg_rule=rule)
        legacy["note"] = "снятые операции и 405 — история, не цель полного P1-набора"
    else:
        summary.update(all_operations)
        legacy = None
    summary["allOperations"] = all_operations
    summary["legacy"] = legacy
    ui_tests = (graph.get("meta") or {}).get("uiTests")
    return {
        "label": "Функциональное",
        "score": summary.get("methodologyAvg"),
        "observedRatio": (
            round(summary["observedRatio"] * 100.0, 2)
            if isinstance(summary.get("observedRatio"), (int, float)) else None
        ),
        "measured": summary.get("observedOperations", 0) > 0,
        "summary": summary,
        "ui": {
            "measured": bool(ui_tests),
            "observations": ui_tests or 0,
            "score": None,
            "note": "наблюдения есть; единый процент UI-методики не вычисляется",
        },
    }


def _requirements(graph: Mapping[str, Any]) -> dict:
    rows = list((graph.get("specs") or {}).get("requirements") or [])
    total = len(rows)
    confidence = {key: 0 for key in ("direct", "anchor", "table", "feature", "none")}
    linked = 0
    primary = 0
    for row in rows:
        how = row.get("how") if row.get("how") in confidence else "none"
        confidence[how] += 1
        if row.get("testCount"):
            linked += 1
            if how in ("direct", "anchor"):
                primary += 1
    return {
        "label": "Требования",
        "score": round(primary / total * 100.0, 2) if total else None,
        "observedRatio": round(linked / total * 100.0, 2) if total else None,
        "measured": total > 0,
        "total": total,
        "covered": primary,
        "linked": linked,
        "unknown": total - linked,
        "confidence": confidence,
        "note": "direct + anchor — основной KPI; table + feature — отдельная сила доказательства",
    }


def _load_key(row: Mapping[str, Any]) -> str:
    operation = row.get("operation") or {}
    method = str(operation.get("method") or "").upper()
    path = operation.get("canonicalPath") or operation.get("path") or ""
    return api_id(method, norm_path(str(path).replace("{}", "{id}")))


def _stamp(row: Mapping[str, Any]) -> float:
    run = row.get("run") or {}
    raw = run.get("finishedAt") or run.get("startedAt") or ""
    try:
        return datetime.fromisoformat(str(raw).replace("Z", "+00:00")).timestamp()
    except (ValueError, OverflowError):
        return 0.0


def _load(graph: Mapping[str, Any], profiles: Iterable[Mapping[str, Any]]) -> dict:
    operations: Dict[str, List[Mapping[str, Any]]] = {}
    history = sorted(
        (row for row in profiles if isinstance(row, Mapping) and row.get("evidence") == "measured"),
        key=_stamp,
    )
    for row in history:
        key = _load_key(row)
        if key:
            operations.setdefault(key, []).append(row)
    contract_ids = _contract_ids(graph)
    total = len(contract_ids) or sum(1 for node in graph.get("nodes") or [] if node.get("layer") == "api")
    measured = sum(1 for key, rows in operations.items()
                   if (not contract_ids or key in contract_ids) and any(
                       ((row.get("metrics") or {}).get("totalRequests") or 0) > 0 for row in rows
                   ))
    latest = []
    for key, rows in sorted(operations.items()):
        row = rows[-1]
        latest.append({
            "id": key,
            "operation": row.get("operation") or {},
            "profile": row.get("profile") or {},
            "run": row.get("run") or {},
            "metrics": row.get("metrics") or {},
            "events": row.get("events") or [],
            "historyCount": len(rows),
        })
    latest.sort(key=lambda row: _stamp(row), reverse=True)
    return {
        "label": "Нагрузка",
        "score": round(measured / total * 100.0, 2) if total and history else None,
        "observedRatio": round(measured / total * 100.0, 2) if total and history else None,
        "measured": bool(history),
        "totalOperations": total,
        "coveredOperations": measured,
        "unknownOperations": max(0, total - measured),
        "profiles": len(history),
        "operations": latest,
        "history": list(history[-100:]),
        "note": "процент операций с замером; пороги RPS/latency задаёт владелец стенда",
    }


def build_dimensions(graph: Mapping[str, Any], profiles: Iterable[Mapping[str, Any]] = ()) -> dict:
    """Return three independent KPIs and an overall status, never an artificial average."""
    functional = _functional(graph)
    requirements = _requirements(graph)
    load = _load(graph, profiles)
    dimensions = {"functional": functional, "requirements": requirements, "load": load}
    measured = [row for row in dimensions.values() if row["score"] is not None]
    complete = len(measured) == len(dimensions)
    worst = min(measured, key=lambda row: row["score"], default=None)
    return {
        **dimensions,
        "overall": {
            "status": "ready" if complete else "not_measured",
            "label": "три измерения доступны" if complete else "не все измерения доступны",
            "weakest": worst["label"] if worst and complete else None,
            "score": None,
        },
    }


__all__ = ["build_dimensions", "functional_summary"]
