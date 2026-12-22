"""Вебморда «Вехи»: FastAPI отдаёт `/api/*` и статику, сцена рисуется в браузере.

Приложение собирается фабрикой :func:`create_app` над конкретным корнем данных, а не
читает его из окружения при импорте: так один процесс поднимает несколько наборов, а
проверки — свои, не трогая окружение.

Ни одного исходящего запроса: ни шрифтов, ни библиотек, ни телеметрии. Вебморда обязана
работать на машине без интернета, и это проверяется тестами (`tests/test_no_egress.py`).

Защита. Сервер слушает только loopback, но этого мало: страница любого сайта в том же
браузере может слать запросы на `127.0.0.1` (CSRF), а сайт с подменой DNS — читать
ответы (DNS rebinding). Поэтому:

* `Host` — только `127.0.0.1:<порт>`, `localhost:<порт>` и то, что явно разрешено
  (`veha serve --allowed-host`, `VEHA_ALLOWED_HOSTS`): адрес, под которым сервер виден
  из-за проброса порта или обратного прокси;
* изменяющие методы — только с того же источника (`Origin`, иначе `Referer`, если есть);
* тело изменяющего запроса — только `application/json` (своя проверка и
  `strict_content_type` fastapi): форма с чужой страницы не обходит CORS;
* CSP, `X-Frame-Options`, `nosniff` на каждом ответе;
* всё, что меняет состояние или запускает процессы, закрыто режимом просмотра.

Аутентификации нет — это известный пробел (`docs/architecture.md §4.6`).
"""

from __future__ import annotations

import json
import re
import subprocess
from contextlib import asynccontextmanager
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from partest_atlas.artifacts import Scope
from partest_atlas.collect import history as atlas_history
from pydantic import BaseModel, ConfigDict

from veha import __version__, allure_runner, allure_store, lifecycle, redact
from veha import config as veha_config
from veha import runner as veha_runner
from veha.core import graph as core_graph
from veha.core import map_state
from veha.core import sources as core_sources
from veha.viz import agent as agent_api
from veha.viz import assets
from veha.viz import cases as case_registry
from veha.viz.chain import ChainManager
from veha.viz.live import Live, LiveGenerationError

STATIC = Path(__file__).resolve().parent / "static"
DEFAULT_PORT = 8770
#: Сколько ждать перезапуска одного кейса, секунд. По истечении убивается всё дерево.
RERUN_TIMEOUT = 600

# Тяжёлое, что нужно только карточке узла: она и так ходит в /api/node/{id}.
_NODE_HEAVY = ("observed", "failedTests")

_SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}

