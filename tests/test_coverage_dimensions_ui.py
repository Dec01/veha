"""Browser rendering of the load dimension, empty state and inline evidence."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_browser_run_state import STATIC, _between, _run


def test_load_page_renders_metrics_history_and_inline_events(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    helper = "function dimensionCards()" + _between(
        dock, "function dimensionCards()", "let coverageBasis = 'cumulative';"
    )
    views = _between(
        dock,
        "/* ---------------------------------------------------- измерения покрытия */",
        "/* -------------------------------------------------------------- эндпоинты */",
    )
    script = f"""
const assert = require('node:assert/strict');
const esc = (s) => String(s ?? '');
const num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
const pct = (v) => String(v ?? '—');
const ms = (v) => String(v ?? '—');
const g = {{ dimensions: {{
  functional: {{summary: {{unknownOperations: 87}}, measured: true, score: 94.17, observedRatio: 57.14}},
  requirements: {{measured: true, score: 24.01, covered: 59, total: 279, confidence: {{table: 1, feature: 1}}}},
  load: {{measured: true, score: 33.33, coveredOperations: 1, totalOperations: 3, profiles: 1,
    operations: [{{
      id: 'api:GET /items/{{id}}',
      operation: {{key: 'GET /items/{{itemId}}'}},
      profile: {{name: 'steady', type: 'linear'}},
      run: {{id: 'run-1', status: 'stopped', startedAt: '2026-12-21T10:00:00Z', finishedAt: '2026-12-21T10:05:00Z'}},
      metrics: {{totalRequests: 100, successRequests: 95, errorRequests: 5, server5xxRequests: 2,
        actualRps: 20, durationSec: 5, errorRatePct: 5, server5xxRatePct: 2,
        latencyMs: {{p50: 10, p95: 50, p99: 90, max: 120}},
        saturationPointConcurrency: 40, degradationSlopePctPerMin: 18, degradationStatus: 'moderate'}},
      events: [{{event: 'stopped', reasons: ['p95 above threshold']}}], historyCount: 1,
    }}],
    history: [],
  }},
}} }};
{helper}
{views}
let html = viewLoadCoverage();
assert(html.includes('Покрытие нагрузки'));
assert(html.includes('GET /items/{{itemId}}'));
assert(html.includes('остановлен по порогу'));
assert(html.includes('Операции и профили'));
assert(html.includes('История замеров'));
loadOpen = 'api:GET /items/{{id}}';
html = viewLoadCoverage();
assert(html.includes('p95 above threshold'));
assert(html.includes('Точка насыщения: 40'));
assert(html.includes('Экспорт замера'));
assert(html.includes('Открыть операцию в Атласе'));

g.dimensions.load = {{measured: false}};
html = viewLoadCoverage();
assert(html.includes('Это не 0% и не падение'));
assert(html.includes('нет нагрузочных замеров'));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "load-coverage.js", script) == "ok"


def test_new_coverage_tabs_are_registered():
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    assert "['overview', 'Функциональное']" in dock
    assert "['requirementsCoverage', 'Требования']" in dock
    assert "['loadCoverage', 'Нагрузка']" in dock
