#!/usr/bin/env python3
"""Read-only клиент Вехи. Только stdlib; адрес и доступы — через окружение."""

from __future__ import annotations

import argparse
import base64
import json
import os
import ssl
import sys
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen


class VehaError(RuntimeError):
    """Ожидаемая ошибка конфигурации, транспорта или ответа."""


def _base_url() -> str:
    raw = (os.getenv("VEHA_URL") or "").strip().rstrip("/")
    if not raw:
        raise VehaError("Задайте VEHA_URL, например http://127.0.0.1:8770")
    parts = urlsplit(raw)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise VehaError("VEHA_URL должен быть абсолютным HTTP(S) URL")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise VehaError("VEHA_URL не должен содержать credentials, query или fragment")
    return raw


def _context() -> ssl.SSLContext:
    bundle = (os.getenv("VEHA_CA_BUNDLE") or "").strip()
    return ssl.create_default_context(cafile=bundle or None)


def _headers() -> dict[str, str]:
    headers = {"Accept": "application/json", "User-Agent": "veha-readonly-skill/1"}
    token = (os.getenv("VEHA_TOKEN") or "").strip()
    username = os.getenv("VEHA_USERNAME") or ""
    password = os.getenv("VEHA_PASSWORD") or ""
    if token and (username or password):
        raise VehaError("Используйте либо VEHA_TOKEN, либо VEHA_USERNAME/VEHA_PASSWORD")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    elif username or password:
        if not username or not password:
            raise VehaError("Для Basic Auth задайте и VEHA_USERNAME, и VEHA_PASSWORD")
        encoded = base64.b64encode(f"{username}:{password}".encode()).decode("ascii")
        headers["Authorization"] = f"Basic {encoded}"
    return headers


def _query(values: dict[str, Any]) -> str:
    clean = {key: value for key, value in values.items() if value not in (None, "")}
    return ("?" + urlencode(clean)) if clean else ""


