"""Накопленное состояние карты, отделённое от снимка последнего прогона.

Allure-store хранит историю просмотра, а этот модуль — структуру системы. Частичный
прогон обновляет только увиденные тесты и их наблюдения. Полный прогон области
(``map_full`` + ``map_scope``) заменяет только её; соседняя область сохраняется.

Это производное состояние Вехи, а не артефакт partest-atlas: контракт агента не меняется.
"""

from __future__ import annotations

import json
import os
import tempfile
import time
from dataclasses import replace
from pathlib import Path
from typing import Any, Dict, Iterable, List

from partest_atlas.artifacts import Scope
from partest_atlas.collect import ui_flow as atlas_ui_flow

from veha import redact
from veha.config import Config, is_link
from veha.core import sources as core_sources
from veha.core.coverage import functional_summary

VERSION = 1
OBSERVED_KINDS = ("ui.flow", "db.effects", "bus.flow", "containers.logs")
_ID_FIELDS = ("nodeid", "variant", "table", "topic", "screen", "control", "action",
              "method", "path", "container", "phase", "scope")


def state_path(cfg: Config, scope: Scope) -> Path:
    return cfg.root / ".veha" / "map" / scope.system / scope.env / "state.json"


def _checked_path(root: Path, path: Path) -> tuple[Path, Path, tuple[str, ...]]:
    """Лексическая граница и все существующие родители — до read/mkdir/write.

    ``resolve`` здесь намеренно не первый шаг: он перешёл бы по ссылке наружу до проверки.
    Корень уже должен существовать; создаются только проверенные компоненты под ним.
    """
    root = Path(os.path.abspath(root))
    path = Path(os.path.abspath(path))
    try:
        rel = path.relative_to(root)
    except ValueError:
        raise ValueError("состояние карты: путь вне корня проекта") from None
    if not rel.parts or ".." in rel.parts:
        raise ValueError("состояние карты: путь вне корня проекта")
    if is_link(root) or not root.is_dir():
        raise ValueError("состояние карты: корень проекта не обычный каталог")
    current = root
    for part in rel.parts[:-1]:
        current = current / part
        if is_link(current):
            raise ValueError("состояние карты: ссылка в пути не принимается")
        if current.exists() and not current.is_dir():
            raise ValueError("состояние карты: родитель не является каталогом")
    if is_link(path):
        raise ValueError("состояние карты: ссылка в пути не принимается")
    return root, path, rel.parts


def _read(root: Path, path: Path) -> Dict[str, Any]:
    _, path, _ = _checked_path(root, path)
    if not path.exists():
        return {}
    if not path.is_file():
        raise ValueError("состояние карты: ожидался обычный файл")
    doc = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(doc, dict) or doc.get("version") != VERSION:
        raise ValueError("состояние карты: неизвестная версия")
    return doc


def _write(root: Path, path: Path, doc: Dict[str, Any]) -> None:
    root, path, parts = _checked_path(root, path)
    # Сначала проверены ВСЕ существующие компоненты. Только потом создаём отсутствующие,
    # по одному и строго под root: `.veha` или промежуточный junction не уведёт mkdir наружу.
    current = root
    for part in parts[:-1]:
        current = current / part
        if not current.exists():
            current.mkdir()
        if is_link(current) or not current.is_dir():
            raise ValueError("состояние карты: ссылка в пути не принимается")
    if is_link(path) or (path.exists() and not path.is_file()):
        raise ValueError("состояние карты: ожидался обычный файл")
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(doc, stream, ensure_ascii=False, indent=1)
        _checked_path(root, path)
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def _test_key(test: Dict[str, Any]) -> str:
    return core_sources.test_identity(test)


def _test_keys(test: Dict[str, Any], ambiguous_aliases: set[str] | None = None) -> set[str]:
    """Canonical identity и однозначный alias observations Atlas для partial merge."""
    keys = {_test_key(test)}
    atlas_variant = test.get("atlasVariant")
    if isinstance(atlas_variant, str) and atlas_variant \
            and atlas_variant not in (ambiguous_aliases or set()):
        keys.add(atlas_variant)
    return keys