#: Ничего inline: ни скриптов, ни обработчиков, ни стилей в разметке. Стиль из
#: собираемой строками разметки задаётся `data-css="…"` и ставится через CSSOM
#: (`static/api.js`) — так та же страница работает и под CSP сайта со снимком.
CSP = ("default-src 'self'; script-src 'self'; style-src 'self'; "
       "img-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; "
       "base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
SECURITY_HEADERS = {
    "Content-Security-Policy": CSP,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
}


class MrCheck(BaseModel):
    iid: int
    status: str = "checked"     # checked | todo | skip
    note: str = ""
    generation: str = ""        # поколение очереди, к которой относится отметка


class RunRequest(BaseModel):
    # Только набор из `runner.suites` и привязка к МР. Произвольных аргументов pytest
    # здесь нет и не будет: `-p`, `-c`, `--rootdir` из запроса — это выполнение кода.
    # Лишнее поле — ошибка, а не тихий пропуск: клиент должен узнать, что его не слушают.
    model_config = ConfigDict(extra="forbid")

    suite: str
    mr: Optional[int] = None    # прогон в счёт проверки merge request


class RerunRequest(BaseModel):
    nodeid: str


class ChainRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    suites: List[str]


class MaintenanceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool


class PluginSettingsRequest(BaseModel):
    """Только enabled и заранее объявленные settings; argv и путей здесь нет."""
    model_config = ConfigDict(extra="forbid")

    enabled: Optional[bool] = None
    settings: Optional[Dict[str, Any]] = None


class Server:
    """Состояние одного поднятого набора: конфигурация, область, кэш графа."""

    def __init__(self, root: Path, scope: Optional[Scope] = None, readonly: bool = True):
        self.root = Path(root).resolve()
        self.requested_scope = scope
        self.readonly = readonly
        self.cfg = veha_config.load(self.root)
        self.live = Live(self.cfg)
        self.runner = veha_runner.Runner(self.cfg)
        self.chain = ChainManager(self)
        self._graph: Optional[dict] = None
        self.last_sources: Optional[core_sources.Sources] = None
        # Карточки и вложения не перечитывают весь raw заново: saved неизменяем,
        # а current кэшируется по именам, размерам и mtime его result-файлов.
        self._run_allure_cache: Dict[str, Any] = {}
        self._lock = threading.Lock()
        self.rerun_lock = threading.Lock()
        # Прогон набора и перезапуск кейса ходят на один стенд и пишут в одну область:
        # одновременно их запускать нельзя. Проверка «занято ли» и запуск — под одним
        # замком, иначе два запроса проскочили бы между проверкой и стартом.
        self.exec_lock = threading.Lock()
        self._rerun_proc: Any = None
        # Регистрация процесса перезапуска и остановка сервера — под одним замком с
        # флагом: иначе процесс, запущенный в момент остановки, ускользнул бы.
        self._proc_lock = threading.Lock()
        self.closing = False
        # Чем кончилась последняя запись прогона в историю (`_remember_run`): окно
        # раннера показывает пропуск и сбой. `None` — с запуска сервера не писали.
        self.history_write: Optional[dict] = None

    def remember_rerun(self, proc: Any) -> None:
        """Запомнить процесс перезапуска. Если сервер уже останавливается — убить сразу."""
        with self._proc_lock:
            if proc is not None and self.closing:
                late = proc
            else:
                self._rerun_proc = proc
                late = None
        if late is not None:
            veha_runner.kill_tree(late)

    def runner_status(self) -> dict:
        """Rerun занят уже с admission, ещё до регистрации его процесса."""
        status = self.runner.status()
        if self.rerun_lock.locked():
            status["busy"] = True
        chain = self.chain.status()
        if chain:
            status["chain"] = chain
            if chain.get("status") in ("running", "stopping"):
                status["busy"] = True
        return status

    def shutdown(self) -> None:
        """Сервер останавливается — вместе с ним всё, что он запустил.

        Иначе после Ctrl+C прогон продолжал бы гонять общий стенд без хозяина: ни
        остановить его из вебморды, ни узнать, что он идёт, было бы уже нельзя.
        Повторный вызов безвреден.
        """
        with self._proc_lock:
            self.closing = True
            proc = self._rerun_proc
        self.chain.shutdown()
        self.runner.close()
        if proc is not None and proc.poll() is None:
            veha_runner.kill_tree(proc)

    @property
    def allure_dir(self) -> Optional[Path]:
        """Каталог результатов Allure — из конфигурации (`reports.allure`), не из корня."""
        return self.cfg.allure_dir

    def require_allure_dir(self, snapshot: str = "") -> Path:
        """Raw-каталог выбранного прогона либо текущий ``reports.allure``."""
        entry, path = self.selected_run(snapshot)
        if path is not None:
            return path
        if snapshot or entry is not None:
            raise HTTPException(404, "сохранённый прогон не найден или уже удалён")
        d = self.allure_dir
        if d is None:
            raise HTTPException(404, "путь к результатам Allure в atlas.yaml негоден "
                                     "(reports.allure)")
        return d

    def sources(self) -> core_sources.Sources:
        return map_state.apply(core_sources.load(self.cfg, self.requested_scope))

    def _store(self) -> Optional[Path]:
        raw = self.cfg.section("runner").get("allure")
        if not isinstance(raw, dict):
            return None
        value = raw.get("store", allure_runner.DEFAULT_STORE)
        if not isinstance(value, str) or not value:
            return None
        path = self.cfg.path(value)
        return path if path is not None and self.cfg.inside_root(path) else None

    def saved_runs(self) -> List[dict]:
        self.graph_structure()
        store = self._store()
        if store is None or self.last_sources is None:
            return []
        scope = self.last_sources.artifacts.scope
        history = self.last_sources.artifacts.payload(atlas_history.KIND)
        return allure_store.saved_runs(store, system=scope.system, env=scope.env,
                                       history=history)

    def test_cases(self, *, q: str = "", status: str = "", suite: str = "",
                   offset: int = 0, limit: int = 200, snapshot: str = "") -> dict:
        """Последнее состояние каждого variant по saved runs и текущему raw."""
        runs = self.saved_runs()
        if snapshot and snapshot != "__current__":
            runs = [entry for entry in runs if entry["snapshot"] == snapshot]
            if not runs:
                raise HTTPException(404, "сохранённый прогон не найден или уже удалён")
        payloads = []
        if snapshot != "__current__":
            for entry in runs:
                raw = self.require_allure_dir(entry["snapshot"])
                loaded = self.run_allure(entry["snapshot"], raw=raw)
                payloads.append((entry, loaded["tests"]))
        if not snapshot or snapshot == "__current__":
            current = self.allure_dir
            if current is not None and current.is_dir():
                loaded = self.run_allure(raw=current)
                latest_start = max((test.get("start") or 0 for test in loaded["tests"]), default=0)
                matching = next((entry for entry in reversed(runs)
                                 if float(entry.get("startedAt") or 0) - 60 <= latest_start
                                 <= float(entry.get("finishedAt") or entry.get("startedAt") or 0) + 60),
                                None)
                label = ("Текущие результаты · " + matching["label"] if matching
                         else "Текущие результаты · ручной или незавершённый raw")
                payloads.append(({"snapshot": "__current__", "suite": "current",
                                  "suiteLabel": label}, loaded["tests"]))
        return case_registry.catalog(payloads, q=q, status=status, suite=suite,
                                     offset=offset, limit=limit)

    def allure_report_file(self, suite: str, snapshot: str, relative: str) -> Path:
        """Опубликованный HTML/ресурс Allure, только latest или существующий run id."""
        self.graph_structure()
        store = self._store()
        if store is None or self.last_sources is None:
            raise HTTPException(404, "хранилище Allure не настроено")
        scope = self.last_sources.artifacts.scope
        if suite not in {item.key for item in veha_runner.suites(self.cfg)}:
            raise HTTPException(404, "набор Allure не зарегистрирован")
        published = [item for item in self.saved_runs() if item["suite"] == suite]
        published_ids = {item["snapshot"] for item in published}
        if not published or (snapshot != "latest" and snapshot not in published_ids):
            raise HTTPException(404, "опубликованный отчёт Allure не найден или уже удалён")
        base = store / scope.system / scope.env / suite
        if snapshot == "latest":
            report = base / "latest"
        else:
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", snapshot):
                raise HTTPException(400, "недопустимый snapshot")
            report = base / "runs" / snapshot
        if not report.is_dir():
            raise HTTPException(404, "отчёт Allure не найден или уже удалён")
        root = report.resolve()
        store_root = store.resolve()
        if root != store_root and store_root not in root.parents:
            raise HTTPException(400, "отчёт ведёт за пределы хранилища Allure")
        if snapshot == "latest" and root not in {
                (base / "runs" / item).resolve() for item in published_ids}:
            raise HTTPException(400, "latest не указывает на опубликованный снимок")
        target = (root / (relative or "index.html")).resolve()
        if target != root and root not in target.parents:
            raise HTTPException(400, "недопустимый путь отчёта")
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            raise HTTPException(404, "файл отчёта не найден")
        return target

    def selected_run(self, snapshot: str = "") -> tuple:
        if snapshot == "__current__":
            path = self.allure_dir
            if path is None or not path.is_dir():
                raise HTTPException(404, "текущий каталог Allure не найден")
            return {"snapshot": "__current__", "suite": "current",
                    "label": "Текущие результаты / ручной перезапуск"}, path
        runs = self.saved_runs()
        if snapshot:
            entry = next((item for item in runs if item["snapshot"] == snapshot), None)
            if entry is None:
                raise HTTPException(404, "сохранённый прогон не найден или уже удалён")
        else:
            entry = runs[-1] if runs else None
        if entry is None:
            return None, None
        store = self._store()
        assert store is not None
        scope = self.last_sources.artifacts.scope
        _, path = allure_store.raw_snapshot(
            store, system=scope.system, env=scope.env,
            history=self.last_sources.artifacts.payload(atlas_history.KIND),
            snapshot=entry["snapshot"])
        if path is None:
            raise HTTPException(404, "сохранённый прогон не найден или уже удалён")
        return entry, path

    @staticmethod
    def _allure_signature(path: Path) -> tuple:
        """Смена current raw без полного разбора; saved raw неизменяем и подписи не требует."""
        try:
            return tuple((p.name, stat.st_mtime_ns, stat.st_size)
                         for p in sorted(path.glob("*result.json"))
                         for stat in (p.lstat(),))
        except OSError:
            return ()

    def run_allure(self, snapshot: str = "", raw: Optional[Path] = None) -> Dict[str, Any]:
        """Разбор выбранного raw; ``raw`` фиксирует уже разрешённый каталог запроса."""
        entry, path = (None, raw) if raw is not None else self.selected_run(snapshot)
        saved = raw is None and entry is not None and path is not None
        if not saved and path is None:
            if snapshot or entry is not None:
                raise HTTPException(404, "сохранённый прогон не найден или уже удалён")
            path = self.require_allure_dir()
        signature = None if saved else self._allure_signature(path)
        key = str(path)
        cached = self._run_allure_cache.get(key)
        if cached is None or cached[0] != signature:
            markers = list(self.cfg.section("tests").get("ui_markers") or [])
            loaded = core_sources.load_allure(path, markers)
            cached = (signature, loaded)
            self._run_allure_cache[key] = cached
        return cached[1]

    def attachment_allowed(self, source: str, snapshot: str = "",
                           raw: Optional[Path] = None) -> bool:
        """Вложение должно быть названо тестом именно выбранного raw-прогона."""
        named = self.run_allure(snapshot, raw=raw).get("attachments") or set()
        return core_sources.is_allure_attachment(source) and source in named

    def graph_structure(self, refresh: bool = False) -> dict:
        with self._lock:
            if refresh or self._graph is None:
                self.last_sources = self.sources()
                self._graph = core_graph.build(self.last_sources)
            return self._graph

    def graph(self, refresh: bool = False, snapshot: str = "") -> dict:
        base = self.graph_structure(refresh=refresh)
        runs = self.saved_runs()
        entry, path = self.selected_run(snapshot)
        graph = dict(base)
        graph["savedRuns"] = runs
        if entry is not None and path is not None:
            allure = self.run_allure(entry["snapshot"], raw=path)
            run = core_graph.run_summary(allure["tests"], 1)
            graph["run"] = {**(run or {}), "runKey": entry["snapshot"],
                            "suite": entry["suite"], "suiteLabel": entry["label"],
                            "problems": list(allure.get("problems") or [])}
            coverage = dict(graph.get("coverage") or {})
            coverage["selected"] = entry.get("coverage") or coverage.get("selected") or {}
            graph["coverage"] = coverage
        elif snapshot:
            raise HTTPException(404, "сохранённый прогон не найден или уже удалён")
        return graph

    def drop_graph(self) -> None:
        with self._lock:
            self._graph = None

    @property
    def scope(self) -> Scope:
        a = self.graph()["artifacts"]["scope"]
        return Scope(system=a["system"], env=a["env"])

    @property
    def scope_chosen(self) -> bool:
        return bool(self.graph()["artifacts"]["scopeChosen"])

    def require_writable(self, what: str) -> None:
        if self.readonly:
            raise HTTPException(409, f"режим просмотра: {what} "
                                     "(сервер поднят без --allow-run)")

    def require_scope(self) -> None:
        """Прогон пишет артефакты и историю в область. Если она не выбрана, писать
        некуда: запись создала бы `default/default`, и при следующем старте сервер
        молча выбрал бы её как «по умолчанию»."""
        if not self.scope_chosen:
            raise HTTPException(409, "область не выбрана: на диске несколько областей — "
                                     "поднимите сервер с --system и --env")


def mr_verdict(entry: dict) -> tuple:
    """Отметка МР по прогону — из **кода выхода pytest**, а не из разобранных строк.

    Построчные результаты бывают пусты (`-q` в addopts проекта, плагины, меняющие
    вывод), и «0 упало» по ним выдавало упавший прогон за проверку. Код выхода
    авторитетен (коды pytest — `pytest.ExitCode`):

    * 0 — проверен; но если не прошёл ни один тест (всё пропущено) — `empty`;
    * 1 — тесты упали: `failed`, единственный случай, когда МР «не прошёл»;
    * 2 — прервано (`-x`, Ctrl+C): пока `failed`, вопрос открыт в proposals;
    * 3, 4 — внутренняя ошибка pytest или плагина, ошибка вызова, неверный путь набора:
      это сказано о запуске, а не о коде МР, — `partial`, «не проверен» с причиной;
    * 5 — тестов не собрано: `empty`;
    * остановлен вручную, оборван без итога, неизвестный код — `partial`.
    """
    code = entry.get("returncode")
    passed = entry.get("passed") or 0
    bad = (entry.get("failed") or 0) + (entry.get("broken") or 0)
    reason = ""
    if entry.get("status") == "stopped" or code is None:
        status, reason = "partial", "остановлен вручную"
    elif entry.get("status") == "aborted":
        status, reason = "partial", "оборван: pytest не напечатал итог"
    elif code == 0:
        status = "checked" if passed else "empty"
        reason = "" if passed else "ни один тест не прошёл — все пропущены"
    elif code in (1, 2):
        status = "failed"
    elif code in (3, 4):
        status, reason = "partial", (f"не проверен: ошибка pytest или вызова (код {code})")
    elif code == 5:
        status, reason = "empty", "тестов не собрано"
    else:
        status, reason = "partial", f"не проверен: неизвестный код выхода {code}"
    note = (f"прогон «{entry.get('label')}»: {passed} прошло"
            + (f", {bad} упало" if bad else "")
            + (f" — {reason}" if reason else "")
            + (f" (код выхода {code})" if status == "failed" and not bad else ""))
    # Неполный прогон (`-x`, `--maxfail`, без итога) — так и подписан: «N прошло» в нём
    # описывает часть набора.
    if status in ("checked", "failed", "empty") and not entry.get("complete", True):
        note += " — прогон неполный"
    return status, note


def _origin_of(value: str) -> str:
    parts = urlsplit(value or "")
    return f"{parts.scheme}://{parts.netloc}" if parts.scheme and parts.netloc else ""


def default_hosts(port: int) -> set:
    """`Host`, на которые сервер отвечает всегда: loopback под своим портом."""
    return {f"127.0.0.1:{port}", f"localhost:{port}"}


def create_app(root: Path, *, scope: Optional[Scope] = None, readonly: bool = True,
               port: int = DEFAULT_PORT, allowed_hosts: Iterable[str] = (),
               public_origin: str = "") -> FastAPI:
    """Приложение над корнем *root*, которое отвечает на `127.0.0.1:<port>`.

    *allowed_hosts* — ещё значения `Host` (`имя:порт`, уже проверенные
    `veha.cli.allowed_host`), под которыми сервер виден снаружи: порт, проброшенный из
    контейнера на другой порт хоста, или имя за обратным прокси. Loopback разрешён всегда.
    *public_origin* — нормализованный HTTP/HTTPS origin обратного прокси; его Host тоже
    разрешается, а проверка `Origin`/`Referer` использует его только для этого Host.

    *readonly* — показывать собранное, но не запускать процессы и ничего не записывать.
    Включён по умолчанию: над набором артефактов без тестов и без стенда кнопка
    «запустить» только вводила бы в заблуждение.
    """
    srv = Server(root, scope=scope, readonly=readonly)
    public_host = urlsplit(public_origin).netloc.lower() if public_origin else ""
    allowed_hosts = default_hosts(port) | {h.lower() for h in allowed_hosts}
    if public_host:
        allowed_hosts.add(public_host)

    @asynccontextmanager
    async def lifespan(_app):
        yield
        srv.shutdown()

    app = FastAPI(title="Веха — карта тестирования", version=__version__,
                  docs_url=None, redoc_url=None, openapi_url=None,
                  strict_content_type=True, lifespan=lifespan)
    app.state.veha = srv
    app.state.allowed_hosts = allowed_hosts
    app.state.public_origin = public_origin

    @app.middleware("http")
    async def _guard(request, call_next):
        host = request.headers.get("host", "").lower()
        if host not in allowed_hosts:
            response = PlainTextResponse("недопустимый Host", status_code=400)
        elif request.method not in _SAFE_METHODS and not _same_origin(request, host):
            response = PlainTextResponse("запрос не с этой страницы", status_code=403)
        elif (request.method not in _SAFE_METHODS and _has_body(request)
              and not _is_json(request)):
            # То же, что `strict_content_type` у fastapi, но не зависит от его версии:
            # на fastapi старше 0.132 параметр молча уходит в `**extra`, и защиты нет.
            response = PlainTextResponse("тело принимается только как application/json",
                                         status_code=415)
        else:
            response = await call_next(request)
            # Статику не кэшируем: браузер по ETag отдавал старый atlas.js, и казалось,
            # что правка не приехала.
            if request.url.path.startswith("/static") or request.url.path == "/":
                response.headers["Cache-Control"] = "no-store, must-revalidate"
        for k, v in SECURITY_HEADERS.items():
            response.headers[k] = v
        return response

    def _has_body(request) -> bool:
        length = request.headers.get("content-length")
        return bool(request.headers.get("transfer-encoding")) or (
            length is not None and length.strip() not in ("", "0"))

    def _is_json(request) -> bool:
        ctype = request.headers.get("content-type", "").split(";")[0].strip().lower()
        return ctype == "application/json"

    def _same_origin(request, host: str) -> bool:
        """Изменяющий запрос — только со своей страницы. Нет ни `Origin`, ни `Referer`
        — это не браузер (curl, проверки), и CSRF тут не о чем говорить. Публичная схема
        применяется только к её собственному Host, не к loopback и другим адресам."""
        own = public_origin if public_origin and host == public_host else f"http://{host}"
        origin = request.headers.get("origin")
        if origin is not None:
            return origin == own
        referer = request.headers.get("referer")
        if referer is not None:
            return _origin_of(referer) == own
        return True

    @app.get("/api/agent")
    def agent_discovery() -> dict:
        """Самоописание read-first API: состояние, возможности и безопасные ссылки."""
        return agent_api.discovery(srv)

    @app.get("/api/agent/runs")
    def agent_runs() -> dict:
        return agent_api.runs(srv)

    @app.get("/api/agent/coverage")
    def agent_coverage(run: str = "") -> dict:
        try:
            return agent_api.coverage(srv, snapshot=run)
        except HTTPException as exc:
            code = "run_not_found" if exc.status_code == 404 else "coverage_unavailable"
            message = exc.detail if isinstance(exc.detail, str) else "покрытие недоступно"
            raise HTTPException(exc.status_code, {"code": code, "message": message}) from None

    @app.get("/api/agent/sources")
    def agent_sources() -> dict:
        return agent_api.sources(srv)

    @app.get("/api/agent/live")
    def agent_live() -> dict:
        return _live_read(lambda: agent_api.live(srv))

    @app.get("/api/graph")
    def get_graph(refresh: bool = False, run: str = "") -> dict:
        """Накопленный граф плюс сводка выбранного сохранённого прогона."""
        g = srv.graph(refresh=refresh, snapshot=run)
        return {
            **{k: v for k, v in g.items() if k not in ("nodes", "tests")},
            "nodes": [
                {**n, "meta": {k: v for k, v in n["meta"].items() if k not in _NODE_HEAVY}}
                for n in g["nodes"]
            ],
        }

    @app.get("/api/artifacts")
    def get_artifacts(refresh: bool = False) -> dict:
        """Что прочитано из артефактов агента, что нет и почему."""
        g = srv.graph(refresh=refresh)
        return {**g["artifacts"], "config": {
            "path": str(srv.cfg.root / veha_config.CONFIG_NAME),
            "exists": srv.cfg.exists, "error": srv.cfg.error}}

    @app.get("/api/node/{node_id:path}")
    def get_node(node_id: str) -> dict:
        g = srv.graph()
        node = next((n for n in g["nodes"] if n["id"] == node_id), None)
        if node is None:
            raise HTTPException(404, f"нет узла {node_id}")
        incoming = [e for e in g["edges"] if e["target"] == node_id]
        outgoing = [e for e in g["edges"] if e["source"] == node_id]
        tests = [t for t in g["tests"] if node_id in t["endpoints"]]
        return {"node": node, "incoming": incoming, "outgoing": outgoing, "tests": tests}

    @app.get("/api/log")
    def get_log(name: str = "", tail: int = 400, end: Optional[int] = None) -> dict:
        """Порция лога из `logs:`; ``end`` — абсолютный offset её правого края."""
        allowed = dict(srv.cfg.section("logs"))
        empty_page = {"start": 0, "end": 0, "total": 0, "hasMore": False}
        if not allowed:
            return {"files": [], "name": "", "lines": [], **empty_page,
                    "note": "в atlas.yaml не объявлена секция logs"}
        key = name or next(iter(allowed))
        rel = allowed.get(key)
        if rel is None:
            raise HTTPException(404, f"нет лога {key}")
        # строго внутри корня, без ссылок и сетевых путей — до любого обращения к файлу
        path, why = srv.cfg.local(f"logs.{str(key)[:40]}", rel)
        if path is None:
            raise HTTPException(400, why or "путь вне проекта")
        if not path.is_file():
            return {"files": list(allowed), "name": key, "lines": [], **empty_page,
                    "note": f"файла нет: {rel}"}
        size = path.stat().st_size
        if not size:
            return {"files": list(allowed), "name": key, "path": rel, "size": 0,
                    "lines": [], **empty_page,
                    "note": f"файл пуст: {rel} (лог пишется при прогоне)"}
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            lines = fh.readlines()
        total = len(lines)
        stop = total if end is None else max(0, min(end, total))
        start = max(0, stop - max(1, min(tail, 5000)))
        return {"files": list(allowed), "name": key, "path": rel, "size": size,
                "lines": [redact.text(ln.rstrip()) for ln in lines[start:stop]],
                "start": start, "end": stop, "total": total, "hasMore": start > 0}

    @app.get("/api/test-cases")
    def test_cases(status: str = "", q: str = "", suite: str = "", limit: int = 200,
                   offset: int = 0, run: str = "") -> dict:
        """Реестр последних состояний тест-кейсов по сохранённым и текущим результатам."""
        return srv.test_cases(q=q, status=status, suite=suite, offset=offset,
                              limit=limit, snapshot=run)

    @app.get("/api/tests")
    def list_tests(status: str = "", q: str = "", limit: int = 400,
                   offset: int = 0, run: str = "") -> dict:
        """Список тестов выбранного сохранённого прогона, не накопленной карты."""
        allure = srv.run_allure(run)
        summary = core_graph.run_summary(allure["tests"], 1) or {}
        failed = {t["nodeid"] for t in (summary.get("failures") or [])}
        rows = list(allure["tests"])
        if status:
            rows = [t for t in rows if t.get("status") == status]
        if q:
            low = q.lower()
            rows = [t for t in rows
                    if low in (t.get("name") or "").lower()
                    or low in (t.get("nodeid") or "").lower()
                    or low in (t.get("feature") or "").lower()]
        rows.sort(key=lambda t: (t.get("status") != "failed", t.get("status") != "broken",
                                 t.get("feature") or "", t.get("name") or ""))
        size = max(1, min(limit, 2000))
        start = max(0, offset)
        page = rows[start:start + size]
        return {"total": len(rows), "failedKnown": len(failed),
                "tests": page, "limit": size, "offset": start,
                "truncated": start + len(page) < len(rows),
                "problems": list(allure.get("problems") or [])}

    @app.get("/api/test")
    def test_detail(nodeid: str = "", file: str = "", run: str = "") -> dict:
        """Полная карточка теста из одного заранее зафиксированного raw-снимка."""
        base = srv.require_allure_dir(run)
        allure = srv.run_allure(run, raw=base)
        rec = next((t for t in allure["tests"]
                    if (file and t.get("file") == file)
                    or (nodeid and t.get("nodeid") == nodeid)), None)
        if rec is None:
            raise HTTPException(404, "тест не найден в выбранном прогоне")
        try:
            path = core_sources.allure_result_path(base, rec.get("file") or "")
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError, json.JSONDecodeError):
            raise HTTPException(404, f"нет обычного файла результата: {rec.get('file')}") \
                from None
        return {
            "test": rec,
            "labels": {lb.get("name"): redact.text(lb.get("value"))
                       for lb in raw.get("labels") or []},
            "parameters": redact.parameters(raw.get("parameters") or []),
            "statusDetails": redact.data(raw.get("statusDetails") or {}),
            "attachments": redact.data(raw.get("attachments") or [], depth=64),
            "steps": redact.data(raw.get("steps") or [], depth=64),
            "start": raw.get("start"), "stop": raw.get("stop"),
        }

    @app.get("/api/attachment/{source}")
    def attachment(source: str, run: str = ""):
        """Вложение, названное тестом выбранного raw-прогона; произвольный путь запрещён."""
        if not source or Path(source).name != source or ":" in source or ".." in source:
            raise HTTPException(400, "недопустимое имя вложения")
        base = srv.require_allure_dir(run).resolve()
        if not srv.attachment_allowed(source, run, raw=base):
            raise HTTPException(404, "вложение не найдено")
        path = (base / source).resolve()
        if path.parent != base:
            raise HTTPException(400, "недопустимое имя вложения")
        if not path.is_file():
            raise HTTPException(404, "вложение не найдено")
        if path.stat().st_size > 4_000_000:
            raise HTTPException(413, "вложение слишком большое для просмотра")
        if source.endswith(".png"):
            return FileResponse(str(path), media_type="image/png")
        text = redact.document(path.read_text(encoding="utf-8", errors="replace"))
        return {"source": source, "size": path.stat().st_size, "text": text[:400_000]}

    @app.get("/allure/{suite}/{snapshot}/{relative:path}")
    def allure_report(suite: str, snapshot: str, relative: str = "index.html"):
        """Read-only опубликованный Allure, без сырых каталогов и произвольных путей."""
        path = srv.allure_report_file(suite, snapshot, relative)
        return FileResponse(str(path))

    # ------------------------------------------------------------------ live
    def _live_read(read: Any) -> dict:
        try:
            return read()
        except LiveGenerationError as exc:
            raise HTTPException(404, str(exc)) from None

    @app.get("/api/live/containers")
    def live_containers(generation: str = "") -> dict:
        return _live_read(lambda: srv.live.containers(generation=generation))

    @app.get("/api/live/container/{cid}/logs")
    def live_container_logs(cid: str, tail: int = 200, generation: str = "") -> dict:
        return _live_read(lambda: srv.live.container_logs(
            cid, tail=tail, generation=generation))

    @app.get("/api/live/mrs")
    def live_mrs(generation: str = "") -> dict:
        return _live_read(lambda: srv.live.merge_requests(generation=generation))

    @app.post("/api/live/mr")
    def live_mr_check(req: MrCheck) -> dict:
        """Отметить МР как проверенный или поставить в очередь на прогон."""
        srv.require_writable("отметки МР не записываются")
        if req.status not in ("checked", "todo", "skip", ""):
            raise HTTPException(400, "статус: checked | todo | skip")
        # Отметка относится к поколению очереди: удалённый pin нельзя записать в
        # общий файл, а уже затем вернуть 404 при чтении результата.
        _live_read(lambda: srv.live.require_generation(req.generation))
        try:
            srv.live.set_mr_check(req.iid, req.status, redact.text(req.note))
        except RuntimeError as exc:
            raise HTTPException(409, str(exc))
        srv.live.invalidate("mrs")
        return _live_read(lambda: srv.live.merge_requests(generation=req.generation))

    # ---------------------------------------------------------------- раннер
    def _remember_run(state, scope: Scope) -> None:
        """Записать прогон в историю вместе с состоянием стенда и покрытием.

        Чем кончилась запись — в ``srv.history_write`` (окно раннера показывает его
        строкой): пропуск и сбой не теряются молча. Граф сбрасывается в любом случае —
        и после сбоя: прогон мог переписать артефакты и `coverage.json`.
        """
        try:
            outcome = _write_run(state, scope)
        except Exception as exc:
            outcome = _history_outcome(
                "error", f"запись прогона не удалась: {_error_text(exc)}",
                veha_runner.history_limit_checked(srv.cfg)[1])
        finally:
            srv.drop_graph()
        # Публикуем исход только после сброса кэша: параллельный запрос истории не должен
        # увидеть завершённую запись вместе со старым графом.
        srv.history_write = outcome

    def _error_text(exc: BaseException) -> str:
        """Причина сбоя для вебморды — без абсолютных путей.

        У ``OSError`` — тип, ``strerror`` и только имя файла: путь называет каталог
        данных и домашний каталог. У прочих — тип и текст через `redact`, с корнем
        данных и домашним каталогом, заменёнными на метки.
        """
        if isinstance(exc, OSError):
            name = Path(str(exc.filename)).name if exc.filename else ""
            why = exc.strerror or "ошибка ввода-вывода"
            return f"{type(exc).__name__}: {why}" + (f" ({name})" if name else "")
        text = redact.text(str(exc))
        for path, mark in ((str(srv.root), "<каталог данных>"),
                           (str(Path.home()), "<домашний каталог>")):
            if path and len(path) > 3:
                text = text.replace(path, mark).replace(path.replace("\\", "/"), mark)
        return f"{type(exc).__name__}: {text[:300]}"

    def _history_outcome(state: str, reason: str = "", note: str = "") -> dict:
        return {"state": state, "reason": reason, "at": time.time(),
                **({"note": note} if note else {})}

    def _write_run(state, scope: Scope) -> dict:
        entry = state.as_dict()
        suite = next((s for s in veha_runner.suites(srv.cfg) if s.key == state.suite), None)
        entry["suiteFull"] = bool(suite and suite.full)
        # Срез покрытия — только если прогон дошёл до конца и coverage.json записан им,
        # а не лежит с прошлого раза: иначе остановленный на середине прогон получил бы
        # в историю чужой процент.
        # Путь — из конфигурации (`reports.coverage`), тот же, что читает граф.
        cov = srv.cfg.coverage_file
        # Дошёл ли прогон до конца — решает итоговая строка pytest и отсутствие
        # прерывания (`-x`, `--maxfail`, ошибка сбора), а не пересчёт строк: под
        # xdist строки другие, и пересчёт молча давал нули.
        finished = state.status == "done" and state.complete
        if finished:
            # Итоговая строка pytest и Allure могут разойтись (например, skip/xfail).
            # Счётчики истории сверяем с фактическим raw, а wallMs оставляем полным
            # циклом runner: запуск, cleanup и публикация отчёта.
            snapshot = (entry.get("report") or {}).get("snapshot")
            store = srv._store()
            if snapshot and store is not None:
                _, raw = allure_store.raw_snapshot(
                    store, system=scope.system, env=scope.env, history=[entry], snapshot=snapshot)
                if raw is not None:
                    markers = list(srv.cfg.section("tests").get("ui_markers") or [])
                    summary = core_graph.run_summary(
                        core_sources.load_allure(raw, markers)["tests"], 1)
                    if summary:
                        for key in ("total", "passed", "failed", "broken", "skipped"):
                            entry[key] = summary[key]
        # «Записан этим прогоном» — файл появился или изменился с момента запуска, по
        # отпечатку (`RunState.wrote`), а не по часам: mtime быстрого отчёта на Windows
        # бывает меньше `started`.
        fresh = cov is not None and state.wrote(cov)
        if cov is None:
            entry["coverage"] = {"note": "покрытие не прочитано: путь reports.coverage "
                                         "в atlas.yaml негоден"}
        elif finished and fresh:
            try:
                entry["coverage"] = veha_runner.coverage_snapshot(
                    cov, suite_full=entry["suiteFull"])
            except Exception as exc:
                # Срез снимает код агента над чужим файлом; не снялся — прогон всё
                # равно записывается, с причиной вместо среза.
                entry["coverage"] = {"note": "срез покрытия не снят: "
                                             f"{type(exc).__name__}"}
        else:
            entry["coverage"] = {"note": "покрытие этим прогоном не записано"}
        try:
            srv.live.invalidate("containers")
            c = srv.live.containers(ttl=0)
            entry["containers"] = {
                "total": c.get("total"), "down": c.get("down"),
                "restarting": c.get("restarting"),
                "bad": [x["name"] for x in (c.get("containers") or [])
                        if x.get("down") or x.get("restarting")],
            }
        except Exception:
            entry["containers"] = {}
        entry.pop("tail", None)

        # Прогон под МР: поднимаем привязку наверх записи и сразу ставим отметку
        # проверки — ради этого кнопка и нужна.
        mr = (entry.get("context") or {}).get("mr")
        if mr and mr.get("iid"):
            entry["mr"] = mr
            status, note = mr_verdict(entry)
            try:
                srv.live.set_mr_check(int(mr["iid"]), status, note)
                srv.live.invalidate("mrs")
            except Exception:
                pass
        # Предел — только целое ≥ 1 (`history_limit_checked`): с пределом < 1 агент стёр
        # бы историю. Негодное значение — предел по умолчанию и видимая пометка.
        _, limit_note = veha_runner.history_limit_checked(srv.cfg)
        runs = veha_runner.append_history(srv.cfg, scope, entry)
        # Агент 0.2.1 не трогает файл, которого не понял, и не записанный файл
        # (занят, нет места или прав): предупреждение `UnreadableHistory` и пустой
        # список. Предупреждение из потока раннера ловить нечестно — фильтр
        # `warnings` общий на процесс, — поэтому судим по возврату: при пределе ≥ 1
        # записанная история не бывает пустой.
        if not runs:
            return _history_outcome(
                "skipped", "partest-atlas не записал прогон: файл истории не понят или "
                           "не записан, файл не тронут (причина — в выводе сервера)",
                limit_note)
        if finished and suite is not None and allure_store.raw_published(state.report):
            map_state.update(srv.cfg, scope, suite, run_id=state.id,
                             coverage_fresh=fresh)
        return _history_outcome("written", note=limit_note)

    @app.get("/api/plugins")
    def plugin_state() -> dict:
        try:
            return {**lifecycle.public_state(srv.cfg), "readonly": srv.readonly}
        except lifecycle.LifecycleError as exc:
            raise HTTPException(409, str(exc))

    @app.post("/api/plugins/{key}/settings")
    def plugin_settings(key: str, req: PluginSettingsRequest) -> dict:
        srv.require_writable("настройки плагинов не меняются")
        srv.require_scope()
        try:
            plugin = next((p for p in lifecycle.plugins(srv.cfg) if p.key == key), None)
            if plugin is None:
                raise HTTPException(404, "плагин не зарегистрирован")
            lifecycle.StateStore(srv.cfg).update(
                plugin, req.enabled, req.settings, scope=srv.scope)
            return {**lifecycle.public_state(srv.cfg), "readonly": srv.readonly}
        except lifecycle.LifecycleError as exc:
            raise HTTPException(409, str(exc))

    @app.post("/api/plugins/{key}/run")
    def plugin_run(key: str) -> dict:
        srv.require_writable("ручной запуск плагина не выполняется")
        srv.require_scope()
        with srv.exec_lock:
            try:
                srv.runner.require_admission()
            except RuntimeError as exc:
                raise HTTPException(409, str(exc))
            if (srv.runner.busy or srv.rerun_lock.locked()
                    or (srv.chain.status() or {}).get("status") in ("running", "stopping")):
                raise HTTPException(409, "во время прогона плагин вручную не запускается")
            snapshots = lifecycle.snapshots(srv.cfg, key)
            if not snapshots:
                raise HTTPException(404, "плагин не зарегистрирован")
            if not any("recovery" in (item.get("stages") or []) for item in snapshots):
                raise HTTPException(409, "плагин не поддерживает ручной запуск recovery")
            event = {"run_id": f"manual-{uuid.uuid4().hex[:12]}", "suite": key,
                     "scope": srv.scope.as_dict(), "settings": {}}
            lock = lifecycle.FileLock(lifecycle.state_dir(srv.cfg) / "runner.lock")
            if not lock.acquire():
                raise HTTPException(409, "прогон занят другим процессом veha")
            try:
                try:
                    results = lifecycle.run_stage(
                        srv.cfg, snapshots, "recovery", event,
                        on_start=srv.runner._remember_plugin_proc)
                except lifecycle.LifecycleError as exc:
                    raise HTTPException(409, str(exc))
            finally:
                lock.release()
        return {**lifecycle.public_state(srv.cfg),
                "result": [item.as_dict() for item in results]}

    @app.get("/api/runner/suites")
    def runner_suites() -> dict:
        arts = srv.graph()["artifacts"]
        hist = next((a for a in arts["artifacts"] if a["kind"] == atlas_history.KIND), {})
        last = srv.last_sources
        history = last.artifacts.payload(atlas_history.KIND) if last else []
        series = veha_runner.trend_series(history)
        current_rule = series[0]["avgRule"] if series else None
        neutral_rule = veha_runner.current_rule(history)
        try:
            status = srv.runner_status()
        except RuntimeError as exc:
            raise HTTPException(409, str(exc))
        available = {(item["suite"], item["snapshot"]) for item in srv.saved_runs()}

        def with_report_availability(entry: dict) -> dict:
            if not isinstance(entry, dict):
                return entry
            report = entry.get("report") or {}
            snapshot = report.get("snapshot")
            if report.get("status") == "published" \
                    and (entry.get("suite"), snapshot) not in available:
                return {**entry, "report": {**report, "status": "missing",
                                            "error": "снимок отчёта удалён или не опубликован"}}
            return entry

        return {
            "suites": [{"key": s.key, "label": s.label, "args": s.args, "note": s.note,
                        "full": s.full, "scope": s.display_scope, "browser": s.browser,
                        "mapScope": s.map_scope, "mapFull": s.map_full}
                       for s in veha_runner.suites(srv.cfg)],
            "history": [_for_window(with_report_availability(h), current_rule, neutral_rule,
                                    bool(series))
                        for h in history],
            "historyState": hist.get("state"),
            # Последняя запись прогона в историю: `written`, `skipped` (файл не понят —
            # не тронут) или `error`, с причиной. Состояние файла — `historyState`.
            "historyWrite": srv.history_write,
            # Тренд среднего покрытия — только по полным прогонам: процент частичного
            # прогона посчитан по части набора и с полным несравним. Точки помечены
            # серией opt-in; показывается разложение `trendSeries`, а не одна линия.
            "trend": veha_runner.trend(history),
            "trendSeries": series,
            "readonly": srv.readonly,
            "chain": srv.chain.status(),
            **status,
        }

    def _for_window(entry: Any, current_rule: Any, neutral_rule: int,
                    has_series: bool) -> Any:
        """Запись истории для окна раннера: к записи opt-in — готовая подпись; к среднему,
        посчитанному не по правилу текущей серии тренда, — пометка правила (``ruleMark``).

        Копия, а не правка: история — артефакт агента, и в нём остаётся то, что
        записано.
        """
        cov = entry.get("coverage") if isinstance(entry, dict) else None
        if not isinstance(cov, dict):
            return entry
        extra: Dict[str, Any] = {}
        if "optin" in cov:
            optin = core_sources.normalize_optin(cov.get("optin"))
            extra["optinText"] = core_sources.optin_phrases(optin)
        if has_series and cov.get("avg") is not None:
            rule = veha_runner.effective_rule(cov, neutral_rule)
            if rule != current_rule:
                extra["ruleMark"] = ("правило не записано" if rule is None
                                     else f"правило {rule}")
        return {**entry, "coverage": {**cov, **extra}} if extra else entry

    def _mr_context(iid: int) -> dict:
        try:
            for mr in (srv.live.merge_requests().get("mrs") or []):
                if mr.get("iid") == iid:
                    return {"iid": iid, "title": mr.get("title"),
                            "branch": mr.get("branch"), "url": mr.get("url"),
                            "state": mr.get("state")}
        except Exception:
            pass
        return {"iid": iid}

    @app.post("/api/runner/start")
    def runner_start(req: RunRequest) -> dict:
        srv.require_writable("прогон не запускается")
        srv.require_scope()
        scope = srv.scope
        context = {"mr": _mr_context(req.mr)} if req.mr else {}
        with srv.exec_lock:
            chain = srv.chain.status() or {}
            if chain.get("status") in ("running", "stopping"):
                raise HTTPException(409, "идёт цепочка прогонов — дождитесь окончания")
            if srv.rerun_lock.locked():
                raise HTTPException(409, "идёт перезапуск кейса — дождись окончания")
            try:
                srv.runner.start(req.suite, scope=scope, context=context,
                                 on_finish=lambda st: _remember_run(st, scope))
            except RuntimeError as exc:
                raise HTTPException(409, str(exc))
            except ValueError as exc:
                raise HTTPException(400, str(exc))
        return srv.runner_status()

    @app.post("/api/runner/chain")
    def runner_chain(req: ChainRequest) -> dict:
        srv.require_writable("цепочка прогонов не запускается")
        srv.require_scope()
        if srv.rerun_lock.locked():
            raise HTTPException(409, "идёт перезапуск кейса — дождись окончания")
        try:
            chain = srv.chain.start(req.suites, scope=srv.scope,
                                    on_finish=lambda st, scope: _remember_run(st, scope))
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        except RuntimeError as exc:
            raise HTTPException(409, str(exc))
        return {"chain": chain, **srv.runner_status()}

    @app.post("/api/runner/chain/stop")
    def runner_chain_stop() -> dict:
        srv.require_writable("цепочка не останавливается")
        stopped = srv.chain.stop()
        return {"stopped": stopped, **srv.runner_status()}

    @app.post("/api/runner/maintenance")
    def runner_maintenance(req: MaintenanceRequest) -> dict:
        """Закрыть admission перед обслуживанием; активный прогон не отменяется."""
        srv.require_writable("режим обслуживания не меняется")
        with srv.exec_lock:
            try:
                srv.runner.set_maintenance(req.enabled)
                return srv.runner_status()
            except (OSError, RuntimeError) as exc:
                raise HTTPException(409, str(exc))

    @app.get("/api/runner/status")
    def runner_status() -> dict:
        """Состояние прогона плюс эндпоинты, которых он уже коснулся."""
        try:
            st = srv.runner_status()
        except RuntimeError as exc:
            raise HTTPException(409, str(exc))
        run = st.get("run")
        if run and run.get("touched"):
            by_node: Dict[str, Any] = {}
            for t in (srv.graph().get("tests") or []):
                if t.get("nodeid"):
                    by_node.setdefault(t["nodeid"], t.get("endpoints") or [])
            hit, failed = set(), set()
            for nid in run["touched"]:
                hit.update(by_node.get(nid) or [])
            for nid in run.get("failures") or []:
                failed.update(by_node.get(nid) or [])
            run["touchedEndpoints"] = sorted(hit)[:400]
            run["failedEndpoints"] = sorted(failed)[:200]
        return st

    @app.post("/api/runner/stop")
    def runner_stop() -> dict:
        srv.require_writable("прогон не останавливается")
        stopped = srv.runner.stop()
        return {"stopped": stopped, **srv.runner_status()}

    @app.post("/api/runner/clean")
    def runner_clean() -> dict:
        """Очистить allure-results: иначе прогоны копятся, и сводка склеивает их.

        Удаляются только файлы прогона Allure прямо в каталоге (`<UUID>-result.json`,
        `<UUID>-container.json`, `<UUID>-attachment.*`; подкаталоги не трогаются, как и
        `executor.json`, `environment.properties`, `categories.json` — их кладёт
        пользователь или плагин) — и только если каталог после
        разрешения ссылок лежит **строго внутри** корня данных. Путь `reports.allure`
        может указывать куда угодно; удалять на диске пользователя то, что лежит вне
        каталога, который он отдал серверу, Веха не берётся — и сам корень тоже не чистит.
        Каталог бывает общим с проектом (`reports.allure: tests`): `conftest.py`, отчёт
        покрытия и всё прочее, что не похоже на файл Allure, остаётся.
        """
        srv.require_writable("набор результатов не очищается")
        with srv.exec_lock:
            try:
                srv.runner.require_admission()
            except RuntimeError as exc:
                raise HTTPException(409, str(exc))
            if srv.runner.busy or srv.rerun_lock.locked():
                raise HTTPException(409, "идёт прогон — очистка может испортить отчёт")
            d = srv.allure_dir
            if d is None:
                raise HTTPException(409, "путь к результатам Allure в atlas.yaml негоден "
                                         "(reports.allure) — очищать нечего")
            removed = 0
            if d.is_dir() and not srv.cfg.inside_root(d):
                raise HTTPException(409, "каталог результатов Allure (reports.allure) вне корня "
                                         "данных — Веха не удаляет файлы вне корня; очистите "
                                         "его средствами проекта")
            if d.is_dir():
                for f in d.iterdir():
                    if core_sources.is_allure_file(f.name) and f.is_file():
                        try:
                            f.unlink()
                            removed += 1
                        except OSError:
                            pass
            srv.drop_graph()
            return {"removed": removed}

    @app.post("/api/rerun")
    def rerun(req: RerunRequest) -> dict:
        """Перегнать один кейс. Один запуск за раз — прогон трогает общий стенд."""
        srv.require_writable("кейс не перезапускается")
        srv.require_scope()
        nodeid = (req.nodeid or "").strip()
        if not nodeid or ".py::" not in nodeid or nodeid.startswith("-"):
            raise HTTPException(400, "нужен pytest nodeid вида path.py::Class::test")
        target = (srv.root / nodeid.split("::")[0]).resolve()
        if srv.root not in target.parents or not target.is_file():
            raise HTTPException(400, f"нет файла теста: {nodeid.split('::')[0]}")
        with srv.exec_lock:
            if srv.closing:
                raise HTTPException(409, "сервер останавливается")
            try:
                srv.runner.require_admission()
            except RuntimeError as exc:
                raise HTTPException(409, str(exc))
            if srv.runner.busy:
                raise HTTPException(409, "идёт прогон набора — дождись окончания")
            if not srv.rerun_lock.acquire(blocking=False):
                raise HTTPException(409, "другой кейс уже выполняется — дождись окончания")
        try:
            # Конец — смерть pytest, а не конец пайпа: внук, державший stdout, давал
            # ложный таймаут и занимал замок на всё время ожидания.
            code, lines = veha_runner.run_tree(
                [sys.executable, "-m", "pytest", nodeid, "-q", "-p", "no:cacheprovider"],
                cwd=str(srv.root), env=veha_runner.scope_env(srv.scope),
                timeout=RERUN_TIMEOUT, on_start=srv.remember_rerun)
        except subprocess.TimeoutExpired as exc:
            # Убито всё дерево: тест мог запустить сервис или браузер, и они держали бы
            # и пайп, и стенд. Замок отпускается, только когда дерево мертво.
            note = f" ({exc.output})" if exc.output else ""
            raise HTTPException(504, f"прогон не уложился в {RERUN_TIMEOUT} с — "
                                     f"остановлен вместе с дочерними процессами{note}")
        finally:
            srv.remember_rerun(None)
            srv.rerun_lock.release()
        tail = [redact.text(ln) for ln in lines if ln.strip()][-25:]
        srv.drop_graph()
        return {"nodeid": nodeid, "returncode": code, "passed": code == 0,
                "output": "\n".join(tail)}

    app.mount("/static", StaticFiles(directory=str(STATIC)), name="static")

    shots = core_sources.screens_dir(srv.cfg)
    if shots:
        app.mount("/screens", StaticFiles(directory=str(shots)), name="screens")

    @app.get("/", response_class=HTMLResponse)
    def index() -> HTMLResponse:
        # Та же страница, что у снимка, — с версией по содержимому в адресах статики
        # (`veha.viz.assets`). Считается на каждый запрос: поправленный на диске скрипт
        # сразу получает новый адрес. У сервера кеш и так выключен (`no-store` выше),
        # версия — второй замок и один код со снимком.
        return HTMLResponse(assets.page(STATIC, assets.read_static(STATIC)))

    return app