def _request(path: str, *, method: str = "GET", body: dict | None = None) -> Any:
    if not path.startswith("/api/"):
        raise VehaError("Разрешены только запросы к /api/")
    try:
        wait = float(os.getenv("VEHA_TIMEOUT") or "30")
    except ValueError:
        raise VehaError("VEHA_TIMEOUT должен быть числом секунд") from None
    if not 0 < wait <= 300:
        raise VehaError("VEHA_TIMEOUT должен быть в диапазоне (0, 300]")
    headers = _headers()
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = Request(_base_url() + path, headers=headers, method=method, data=data)
    try:
        with urlopen(request, timeout=wait, context=_context()) as response:
            return json.loads(response.read().decode("utf-8"))
    except HTTPError as exc:
        try:
            document = json.loads(exc.read().decode("utf-8"))
            detail = document.get("detail", document)
            if isinstance(detail, dict):
                message = detail.get("message") or detail.get("code") or str(detail)
            else:
                message = str(detail)
        except (ValueError, UnicodeDecodeError):
            message = "ответ без JSON-подробности"
        hints = {401: "проверьте credentials через окружение",
                 403: "доступ запрещён сервером или proxy",
                 404: "проверьте run, nodeid, container или версию сервера",
                 409: "сервер занят, в maintenance или read-only"}
        hint = f"; {hints[exc.code]}" if exc.code in hints else ""
        raise VehaError(f"HTTP {exc.code}: {message}{hint}") from None
    except (URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise VehaError(f"Веха недоступна: {type(reason).__name__}") from None
    except ValueError as exc:
        raise VehaError(f"Некорректный JSON ответа: {type(exc).__name__}") from None


def get(path: str) -> Any:
    return _request(path)


def _post_allowed(path: str, capability: str, body: dict | None = None) -> Any:
    discovery = get("/api/agent")
    allowed = (discovery.get("capabilities") or {}).get("write") or []
    if capability not in allowed:
        raise VehaError(f"{capability} недоступен: сервер read-only или операция закрыта")
    return _request(path, method="POST", body=body)


def _tests(args) -> Any:
    query = _query({"status": args.status, "q": args.q, "limit": args.limit,
                    "offset": args.offset, "run": args.run})
    return get("/api/tests" + query)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read-only API Вехи")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status", help="discovery, состояние и capabilities")
    commands.add_parser("runs", help="сохранённые прогоны и выбранный")
    coverage = commands.add_parser("coverage", help="покрытие выбранного прогона")
    coverage.add_argument("--run", default="")
    commands.add_parser("sources", help="состояние источников без локальных путей")
    commands.add_parser("live", help="контейнеры, ссылки на логи и MR")
    tests = commands.add_parser("tests", help="тесты с пагинацией")
    tests.add_argument("--status", default="")
    tests.add_argument("--q", default="")
    tests.add_argument("--limit", type=int, default=50)
    tests.add_argument("--offset", type=int, default=0)
    tests.add_argument("--run", default="")
    cases = commands.add_parser("cases", help="последние состояния тест-кейсов")
    cases.add_argument("--status", default="")
    cases.add_argument("--q", default="")
    cases.add_argument("--suite", default="")
    cases.add_argument("--limit", type=int, default=50)
    cases.add_argument("--offset", type=int, default=0)
    test = commands.add_parser("test", help="карточка одного теста")
    test.add_argument("--nodeid", required=True)
    test.add_argument("--run", default="")
    node = commands.add_parser("node", help="узел и его входящие/исходящие связи")
    node.add_argument("id")
    log = commands.add_parser("live-log", help="хвост лога контейнера")
    log.add_argument("id")
    log.add_argument("--tail", type=int, default=200)
    log.add_argument("--generation", default="")
    start = commands.add_parser("start", help="запустить allow-listed suite; требует --yes")
    start.add_argument("--suite", required=True)
    start.add_argument("--yes", action="store_true", required=True,
                       help="подтвердить запуск на стенде")
    rerun = commands.add_parser("rerun", help="перезапустить один тест; требует --yes")
    rerun.add_argument("--nodeid", required=True)
    rerun.add_argument("--yes", action="store_true", required=True,
                       help="подтвердить запуск на стенде")
    stop = commands.add_parser("stop", help="остановить текущий прогон; требует --yes")
    stop.add_argument("--yes", action="store_true", required=True,
                      help="подтвердить остановку")
    args = parser.parse_args(argv)
    try:
        if args.command == "status":
            result = get("/api/agent")
        elif args.command == "runs":
            result = get("/api/agent/runs")
        elif args.command == "coverage":
            result = get("/api/agent/coverage" + _query({"run": args.run}))
        elif args.command == "sources":
            result = get("/api/agent/sources")
        elif args.command == "live":
            result = get("/api/agent/live")
        elif args.command == "cases":
            if args.limit < 1 or args.offset < 0:
                raise VehaError("--limit должен быть ≥1, --offset ≥0")
            result = get("/api/test-cases" + _query({
                "status": args.status, "q": args.q, "suite": args.suite,
                "limit": args.limit, "offset": args.offset}))
        elif args.command == "tests":
            if args.limit < 1 or args.offset < 0:
                raise VehaError("--limit должен быть ≥1, --offset ≥0")
            result = _tests(args)
        elif args.command == "test":
            result = get("/api/test" + _query({"nodeid": args.nodeid, "run": args.run}))
        elif args.command == "node":
            result = get("/api/node/" + quote(args.id, safe=""))
        elif args.command == "live-log":
            result = get("/api/live/container/" + quote(args.id, safe="") + "/logs"
                         + _query({"tail": args.tail, "generation": args.generation}))
        elif args.command == "start":
            result = _post_allowed("/api/runner/start", "runner.start", {"suite": args.suite})
        elif args.command == "rerun":
            result = _post_allowed("/api/rerun", "runner.rerun", {"nodeid": args.nodeid})
        else:
            result = _post_allowed("/api/runner/stop", "runner.stop")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except VehaError as exc:
        print(f"veha: {exc}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
