"""Компактный read-first API для агентов поверх уже разрешённых данных Вехи.

Модуль не открывает новых источников и не принимает команд, путей или env. Он только
отбирает поля существующих read-моделей и формирует относительные ссылки на них.
"""

from __future__ import annotations

from pathlib import Path
from urllib.parse import quote

from veha import __version__, redact

SCHEMA_VERSION = 1
_RUN_FIELDS = ("runKey", "suite", "suiteLabel", "startedAt", "total", "passed",
               "failed", "broken", "skipped", "wallMs", "sumMs", "reportStatus")
_SAVED_FIELDS = ("snapshot", "suite", "suiteLabel", "label", "startedAt", "total",
                 "passed", "failed", "broken", "skipped", "mapScope", "mapFull",
                 "reportStatus")


def _pick(document: dict, fields: tuple[str, ...]) -> dict:
    return {key: document[key] for key in fields if document.get(key) is not None}


def _run(graph: dict) -> dict | None:
    run = graph.get("run") or {}
    return _pick(run, _RUN_FIELDS) or None


def _map_scope(graph: dict) -> str:
    run = graph.get("run") or {}
    selected = (run.get("runKey") or run.get("key") or run.get("snapshot"))
    saved = next((row for row in graph.get("savedRuns") or []
                  if (row.get("snapshot") or row.get("key")) == selected), {})
    return run.get("mapScope") or saved.get("mapScope") or ""


def _coverage(graph: dict) -> dict:
    coverage = graph.get("coverage") or {}
    return {
        "summary": coverage.get("summary") or {},
        "services": coverage.get("services") or [],
        "missingTop": coverage.get("missingTop") or [],
        "dimensions": graph.get("dimensions") or {},
        "partialRun": bool((graph.get("meta") or {}).get("partialRun")),
        "partialReasons": (graph.get("meta") or {}).get("partialReasons") or [],
        "mapScope": _map_scope(graph),
    }


def _runner(server) -> dict:
    try:
        status = server.runner_status()
    except RuntimeError:
        return {"available": False}
    return {"available": True, "busy": bool(status.get("busy")),
            "maintenance": bool(status.get("maintenance")),
            "status": status.get("status") or ""}


def _live_summary(containers: dict, mrs: dict) -> dict:
    return {
        "containers": _pick(containers, ("enabled", "total", "down", "restarting",
                                        "at", "generation")),
        "mrs": _pick(mrs, ("enabled", "opened", "merged", "unchecked", "at", "generation")),
    }


def discovery(server) -> dict:
    graph = server.graph()
    artifacts = graph.get("artifacts") or {}
    scope = artifacts.get("scope") or {}
    containers = server.live.containers()
    generation = containers.get("generation") or ""
    mrs = server.live.merge_requests(generation=generation)
    readonly = bool(server.readonly)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "server": {"name": "veha", "version": __version__, "readonly": readonly},
        "scope": {"system": scope.get("system") or "", "env": scope.get("env") or "",
                  "chosen": bool(artifacts.get("scopeChosen"))},
        "state": {
            "nodes": (graph.get("meta") or {}).get("nodes"),
            "edges": (graph.get("meta") or {}).get("edges"),
            "requirements": (graph.get("meta") or {}).get("requirements"),
            "run": _run(graph),
            "coverage": _coverage(graph),
            "runner": _runner(server),
            "live": _live_summary(containers, mrs),
        },
        "capabilities": {
            "read": ["graph", "runs", "run", "coverage", "sources", "live",
                     "node", "test-cases", "tests", "test", "attachment", "logs", "runner", "plugins"],
            "write": [] if readonly else [
                "runner.start", "runner.stop", "runner.clean", "runner.rerun",
                "runner.maintenance", "live.mr.mark", "plugins.settings",
            ],
        },
        "links": {
            "self": "/api/agent",
            "graph": "/api/graph",
            "runs": "/api/agent/runs",
            "coverage": "/api/agent/coverage",
            "sources": "/api/agent/sources",
            "live": "/api/agent/live",
            "testCases": "/api/test-cases",
            "tests": "/api/tests",
            "runner": "/api/runner/status",
            "suites": "/api/runner/suites",
            "plugins": "/api/plugins",
        },
        "constraints": [
            "Изменяющие операции доступны только на сервере с --allow-run.",
            "Произвольные argv, shell, пути, pytest -k и регистрация плагинов не принимаются.",
            "Для stop и любых запусков требуется явное намерение человека.",
        ],
    }


def runs(server) -> dict:
    graph = server.graph()
    rows = [_pick(row, _SAVED_FIELDS) for row in graph.get("savedRuns") or []]
    return {"total": len(rows), "runs": rows, "selected": _run(graph)}


def coverage(server, snapshot: str = "") -> dict:
    graph = server.graph(snapshot=snapshot)
    return {"run": _run(graph), "coverage": _coverage(graph)}


def _safe_text(server, value) -> str:
    text = redact.text(value)
    root = str(server.root)
    home = str(Path.home())
    for path, marker in ((root, "<каталог данных>"), (home, "<домашний каталог>")):
        if path and len(path) > 3:
            text = text.replace(path, marker).replace(path.replace("\\", "/"), marker)
    return text


def sources(server) -> dict:
    graph = server.graph()
    artifacts = graph.get("artifacts") or {}
    config = {"exists": server.cfg.exists, "error": server.cfg.error}
    rows = []
    for item in artifacts.get("artifacts") or []:
        rows.append({
            "kind": item.get("kind"),
            "state": item.get("state"),
            "collectedAt": item.get("collectedAt"),
            "problems": [_safe_text(server, problem) for problem in item.get("problems") or []],
        })
    return {"scope": artifacts.get("scope") or {},
            "scopeChosen": bool(artifacts.get("scopeChosen")),
            "config": {"exists": bool(config.get("exists")),
                       "valid": not bool(config.get("error"))},
            "artifacts": rows}


def live(server) -> dict:
    containers = server.live.containers()
    generation = containers.get("generation") or ""
    mrs = server.live.merge_requests(generation=generation)
    rows = []
    for item in containers.get("containers") or []:
        row = _pick(item, ("id", "name", "state", "status", "up", "down",
                           "restarting", "uptime", "key"))
        row["logs"] = (f"/api/live/container/{quote(str(item.get('id') or ''), safe='')}"
                       f"/logs?generation={quote(generation, safe='')}")
        rows.append(row)
    return {
        "generation": generation,
        "containers": {**_pick(containers, ("enabled", "total", "down", "restarting", "at")),
                       "containers": rows},
        "mrs": {**_pick(mrs, ("enabled", "opened", "merged", "unchecked", "at")),
                "mrs": [_pick(row, ("iid", "title", "state", "author", "url", "branch",
                                    "updated", "merged", "check", "checkNote"))
                        for row in mrs.get("mrs") or []]},
    }
