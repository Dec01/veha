"""Последовательный запуск нескольких allow-listed suites одной цепочкой."""

from __future__ import annotations

import threading
import time
import uuid
from typing import Any, Callable, Dict, List

from veha import runner as veha_runner
from veha.allure_runner import safe_text


class ChainManager:
    def __init__(self, server: Any):
        self.server = server
        self._lock = threading.Lock()
        self._state: Dict[str, Any] | None = None
        self._thread: threading.Thread | None = None
        self._stop_requested = False

    @staticmethod
    def _public(state: Dict[str, Any] | None) -> Dict[str, Any] | None:
        if state is None:
            return None
        return {k: v for k, v in state.items() if not k.startswith("_")}

    def status(self) -> Dict[str, Any] | None:
        with self._lock:
            return self._public(self._state)

    def start(self, keys: List[str], *, scope: Any,
              on_finish: Callable[[Any, Any], None]) -> Dict[str, Any]:
        if not keys or len(keys) > 12 or len(set(keys)) != len(keys):
            raise ValueError("цепочка: 1–12 уникальных наборов")
        allowed = {suite.key for suite in veha_runner.suites(self.server.cfg)}
        unknown = [key for key in keys if key not in allowed]
        if unknown:
            raise ValueError(f"цепочка: неизвестный набор {unknown[0]}")
        if self.server.runner.busy:
            raise RuntimeError("прогон уже идёт — дождитесь окончания")
        with self._lock:
            if self._state and self._state["status"] in ("running", "stopping"):
                raise RuntimeError("цепочка уже идёт — дождитесь окончания или остановите")
            self._stop_requested = False
            self._state = {
                "id": uuid.uuid4().hex[:12], "status": "running",
                "startedAt": time.time(), "finishedAt": None,
                "index": 0, "total": len(keys), "keys": list(keys),
                "items": [{"suite": key, "status": "pending"} for key in keys],
                "note": "",
            }
            self._thread = threading.Thread(target=self._run, args=(keys, scope, on_finish),
                                            daemon=True)
            self._thread.start()
            return self._public(self._state)

    def _run(self, keys: List[str], scope: Any,
             on_finish: Callable[[Any, Any], None]) -> None:
        final_status = "done"
        note = ""
        for index, key in enumerate(keys):
            with self._lock:
                self._state["index"] = index
                self._state["items"][index]["status"] = "running"
            try:
                self.server.runner.start(
                    key, scope=scope,
                    context={"chain": {"id": self._state["id"], "index": index + 1,
                                       "total": len(keys)}},
                    on_finish=lambda st: on_finish(st, scope),
                )
                self.server.runner.wait()
                state = self.server.runner.status().get("run") or {}
                item = {
                    "suite": key, "status": state.get("status") or "error",
                    "runId": state.get("id"), "passed": state.get("passed"),
                    "failed": state.get("failed"), "broken": state.get("broken"),
                    "skipped": state.get("skipped"), "report": state.get("report"),
                }
                if item["status"] not in ("done",):
                    final_status = item["status"] or "error"
                    note = "цепочка остановлена до следующего набора"
            except Exception as exc:  # noqa: BLE001 — в API только безопасный тип/текст
                note = safe_text(self.server.cfg, exc)
                item = {"suite": key, "status": "error", "note": note}
                final_status = "error"
            with self._lock:
                self._state["items"][index] = item
                if final_status != "done" or self._stop_requested:
                    for next_index in range(index + 1, len(keys)):
                        self._state["items"][next_index]["status"] = "skipped"
                    if self._stop_requested:
                        final_status = "stopped"
                    break
        with self._lock:
            self._state["status"] = final_status
            self._state["note"] = note
            self._state["finishedAt"] = time.time()
            self._state["index"] = len(keys) - 1

    def stop(self) -> bool:
        with self._lock:
            if not self._state or self._state["status"] != "running":
                return False
            self._stop_requested = True
            self._state["status"] = "stopping"
        return self.server.runner.stop()

    def shutdown(self) -> None:
        self.stop()
        if self._thread is not None:
            self._thread.join(timeout=2)