def _ambiguous_atlas_aliases(tests: Iterable[Dict[str, Any]]) -> set[str]:
    """Lossy aliases, которые одновременно принадлежат разным canonical identity."""
    owners: Dict[str, set[str]] = {}
    for test in tests:
        alias = test.get("atlasVariant")
        if isinstance(alias, str) and alias:
            owners.setdefault(alias, set()).add(_test_key(test))
    return {alias for alias, identities in owners.items() if len(identities) > 1}


def _record_key(record: Dict[str, Any]) -> str:
    return json.dumps([record.get(k) for k in _ID_FIELDS], ensure_ascii=False, sort_keys=True)


def _merge_records(old: Iterable[Any], new: Iterable[Any]) -> List[dict]:
    out = {(_record_key(r) if isinstance(r, dict) else json.dumps(r, sort_keys=True)): r
           for r in old}
    for record in new:
        key = _record_key(record) if isinstance(record, dict) else json.dumps(record, sort_keys=True)
        out[key] = record
    return list(out.values())


def _merge_endpoint(old: Dict[str, Any], new: Dict[str, Any]) -> Dict[str, Any]:
    """Объединить проверки одного endpoint без повторов и потери прежних наблюдений."""
    old_executed = set(old.get("executed") or [])
    new_executed = set(new.get("executed") or [])
    expected = old_executed | new_executed | set(old.get("missing") or []) | set(new.get("missing") or [])
    executed = sorted(old_executed | new_executed)
    missing = sorted(expected - set(executed))
    out = dict(new)
    out["executed"] = executed
    out["missing"] = missing
    if new.get("status") == "exception":
        out["status"] = "exception"
        out["coverage"] = new.get("coverage")
    elif expected:
        out["coverage"] = round(100 * len(executed) / len(expected), 2)
        out["status"] = "full" if not missing else ("partial" if executed else "empty")
    else:
        out["coverage"] = None
        out["status"] = "unseen"
    old_calls, new_calls = old.get("calls"), new.get("calls")
    if isinstance(old_calls, (int, float)) and isinstance(new_calls, (int, float)):
        out["calls"] = old_calls + new_calls
    if old.get("timing") is not None or new.get("timing") is not None:
        out["timing"] = core_sources._merge_timing(old.get("timing"), new.get("timing"))
    depths = [value for value in (old.get("depth"), new.get("depth")) if isinstance(value, dict)]
    if depths:
        out["depth"] = {
            key: max((depth.get(key) or 0) for depth in depths)
            for key in ("cells", "status", "schema")
        } | {"values": None}
    out["kind"] = "exception" if out["status"] == "exception" else (
        "unseen" if not (isinstance(out.get("calls"), (int, float)) and out["calls"] > 0)
        else out["status"]
    )
    aliases = {}
    for alias in [*(old.get("aliases") or []), *(new.get("aliases") or [])]:
        if isinstance(alias, dict):
            aliases[json.dumps(alias, sort_keys=True, ensure_ascii=False)] = alias
    if aliases:
        out["aliases"] = list(aliases.values())
    old_runs = list(old.get("coverageRuns") or [])
    last_run = new.get("lastRun") or old.get("lastRun")
    run_id = (last_run or {}).get("id") if isinstance(last_run, dict) else None
    if run_id and run_id not in old_runs:
        old_runs.append(run_id)
    if old_runs:
        out["coverageRuns"] = old_runs
    if last_run:
        out["lastRun"] = last_run
    return out


