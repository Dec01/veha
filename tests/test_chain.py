"""Конструктор: allow-listed suites идут последовательно и без дублей."""

from __future__ import annotations

import pytest

from partest_atlas.artifacts import Scope
from veha.config import Config
from veha.viz.chain import ChainManager


class FakeRunner:
    def __init__(self):
        self.busy = False
        self.calls = []
        self.current = {}

    def start(self, key, *, scope, context, on_finish):
        self.calls.append((key, context["chain"]))
        self.current = {"id": f"run-{key}", "status": "done", "passed": 3,
                        "failed": 0, "broken": 0, "skipped": 0,
                        "report": {"status": "published"}}
        on_finish(self.current)

    def wait(self):
        return None

    def status(self):
        return {"run": self.current}

    def stop(self):
        self.current["status"] = "stopped"
        return True


class FakeServer:
    def __init__(self, root):
        self.cfg = Config(root=root, raw={"runner": {"suites": {
            "a": {"args": ["a"], "map_scope": "api"},
            "b": {"args": ["b"], "map_scope": "ui"},
        }}})
        self.runner = FakeRunner()


def test_chain_executes_allowlisted_suites_once_in_order(tmp_path):
    server = FakeServer(tmp_path)
    chain = ChainManager(server)
    chain.start(["a", "b"], scope=Scope(), on_finish=lambda st, scope: None)
    chain._thread.join(timeout=2)

    assert [key for key, _ in server.runner.calls] == ["a", "b"]
    assert server.runner.calls[0][1]["index"] == 1
    assert server.runner.calls[1][1]["index"] == 2
    status = chain.status()
    assert status["status"] == "done"
    assert [item["status"] for item in status["items"]] == ["done", "done"]
    assert status["items"][0]["report"]["status"] == "published"


def test_chain_rejects_duplicates_unknown_and_busy(tmp_path):
    server = FakeServer(tmp_path)
    chain = ChainManager(server)
    with pytest.raises(ValueError, match="уникальных"):
        chain.start(["a", "a"], scope=Scope(), on_finish=lambda st, scope: None)
    with pytest.raises(ValueError, match="неизвестный"):
        chain.start(["missing"], scope=Scope(), on_finish=lambda st, scope: None)
    server.runner.busy = True
    with pytest.raises(RuntimeError, match="уже идёт"):
        chain.start(["a"], scope=Scope(), on_finish=lambda st, scope: None)


def test_chain_stop_does_not_start_next_suite(tmp_path):
    server = FakeServer(tmp_path)
    chain = ChainManager(server)
    chain.start(["a", "b"], scope=Scope(), on_finish=lambda st, scope: None)
    chain._thread.join(timeout=2)
    assert chain.stop() is False
    assert chain.status()["status"] == "done"


def test_chain_error_is_redacted_and_hides_local_paths(tmp_path):
    server = FakeServer(tmp_path)

    def fail(*args, **kwargs):
        raise RuntimeError(f"token=chain-secret; файл {tmp_path / 'private.py'}")

    server.runner.start = fail
    chain = ChainManager(server)
    chain.start(["a"], scope=Scope(), on_finish=lambda st, scope: None)
    chain._thread.join(timeout=2)

    status = chain.status()
    assert status["status"] == "error"
    assert "chain-secret" not in status["note"]
    assert str(tmp_path) not in status["note"]
    assert status["items"][0]["note"] == status["note"]