def _coverage_summary(endpoints: List[Dict[str, Any]], current_extras: Dict[str, Any],
                      old_extras: Dict[str, Any], *, run_ids: set[str],
                      updated_at: float, full_api: bool) -> Dict[str, Any]:
    """Сводка накопленной карты; selected report сохраняется отдельным объектом."""
    rule = ((current_extras.get("meta") or {}).get("avgRule")
            or (old_extras.get("meta") or {}).get("avgRule") or 1)
    scored = [e for e in endpoints if rule != 2 or e.get("status") != "exception"]
    values = [float(e["coverage"]) for e in scored
              if isinstance(e.get("coverage"), (int, float))]
    avg = round(sum(values) / len(values), 2) if values else None
    missing: Dict[str, int] = {}
    for endpoint in endpoints:
        for case in endpoint.get("missing") or []:
            missing[case] = missing.get(case, 0) + 1
    missing_top = [{"tc": case, "count": count} for case, count in
                   sorted(missing.items(), key=lambda item: (-item[1], item[0]))]
    services: Dict[str, Dict[str, Any]] = {}
    for endpoint in endpoints:
        key = endpoint.get("serviceLabel") or endpoint.get("service") or "—"
        group = services.setdefault(key, {"key": key, "label": key, "totalEndpoints": 0,
                                          "full": 0, "partial": 0, "empty": 0, "calls": 0,
                                          "coverageValues": []})
        group["totalEndpoints"] += 1
        status = endpoint.get("status")
        if status in ("full", "partial", "empty"):
            group[status] += 1
        if isinstance(endpoint.get("calls"), (int, float)):
            group["calls"] += endpoint["calls"]
        if isinstance(endpoint.get("coverage"), (int, float)) and (rule != 2 or status != "exception"):
            group["coverageValues"].append(float(endpoint["coverage"]))
    service_rows = []
    for group in services.values():
        values_ = group.pop("coverageValues")
        group["avgCoverage"] = round(sum(values_) / len(values_), 2) if values_ else None
        service_rows.append(group)
    service_rows.sort(key=lambda row: row["label"])
    run_count = len(run_ids) or None
    extras = dict(old_extras or current_extras)
    extras["summary"] = {
        **functional_summary(endpoints, avg_rule=rule),
        "avg": avg, "endpoints": len(endpoints),
        "full": sum(e.get("status") == "full" for e in endpoints),
        "partial": sum(e.get("status") == "partial" for e in endpoints),
        "empty": sum(e.get("status") == "empty" for e in endpoints),
        "calls": sum(e.get("calls") for e in endpoints
                     if isinstance(e.get("calls"), (int, float))),
        "msAvg": None, "msP95": None, "msMax": None,
        "cumulative": True, "runCount": run_count, "updatedAt": updated_at,
        "fullBaseline": full_api,
    }
    extras["missingTop"] = missing_top
    extras["services"] = service_rows
    extras["runs"] = {}
    extras["selected"] = current_extras
    extras["runIds"] = sorted(run_ids)
    extras["meta"] = {**((old_extras or current_extras).get("meta") or {}),
                      "cumulative": True, "runCount": run_count, "updatedAt": updated_at,
                      "fullBaseline": full_api}
    return extras


def _current_artifact(doc: Dict[str, Any], kind: str, run_id: str, *, full: bool,
                      problems: List[str]) -> Dict[str, Any] | None:
    """Оставить наблюдения текущего прогона, не импортируя историю append-артефакта.

    Новый ``ui.flow`` перезаписывается целиком, а его записи несут ``nodeid/variant/run``.
    Пустой документ — наблюдение текущего прогона: затронутые тесты известны из Allure.
    Непустой полностью неразмеченный legacy partial ничего доказать не может: сохраняем
    прежнее состояние и показываем проблему. Для полной замены legacy остаётся совместимым.
    """
    key = core_sources.PAYLOAD_KEY[kind]
    records = list(doc.get(key) or [])
    if kind == "ui.flow":
        if not records:
            return doc
        if not any(isinstance(r, dict) and r.get("run") for r in records):
            if full:
                return doc
            problems.append(
                "ui.flow: частичный прогон не обновил накопленную карту: артефакт без "
                "меток run; сохранено прежнее состояние")
            return None
    if not run_id:
        return None
    filtered = [r for r in records if isinstance(r, dict)
                and isinstance(r.get("run"), dict)
                and r["run"].get("id") == run_id]
    if kind == "ui.flow":
        return {**doc, **atlas_ui_flow.build(filtered)}
    return {**doc, key: filtered}


def _merge_artifact(old: Dict[str, Any], new: Dict[str, Any], kind: str, full: bool,
                    new_keys: set[str] | None = None) -> Dict[str, Any]:
    if full:
        return new
    key = core_sources.PAYLOAD_KEY[kind]
    old_records = list(old.get(key) or [])
    if new_keys is not None:
        old_records = [r for r in old_records
                       if not isinstance(r, dict) or _test_key(r) not in new_keys]
    merged = _merge_records(old_records, new.get(key) or [])
    if kind == "ui.flow":
        # Статистика принадлежит формату Atlas и пересчитывается его же сборщиком.
        return {**new, **atlas_ui_flow.build(merged)}
    return {**new, key: merged}


def apply(sources: core_sources.Sources) -> core_sources.Sources:
    """Наложить сохранённую структуру; битый state виден в reportProblems."""
    scope = sources.artifacts.scope
    path = state_path(sources.cfg, scope)
    try:
        doc = _read(sources.cfg.root, path)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        sources.report_problems.append(
            f"накопленная карта не прочитана: {type(exc).__name__}; показаны текущие источники")
        return sources
    if not doc:
        return sources

    # State — внутренний файл, но его содержимое могло быть записано старой версией
    # без серверной границы redaction. Восстановление повторяет правила первичной загрузки:
    # Allure/coverage — структуры и текст, артефакты Atlas — текст без искажения ID.
    saved_allure = doc.get("allure") or {}
    allure = {
        "tests": list(redact.data(saved_allure.get("tests") or [])),
        # Ключи calls — endpoint ID, а не имена полей записи: `/token` не должен
        # превращать весь список вызовов в маску. Маскируем ключ как текст, записи — как данные.
        "calls": {redact.text(k): list(redact.data(v))
                  for k, v in (saved_allure.get("calls") or {}).items()},
        "attachments": set(redact.data(saved_allure.get("attachments") or [])),
    }
    cov_doc = redact.data(doc.get("coverage") or {})
    saved_rows = [e for e in cov_doc.get("endpoints") or [] if isinstance(e, dict)]
    templates = {e.get("path", "") for e in saved_rows}
    coverage: Dict[str, dict] = {}
    for row in saved_rows:
        path = core_sources.canonical_path(row.get("path", ""), templates)
        normalized = {**row, "path": path}
        key = core_sources.api_id(normalized.get("method", ""), path)
        coverage[key] = _merge_endpoint(coverage[key], normalized) if key in coverage else normalized
    docs = dict(sources.artifacts.docs)
    for kind, artifact in (doc.get("artifacts") or {}).items():
        if kind in OBSERVED_KINDS and isinstance(artifact, dict):
            docs[kind] = redact.strings(artifact, skip=core_sources.IDENTIFIER_KEYS)
    artifacts = replace(sources.artifacts, docs=docs)
    sources.report_problems.extend(
        redact.text(p) for p in (doc.get("problems") or []) if isinstance(p, str))
    return replace(sources, artifacts=artifacts, coverage=coverage,
                   coverage_extras=dict(cov_doc.get("extras") or {}), allure=allure)


def _final_attachments(tests: Iterable[dict]) -> List[str]:
    """Вложения только финального набора тестов, по реальному ``source`` Allure."""
    found = set()
    for test in tests:
        sources = test.get("attachments")
        if isinstance(sources, list):
            found.update(a for a in sources
                         if isinstance(a, str) and core_sources.is_allure_attachment(a))
    return sorted(found)


def update(cfg: Config, scope: Scope, suite: Any, *, run_id: str = "",
           coverage_fresh: bool = True) -> None:
    """Обновить state из только что завершённого опубликованного прогона.

    Атомарность между history и state не имитируется: вызывающая сторона показывает сбой
    записи. Повторное обновление того же прогона идемпотентно по ключам тестов и связей.
    ``run_id`` отделяет текущие наблюдения от истории в append-артефактах агента.
    ``coverage_fresh=False`` запрещает связывать лежащий с прошлого запуска coverage.json
    с новым run id: тесты и свежие наблюдения всё равно обновляются, покрытие сохраняется.
    """
    current = core_sources.load(cfg, scope)
    path = state_path(cfg, scope)
    old = _read(cfg.root, path)
    scope_name = str(getattr(suite, "map_scope", "") or "")
    full = bool(getattr(suite, "map_full", False))
    tests = list(current.allure.get("tests") or [])
    old_tests = list(((old.get("allure") or {}).get("tests")) or [])
    # В partial A один alias может выглядеть однозначным, пока не учтён сохранённый B.
    ambiguous_aliases = _ambiguous_atlas_aliases(old_tests + tests)
    new_keys = {key for test in tests
                for key in _test_keys(test, ambiguous_aliases=ambiguous_aliases)}
    touched_ambiguous = sorted(
        {test.get("atlasVariant") for test in tests} & ambiguous_aliases)

    if full:
        kept = [t for t in old_tests
                if (scope_name == "api" and t.get("isUi"))
                or (scope_name == "ui" and not t.get("isUi"))]
    else:
        kept = [t for t in old_tests if _test_key(t) not in new_keys]
    merged_tests = kept + tests

    old_calls = dict(((old.get("allure") or {}).get("calls")) or {})
    calls: Dict[str, List[dict]] = {}
    for eid, records in old_calls.items():
        if full:
            # Вызовы безопасно переувязываются по тестам: API full не трогает UI-only
            # наблюдения, а UI full заменяет вызовы только своих прежних UI-тестов.
            old_ui = {t.get("nodeid") for t in old_tests if t.get("isUi")}
            old_api = {t.get("nodeid") for t in old_tests if not t.get("isUi")}
            touched = old_ui if scope_name == "ui" else old_api
            records = [r for r in records if r.get("nodeid") not in touched]
        else:
            records = [r for r in records if _test_key(r) not in new_keys]
        if records:
            calls[eid] = list(records)
    for eid, records in (current.allure.get("calls") or {}).items():
        calls.setdefault(eid, []).extend(records)

    old_cov = list(((old.get("coverage") or {}).get("endpoints")) or [])
    old_extras = dict((old.get("coverage") or {}).get("extras") or {})
    observation = {"id": run_id, "suite": getattr(suite, "key", "")} if run_id else {}
    current_rows = [dict(e, id=e.get("id") or core_sources.api_id(
        e.get("method", ""), e.get("path", "")), lastRun=observation)
        for e in current.coverage.values()] if coverage_fresh else []
    if not coverage_fresh:
        endpoints = old_cov
        run_ids = set((old.get("coverage") or {}).get("runIds") or [])
    elif full and scope_name == "api":
        endpoints = current_rows
        run_ids = {run_id} if run_id else set()
    else:
        by_id = {e.get("id") or core_sources.api_id(e.get("method", ""), e.get("path", "")): e
                 for e in old_cov if isinstance(e, dict)}
        for endpoint in current_rows:
            eid = endpoint["id"]
            by_id[eid] = _merge_endpoint(by_id.get(eid) or {}, endpoint)
        endpoints = list(by_id.values())
        run_ids = set((old.get("coverage") or {}).get("runIds") or [])
        if run_id:
            run_ids.add(run_id)
    updated_at = time.time()
    coverage_updated_at = updated_at if coverage_fresh else float(
        (old_extras.get("summary") or {}).get("updatedAt") or old.get("updatedAt") or updated_at)
    extras = _coverage_summary(
        endpoints, dict(current.coverage_extras) if coverage_fresh else {},
        old_extras or dict(current.coverage_extras),
        run_ids=run_ids, updated_at=coverage_updated_at,
        full_api=bool((old_extras.get("summary") or {}).get("fullBaseline")
                      if not coverage_fresh else (full and scope_name == "api")))

    problems: List[str] = []
    if not full and touched_ambiguous:
        problems.append(
            f"Atlas: общий alias {', '.join(touched_ambiguous)} неоднозначен; прежние "
            "observations с этим alias сохранены, точная partial-замена не утверждается")
    artifacts: Dict[str, Any] = dict(old.get("artifacts") or {})
    for kind in OBSERVED_KINDS:
        if kind == "ui.flow" and scope_name == "api":
            continue
        if kind != "ui.flow" and scope_name == "ui":
            continue
        status = current.artifacts.statuses.get(kind)
        if status is None or not status.usable:
            continue
        doc = current.artifacts.doc(kind)
        new_keys_for_kind = None
        if kind != "containers.logs":
            doc = _current_artifact(doc, kind, run_id, full=full, problems=problems)
            if doc is None:
                continue
            new_keys_for_kind = new_keys
        artifacts[kind] = _merge_artifact(artifacts.get(kind) or {}, doc, kind, full,
                                          new_keys=new_keys_for_kind)

    doc = {
        "version": VERSION,
        "scope": scope.as_dict(),
        "updatedAt": updated_at,
        "suite": getattr(suite, "key", ""),
        "mapScope": scope_name,
        "mapFull": full,
        "allure": {"tests": merged_tests, "calls": calls,
                   "attachments": _final_attachments(merged_tests)},
        "coverage": {"endpoints": endpoints, "extras": extras, "runIds": sorted(run_ids)},
        "artifacts": artifacts,
        "problems": [redact.text(problem) for problem in problems],
    }
    _write(cfg.root, path, doc)
