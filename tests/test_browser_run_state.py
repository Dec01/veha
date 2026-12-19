"""Детерминированные offline-проверки браузера, без запуска тяжёлого браузера."""

from __future__ import annotations

import shutil
import subprocess

import pytest

from veha.viz.app import STATIC

NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="нет node — offline JS не исполнить")


def _run(tmp_path, name: str, script: str) -> str:
    path = tmp_path / name
    path.write_text(script, encoding="utf-8")
    result = subprocess.run([NODE, str(path)], check=False,
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return result.stdout


def _between(text: str, start: str, end: str) -> str:
    return text.split(start, 1)[1].split(end, 1)[0]


def test_json_http_error_and_static_run_selection_are_explicit(tmp_path):
    api = (STATIC / "api.js").read_text(encoding="utf-8")
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    run_bar = "function runBar()" + _between(dock, "function runBar()", "/* Половина «Падения»")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
global.document = {{
  documentElement: {{}},
  querySelector: () => null,
  getElementById: () => null,
}};
global.navigator = {{}};
global.MutationObserver = class {{ constructor(fn) {{}} observe() {{}} }};
global.XMLHttpRequest = function () {{}};
global.XMLHttpRequest.prototype.open = function () {{}};
global.fetch = async () => ({{ok: false, status: 404,
  json: async () => ({{detail: 'сохранённый прогон не найден'}})}});
{api}
(async () => {{
  await assert.rejects(vehaApi.tests('', '', 400, 'missing'),
    /HTTP 404 — сохранённый прогон не найден/);

  document.querySelector = (q) => q === 'meta[name="veha-mode"]'
    ? {{content: 'static'}} : null;
  {api}
  await assert.rejects(vehaApi.graph(false, 'not-exported'), /один прогон/);
  await assert.rejects(vehaApi.tests('', '', 400, 'not-exported'), /один прогон/);
  assert.throws(() => vehaApi.attachmentImage('same.png', 'not-exported'), /один прогон/);

  const esc = (s) => String(s ?? '');
  const num = (v) => Number(v);
  const ms = (v) => String(v);
  const g = {{run: {{runKey: 'ui'}}, savedRuns: [{{key: 'api'}}, {{key: 'ui'}}]}};
  const RS = {{run: ''}};
  const reportChip = () => '';
  {run_bar}
  const html = runBar();
  assert(!html.includes('data-run-select'));
  assert(html.includes('Статический снимок содержит один прогон'));
  process.stdout.write('ok');
}})().catch((e) => {{ console.error(e); process.exitCode = 1; }});
"""
    assert _run(tmp_path, "api-errors.js", script) == "ok"


def test_deferred_filters_attachments_and_404_preserve_current_state(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    state = "const RS =" + _between(
        dock, "const RS =", "/* ------------------------------------------------------------------- live */")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
let g = {{marker: 'old graph'}};
let tab = 'run';
function render() {{}}
const esc = (s) => String(s ?? '');
{state}
(async () => {{
  const pending = [];
  vehaApi = {{
    tests(status, q, limit, run) {{
      return new Promise((resolve) => pending.push({{status, q, run, resolve}}));
    }},
  }};
  RS.status = ''; RS.q = 'first'; RS.run = 'run-a';
  const oldTests = loadTests();
  RS.status = 'failed'; RS.q = 'second'; RS.run = 'run-b';
  const newTests = loadTests();
  assert.deepEqual(pending.map((p) => [p.status, p.q, p.run]), [
    ['', 'first', 'run-a'], ['failed', 'second', 'run-b']]);
  pending[1].resolve({{tests: [{{file: 'new.json'}}], total: 1}});
  await newTests;
  pending[0].resolve({{tests: [{{file: 'old.json'}}], total: 1}});
  await oldTests;
  assert.deepEqual(RS.tests, [{{file: 'new.json'}}]);

  // graph уже переключил шапку на B, а tests упал: список A не должен остаться.
  RS.tests = [{{file: 'a.json'}}]; RS.total = 1; RS.run = 'run-a';
  vehaApi.graph = async () => ({{run: {{runKey: 'run-b'}}}});
  await selectRun('run-b');
  assert.equal(RS.run, 'run-b');
  assert.equal(g.run.runKey, 'run-b');
  assert.deepEqual(RS.tests, []);
  assert.equal(RS.total, 0);
  let requestedRun = '';
  vehaApi.tests = async (status, q, limit, run) => {{
    requestedRun = run;
    return {{tests: [{{file: 'b.json'}}], total: 1}};
  }};
  await loadTests();
  assert.equal(requestedRun, 'run-b');
  assert.equal(RS.run, g.run.runKey);
  assert.deepEqual(RS.tests, [{{file: 'b.json'}}]);
  vehaApi.tests = async () => {{ throw new Error('HTTP 500 — raw unavailable'); }};
  await loadTests();
  assert.deepEqual(RS.tests, []);
  assert.equal(RS.total, 0);
  assert.match(RS.error, /список тестов не прочитан.*HTTP 500/);

  const oldGraph = g;
  const oldDetail = {{test: {{name: 'keep'}}}};
  RS.detail = oldDetail; RS.open = 'old.json'; RS.run = 'run-b';
  vehaApi.graph = async () => {{ throw new Error('HTTP 404 — нет прогона'); }};
  await selectRun('missing');
  assert.equal(g, oldGraph);
  assert.equal(RS.detail, oldDetail);
  assert.equal(RS.run, 'run-b');
  assert.match(RS.error, /прогон не открыт.*HTTP 404/);

  vehaApi.test = async () => {{ throw new Error('HTTP 404 — нет теста'); }};
  await openTest('missing.json');
  assert.equal(RS.detail, oldDetail);
  assert.match(RS.error, /тест не открыт.*HTTP 404/);
  await openTest('requirement.json', true);
  assert.equal(RS.detail, oldDetail);
  assert.match(RS.error, /Тест из требования недоступен/);

  const attachments = [];
  vehaApi.attachment = (source, run) => new Promise((resolve) =>
    attachments.push({{source, run, resolve}}));
  RS.open = 'test-a'; RS.run = 'run-a';
  const oldAttachment = openAttachment('old.txt', 'old');
  RS.open = 'test-b'; RS.run = 'run-b';
  const newAttachment = openAttachment('new.txt', 'new');
  attachments[1].resolve({{text: 'new attachment', size: 3}});
  await newAttachment;
  attachments[0].resolve({{text: 'old attachment', size: 3}});
  await oldAttachment;
  assert.equal(RS.att.text, 'new attachment');
  assert.equal(RS.attName, 'new');
  assert.deepEqual(attachments.map((a) => [a.source, a.run]), [
    ['old.txt', 'run-a'], ['new.txt', 'run-b']]);
  process.stdout.write('ok');
}})().catch((e) => {{ console.error(e); process.exitCode = 1; }});
"""
    assert _run(tmp_path, "run-state.js", script) == "ok"


def test_requirement_navigation_marks_incompatible_test_explicitly():
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    listener = dock.split("dockBody.querySelectorAll('[data-req-test]')", 1)[1]
    assert "openTest(el.dataset.reqTest, true);" in listener
    assert "Тест из требования недоступен в выбранном сохранённом прогоне" in dock
    assert 'class="warn" role="alert">${esc(RS.error)}' in dock


def test_runner_scope_from_api_drives_both_badge_and_filter(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    runner_view = "const RN =" + _between(dock, "const RN =", "/* Одна строка о записи истории")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
window.vehaApi = {{isStatic: false, OFFLINE: 'offline', offline: () => ''}};
const esc = (s) => String(s ?? '');
const num = (v) => Number(v);
const ms = (v) => String(v);
const pct = (v) => String(v);
const historyLine = () => '';
const trendLine = () => '';
const loadRunner = () => {{}};
{runner_view}
RN.loaded = true;
RN.suites = [
  {{key: 'browser', label: 'Browser', args: ['tests/ui'], scope: 'ui', browser: true}},
  {{key: 'api', label: 'API', args: ['tests/api'], scope: 'api', browser: false}},
];
RN.mapScope = 'ui';
const ui = viewRunner();
assert(ui.includes('Browser'));
assert(ui.includes('<span class="chip">UI</span>'));
assert(!ui.includes('data-run="api"'));
assert(ui.includes('1 из 2'));
RN.mapScope = 'api';
const api = viewRunner();
assert(!api.includes('data-run="browser"'));
assert(api.includes('data-run="api"'));
assert(api.includes('<span class="chip">API</span>'));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "runner-scope.js", script) == "ok"


def test_refresh_keeps_selected_run_and_does_not_fallback_when_it_disappears(tmp_path):
    atlas = (STATIC / "atlas.js").read_text(encoding="utf-8")
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    # Автозагрузку отключаем, а настоящие refresh-обработчик и IIFE dock исполняем целиком.
    # Доступ к RS нужен только для наблюдения за состоянием; atlas его не получает.
    atlas = atlas.replace("load(false);", "")
    dock = dock.rsplit("}());", 1)[0] + "window.__dockTest = { RS };\n}());"
    script = f"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const calls = [];
const graph = {{
  nodes: [], edges: [], edgeSets: {{}}, screens: [], domains: [], layers: [],
  run: {{runKey: 'run-a', failures: []}}, savedRuns: [], coverage: {{summary: {{}}}}, meta: {{}},
  artifacts: {{artifacts: []}}, collected: {{}},
}};
const elements = new Map();
function element(id) {{
  if (elements.has(id)) return elements.get(id);
  const listeners = {{}};
  const el = {{
    id, dataset: {{}}, style: {{}}, listeners, clientWidth: 1200, clientHeight: 800,
    innerHTML: '', textContent: '', value: '', hidden: false,
    classList: {{add() {{}}, remove() {{}}, toggle() {{}}, contains() {{ return false; }}}},
    addEventListener(type, fn) {{ (listeners[type] ||= []).push(fn); }},
    querySelectorAll() {{ return []; }}, querySelector() {{ return null; }},
    setAttribute() {{}}, removeAttribute() {{}}, contains() {{ return false; }},
    getContext() {{ return {{}}; }}, focus() {{}}, blur() {{}},
  }};
  elements.set(id, el);
  return el;
}}
const documentListeners = {{}};
const document = {{
  documentElement: {{}}, activeElement: {{tagName: 'BODY'}},
  getElementById: element, querySelectorAll() {{ return []; }}, querySelector() {{ return null; }},
  addEventListener(type, fn) {{ (documentListeners[type] ||= []).push(fn); }},
  dispatchEvent(event) {{ (documentListeners[event.type] || []).forEach((fn) => fn(event)); }},
}};
const context = {{
  console, document, setTimeout, clearTimeout,
  location: {{hash: ''}}, history: {{pushState() {{}}}},
  CustomEvent: class {{ constructor(type, init) {{ this.type = type; this.detail = init.detail; }} }},
  getComputedStyle: () => ({{getPropertyValue: () => ''}}),
  matchMedia: () => ({{matches: false, addEventListener() {{}}}}),
  Map2D: new Proxy({{cov: () => 'none'}}, {{get(target, key) {{
    return key in target ? target[key] : () => {{}};
  }}}}),
  vehaDashboard: {{
    render: () => '',
    sources: () => [],
    liveSummary: () => ({{text: '', note: '', bad: false, unknown: false}}),
    latestBugs: () => '',
  }},
  vehaApi: {{
    isStatic: false,
    graph: async (refresh, run) => {{ calls.push([refresh, run]); return graph; }},
    coverageAverage: () => ({{value: null, reason: ''}}),
    offline: () => '',
    liveContainers: async () => ({{}}),
    liveMrs: async () => ({{}}),
    testCases: async () => ({{items: [], summary: {{}}}}),
  }},
}};
context.window = context;
context.addEventListener = () => {{}};
vm.createContext(context);
vm.runInContext({atlas!r}, context, {{filename: 'atlas.js'}});
vm.runInContext({dock!r}, context, {{filename: 'dock.js'}});
(async () => {{
  const RS = context.__dockTest.RS;
  RS.run = 'run-a';
  const refresh = elements.get('refresh').listeners.click[0];
  const target = elements.get('refresh');
  await refresh({{target}});
  assert.deepEqual(calls, [[true, 'run-a']]);
  const old = context.atlas.graph;
  context.vehaApi.graph = async (refresh, run) => {{
    calls.push([refresh, run]);
    throw new Error('HTTP 404 — сохранённый прогон удалён');
  }};
  await refresh({{target}});
  assert.deepEqual(calls[1], [true, 'run-a']);
  assert.equal(context.atlas.graph, old);
  assert.equal(RS.run, 'run-a');
  assert.match(RS.error, /данные не обновлены: Error: HTTP 404/);
  assert(elements.get('dock-body').innerHTML.includes('данные не обновлены'));
  assert(target.disabled === false);
  process.stdout.write('ok');
}})().catch((e) => {{ console.error(e); process.exitCode = 1; }});
"""
    assert _run(tmp_path, "refresh-run.js", script) == "ok"
    assert "RS.error" not in atlas and "openTab(" not in atlas



def test_live_browser_pins_mrs_and_log_to_containers_generation(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    live_state = "const LV =" + _between(dock, "const LV =", "function viewLive()")
    load_live = "async function loadLive()" + _between(
        dock, "async function loadLive()", "function scheduleLive()")
    load_log = "async function loadContainerLog(cid)" + _between(
        dock, "async function loadContainerLog(cid)",
        "/* ---------------------------------------------------------------- раннер */")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
const calls = [];
const rendered = [];
let tab = 'live';
const AT = () => ({{setContainerState: (c) => rendered.push(c.generation)}});
const render = () => {{}};
const scheduleLive = () => {{}};
window.vehaApi = {{
  isStatic: false,
  liveContainers: async () => {{
    calls.push(['containers', undefined]);
    return {{generation: 'gold', containers: [{{id: 'api'}}]}};
  }},
  liveMrs: async (generation) => {{
    calls.push(['mrs', generation]);
    return {{generation, mrs: []}};
  }},
  liveContainerLog: async (cid, generation) => {{
    calls.push(['log', cid, generation]);
    return {{generation, lines: ['old']}};
  }},
}};
{live_state}
LV.logs = {{lines: ['stale']}};
LV.logOf = 'old-container';
{load_live}
{load_log}
(async () => {{
  await loadLive();
  assert.deepEqual(calls, [['containers', undefined], ['mrs', 'gold']]);
  assert.deepEqual(rendered, ['gold']);
  assert.equal(LV.generation, 'gold');
  assert.equal(LV.mrs.generation, 'gold');
  assert.equal(LV.logs, null);
  assert.equal(LV.logOf, '');

  await loadContainerLog('api');
  assert.deepEqual(calls[2], ['log', 'api', 'gold']);
  assert.equal(LV.logs.generation, 'gold');
  assert.deepEqual(LV.logs.lines, ['old']);
  process.stdout.write('ok');
}})().catch((e) => {{ console.error(e); process.exitCode = 1; }});
"""
    assert _run(tmp_path, "live-generation.js", script) == "ok"


def test_dashboard_separates_partial_run_map_sources_and_static_selection(tmp_path):
    dashboard = (STATIC / "dashboard.js").read_text(encoding="utf-8")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
{dashboard}
const savedRuns = Array.from({{length: 5}}, (_, i) => ({{
  key: `run-${{i}}`, suite: `suite-${{i}}`, startedAt: Date.now() / 1000 + i,
  total: 10, passed: 8, failed: 1, broken: 1, skipped: 1,
}}));
const graph = {{
  meta: {{partialRun: true, nodes: 280, edges: 88}},
  run: {{runKey: 'run-4', suite: 'suite-4', startedAt: 1700000004000,
        total: 126, passed: 125, failed: 0, broken: 0, skipped: 1}},
  savedRuns,
  coverage: {{summary: {{avg: 31.29, endpoints: 114}}}},
  artifacts: {{scope: {{system: 'shop', env: 'test'}}, artifacts: [
    {{kind: 'specs.requirements', state: 'missing', problems: []}},
    {{kind: 'runner.history', state: 'ok', collectedAt: '2026-11-29T11:07:52+00:00', problems: []}},
  ]}},
  nodes: [], edges: [],
}};
const html = vehaDashboard.render(graph, {{isStatic: false}});
assert(html.includes('Актуальное покрытие'));
assert(html.includes('накопленные наблюдения'));
assert(html.includes('31.29 %'));
assert(html.includes('failed 1 · broken 1 · skipped 1'));
assert(html.includes('280 / 88'));
assert(html.includes('Нет данных') || html.includes('нет данных'));
assert(html.includes('shop/test'));
assert.equal((html.match(/data-dashboard-run=/g) || []).length, 9);
assert(html.includes('Требует внимания'));
assert(html.includes('Динамика прогонов'));
assert(!html.includes('undefined') && !html.includes('NaN'));

const staticHtml = vehaDashboard.render(graph, {{isStatic: true}});
assert(!staticHtml.includes('data-dashboard-run'));
assert(staticHtml.includes('Статический снимок содержит один прогон'));
const failedHtml = vehaDashboard.render(
  {{...graph, meta: {{...graph.meta, partialRun: false}}, run: {{...graph.run, failed: 1}}}},
  {{isStatic: false}});
assert(failedHtml.includes('id="home-overall-state"'));
assert(failedHtml.includes('Считаю наблюдения'), 'общий статус ждёт сводку кейсов, а не выбранный run');

const live = vehaDashboard.liveSummary(
  {{total: 3, down: 1, restarting: 1, containers: []}},
  {{enabled: false, mrs: []}});
assert.equal(live.text, '2 / 3 доступны');
assert.equal(live.bad, true);
assert.match(live.note, /MR: источник выключен/);
process.stdout.write('ok');
"""
    assert _run(tmp_path, "dashboard.js", script) == "ok"


def test_dashboard_bridge_selects_runs_and_maps_sources_to_real_tabs(tmp_path):
    atlas = (STATIC / "atlas.js").read_text(encoding="utf-8")
    render = "function renderDashboard()" + _between(
        atlas, "function renderDashboard()", "/* Без выбранного узла панель")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
let G = {{}};
let dashboardRequest = 0;
const transitions = [];
const selected = [];
function goSection(tab) {{ transitions.push(tab); }}
function control(dataset) {{
  const listeners = {{}};
  return {{dataset, disabled: false,
    addEventListener(type, fn) {{ listeners[type] = fn; }},
    click: async function () {{ await listeners.click(); }} }};
}}
const all = control({{}});
const req = control({{dashboardSection: 'req'}});
const sys = control({{dashboardSection: 'sys'}});
const run = control({{dashboardRun: 'run-b'}});
const host = {{
  innerHTML: '',
  querySelector(selector) {{ return selector === '[data-dashboard-all]' ? all : null; }},
  querySelectorAll(selector) {{
    if (selector === '[data-dashboard-section]') return [req, sys];
    if (selector === '[data-dashboard-run]') return [run];
    return [];
  }},
}};
global.document = {{getElementById: (id) => id === 'dock-body' ? host : null}};
window.vehaDashboard = {{render: () => ''}};
window.vehaApi = {{isStatic: false}};
window.vehaDock = {{selectRun: async (key) => {{ selected.push(key); }}}};
{render}
(async () => {{
  renderDashboard();
  await all.click();
  await req.click();
  await sys.click();
  await run.click();
  assert.deepEqual(transitions, ['runner', 'specs', 'sources']);
  assert.deepEqual(selected, ['run-b']);
  assert.equal(run.disabled, false);
  process.stdout.write('ok');
}})().catch((e) => {{ console.error(e); process.exitCode = 1; }});
"""
    assert _run(tmp_path, "dashboard-bridge.js", script) == "ok"


def test_run_report_filters_groups_slow_attachments_and_collapse(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    helpers = "function reportGroupKey(t)" + _between(dock, "function reportGroupKey(t)", "function reportBody()")
    detail_signature = ("function renderTestDetail(detail = RS.detail, "
                        "attachment = RS.att, attachmentName = RS.attName)")
    body = "function reportBody()" + _between(dock, "function reportBody()", detail_signature)
    script = f"""
const assert = require('node:assert/strict');
const esc = (s) => String(s ?? '');
const num = (v) => Number(v);
let RS = {{
  status: '', q: '', tests: [
    {{file: 'a1.json', nodeid: 'api/a.py::test_a', name: 'test_a', status: 'failed', ms: 250,
      feature: 'A', attachments: ['a.txt']}},
    {{file: 'a2.json', nodeid: 'api/a.py::test_b', name: 'test_b', status: 'broken', ms: 50,
      feature: 'A', attachments: []}},
    {{file: 'b1.json', nodeid: 'api/b.py::test_c', name: 'test_c', status: 'passed', ms: 500,
      feature: 'B', attachments: ['b.txt']}},
    {{file: 'b2.json', nodeid: 'api/b.py::test_d', name: 'test_d', status: 'skipped', ms: 10,
      feature: 'B', attachments: []}},
  ],
  total: 4, loaded: true, open: null, detail: null,
  groupBy: 'file', slowMs: 0, hasAttachments: false, sort: 'status', collapsed: new Set(),
}};
function loadTests() {{ throw new Error('не вызывается'); }}
function renderTestDetail() {{ return ''; }}
{helpers}
{body}
RS.status = 'issues';
assert.deepEqual(reportFilteredTests().map((t) => t.name), ['test_a', 'test_b']);
RS.status = '';
RS.slowMs = 100;
assert.deepEqual(reportFilteredTests().map((t) => t.name), ['test_a', 'test_c']);
RS.hasAttachments = true;
assert.deepEqual(reportFilteredTests().map((t) => t.name), ['test_a', 'test_c']);
RS.q = 'test_c';
assert.deepEqual(reportFilteredTests().map((t) => t.name), ['test_c']);

RS.q = ''; RS.slowMs = 0; RS.hasAttachments = false;
let html = reportBody();
assert(html.includes('data-rgroup="api/a.py"'));
assert(html.includes('2 проблем'));
assert(html.includes('test_a'));
RS.collapsed.add('api/a.py');
html = reportBody();
assert(!html.includes('test_a'));
assert(html.includes('aria-expanded="false"'));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "run-report.js", script) == "ok"


def test_hash_navigation_preserves_tabs_and_back_context(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    routing = "/* Адрес раздела" + _between(dock, "/* Адрес раздела", "/* Переход на другую вкладку")
    go = "function go(next)" + _between(dock, "function go(next)", "/* ------------------------------------------------------------------ рендер */")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
global.location = {{hash: ''}};
const pushed = [];
global.history = {{pushState: (state, title, url) => {{ pushed.push(url); location.hash = url; }}}};
global.TABS = [['overview'], ['links'], ['run']];
const SECTIONS = [['cov', 'Покрытие', [['overview', 'Обзор']]],
                  ['sys', 'Система', [['links', 'Связи']]]];
const sectionOf = (key) => key === 'links' ? 'sys' : 'cov';
let tab = 'map', section = 'map', trail = [];
const lastTab = {{cov: 'overview', sys: 'links'}};
global.document = {{querySelectorAll: () => []}};
const shown = [];
function showSection(next, updateUrl) {{ shown.push([next, updateUrl]); }}
window.addEventListener = () => {{}};
{routing}
{go}
go('run');
assert.equal(location.hash, '#/run');
assert.deepEqual(pushed, ['#/run']);
assert.deepEqual(trail, ['map']);
trail = ['links'];
location.hash = '#/links';
applyHash();
assert.equal(tab, 'links');
assert.equal(section, 'sys');
assert.deepEqual(shown, [['sys', false]]);
assert.deepEqual(trail, []);
writeHash('links');
assert.deepEqual(pushed, ['#/run'], 'повторный адрес не создаёт history entry');
process.stdout.write('ok');
"""
    assert _run(tmp_path, "hash-navigation.js", script) == "ok"


def test_coverage_overview_keeps_partial_scope_explicit(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    overview = "function viewOverview()" + _between(
        dock, "function viewOverview()", "/* -------------------------------------------------------------- эндпоинты */")
    script = f"""
const assert = require('node:assert/strict');
const esc = (s) => String(s ?? '');
const num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
const pct = (v) => String(v ?? '—');
const ms = (v) => String(v ?? '—');
const covColor = () => 'color';
const g = {{
  meta: {{partialRun: true, endpoints: 20}},
  run: {{runKey: 'run-api', suite: 'api_shard', total: 10, passed: 8,
        failed: 1, broken: 0, skipped: 1, startedAt: 1700000000000}},
  savedRuns: [{{snapshot: 'run-api', mapScope: 'api'}}],
  coverage: {{summary: {{avg: 31.29, endpoints: 20, full: 2, partial: 8, empty: 10}}, runs: {{}}}},
}};
{overview}
coverageBasis = 'selected';
const html = viewOverview();
assert(html.includes('Частичный прогон'));
assert(html.includes('не общий KPI системы'));
assert(html.includes('Область: <b>api</b>'));
assert(html.includes('api_shard'));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "coverage-scope.js", script) == "ok"


def test_system_links_separate_structure_similarity_direction_and_evidence(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    links = _between(dock, "let linkKind = '';", "/* ---------------------------------------------------------------- пробелы */")
    script = f"""
const assert = require('node:assert/strict');
const esc = (s) => String(s ?? '');
const num = (v) => Number(v);
const g = {{
  nodes: [{{id: 'ui:a', label: 'Button'}}, {{id: 'api:a', label: 'GET /a'}},
          {{id: 'api:b', label: 'GET /b'}}],
  edgeSets: {{
    structure: [{{source: 'ui:a', target: 'api:a', kind: 'calls', evidence: 'measured'}}],
    coverage: [{{source: 'api:a', target: 'api:b', kind: 'gap', w: 3}}],
    tests: [],
  }},
}};
global.Map2D = {{evidence: (e) => e.evidence || 'inferred'}};
let linkKind = '';
{links}
let html = viewLinks();
assert(html.includes('data-lset="structure"'));
assert(html.includes('data-node="api:a"'));
assert(html.includes('data-node="ui:a"'));
assert(html.includes('aria-label="направление"'));
assert(html.includes('снято на прогоне'));
assert(!html.includes('одинаковые пробелы оси B</td>'));
linkSet = 'coverage';
html = viewLinks();
assert(html.includes('одинаковые пробелы оси B'));
assert(html.includes('выведено'));
assert(html.includes('<td class="num">3</td>'));
assert(!html.includes('кнопка → эндпоинт</td>'));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "system-links.js", script) == "ok"


def test_ring3d_layout_preserves_every_node_and_radial_levels(tmp_path):
    ring = (STATIC / "ring3d.js").read_text(encoding="utf-8")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
{ring}
const graph = {{nodes: [
  {{id: 'api:a', layer: 'api', label: 'GET /a', meta: {{service: 'A'}}}},
  {{id: 'api:b', layer: 'api', label: 'GET /b', meta: {{service: 'A'}}}},
  {{id: 'topic:x', layer: 'bus', kind: 'topic', label: 'topic.x', meta: {{}}}},
  {{id: 'screen:home', kind: 'screen', label: 'Home', meta: {{}}}},
  {{id: 'control:save', kind: 'control', label: 'Save', meta: {{}}}},
  {{id: 'svc:other', layer: 'service', kind: 'service', label: 'Other', meta: {{}}}},
]}};
const scene = Ring3D.layout(graph, (n) => n.kind === 'topic' ? 'disc' : 'building');
assert.equal(scene.nodes.length, graph.nodes.length);
assert.equal(new Set(scene.nodes.map((n) => n.id)).size, graph.nodes.length);
assert.equal(scene.groups.length, 1);
assert.equal(scene.groups[0].key, 'A');
assert.equal(scene.groups[0].items.length, 2);
const byId = Object.fromEntries(scene.nodes.map((n) => [n.id, n]));
const radius = (n) => Math.hypot(n.x, n.z);
assert(Math.abs(radius(byId['api:a']) - scene.outer) < 0.001);
assert.equal(byId['api:a'].y, -22);
assert(Math.abs(radius(byId['topic:x']) - scene.inner * 0.92) < 0.001);
assert.equal(byId['topic:x'].shape, 'disc');
assert.equal(byId['topic:x'].zone, 'ring:bus');
assert.equal(byId['topic:x'].y, -72);
assert(Math.abs(radius(byId['screen:home']) - scene.outer * 1.3) < 0.001);
assert.equal(byId['screen:home'].shape, 'cube');
assert.equal(byId['screen:home'].y, 12);
assert.equal(byId['control:save'].shape, 'building');
assert(Math.abs(radius(byId['svc:other']) - scene.inner * 0.2) < 0.001);
assert.equal(byId['svc:other'].zone, 'ring:core');
assert.equal(byId['svc:other'].y, -108);
assert.deepEqual(scene.levels, ['core', 'storage', 'bus', 'api', 'screens']);
assert.equal(Ring3D.anchors(scene).length, 5);
assert(scene.nodes.every((n) => [n.x, n.y, n.z].every(Number.isFinite)));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "ring3d.js", script) == "ok"



def test_home_dashboard_scopes_requirements_to_partial_run(tmp_path):
    dashboard = (STATIC / "dashboard.js").read_text(encoding="utf-8")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
{dashboard}
const graph = {{
  meta: {{partialRun: true}}, run: {{suite: 'ui', total: 8, passed: 8}},
  savedRuns: [], coverage: {{summary: {{}}}}, artifacts: {{artifacts: []}},
  specs: {{requirements: [{{id: 'REQ-1', testCount: 0}}]}}, nodes: [], edges: [],
}};
const html = vehaDashboard.render(graph, {{isStatic: false}});
assert(html.includes('Требования · этот прогон'));
assert(html.includes('1 требование вне выбранного прогона'));
assert(html.includes('не оценка всей базы'));
assert(!html.includes('1 требование без связанных тестов'));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "home-requirements.js", script) == "ok"


def test_atlas_all_links_is_explicit_and_limited_to_links_layer(tmp_path):
    atlas = (STATIC / "atlas.js").read_text(encoding="utf-8")
    display_chain = "function displayChain(focus)" + _between(
        atlas, "function displayChain(focus)", "/* ------------------------------------------------- «Объём»: сцена")
    script = f"""
const assert = require('node:assert/strict');
let layerMode = 'links', showAllLinks = true;
const edgeList = [{{source: 'a', target: 'b'}}, {{source: 'b', target: 'c'}}];
const Map2D = {{edgesToChain: (id, edges) => ({{id, edges}})}};
function currentChain(id) {{ return {{id, edges: ['selected']}}; }}
{display_chain}
assert.deepEqual(displayChain(null).edges, edgeList);
layerMode = 'coverage';
assert.equal(displayChain(null), null);
layerMode = 'links';
assert.deepEqual(displayChain({{id: 'a'}}).edges, ['selected']);
process.stdout.write('ok');
"""
    assert _run(tmp_path, "atlas-all-links.js", script) == "ok"


def test_atlas_layer_statuses_and_home_default_are_explicit(tmp_path):
    map2d = (STATIC / "map2d.js").read_text(encoding="utf-8")
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    index = (STATIC / "index.html").read_text(encoding="utf-8")
    statuses = "function cov(n)" + _between(map2d, "function cov(n)", "/* Происхождение связи.")
    script = f"""
const assert = require('node:assert/strict');
{statuses}
assert.equal(runCov({{meta: {{runStatus: 'failed'}}}}), 'run-fail');
assert.equal(runCov({{meta: {{runStatus: 'broken'}}}}), 'run-fail');
assert.equal(runCov({{meta: {{runStatus: 'passed'}}}}), 'ok');
assert.equal(runCov({{meta: {{runStatus: 'none'}}}}), 'unseen');
process.stdout.write('ok');
"""
    assert _run(tmp_path, "atlas-statuses.js", script) == "ok"
    assert "linksLayer ? 'none'" in map2d
    assert "state.layerMode === 'tests'" in map2d
    assert "if (!applyHash()) showSection('home', false);" in dock
    assert "['sources', 'Источники']" in dock
    assert '<section class="view-map" id="view-map" hidden>' in index
    assert 'id="overview"' not in index



def test_dashboard_history_fallback_does_not_invent_selectable_snapshots(tmp_path):
    dashboard = (STATIC / "dashboard.js").read_text(encoding="utf-8")
    script = f"""
const assert = require('node:assert/strict');
global.window = global;
{dashboard}
const items = vehaDashboard.historyItems([{{
  suite: 'nightly', label: 'Ночной', startedAt: 1700000000,
  total: 10, passed: 7, failed: 2, broken: 1, skipped: 0,
}}]);
assert.equal(items.length, 1);
assert.equal(items[0].suiteLabel, 'Ночной');
assert.equal(items[0].key, '', 'история runner не является snapshot для selectRun');
const trend = document.getElementById('home-trend-data');
process.stdout.write('ok');
"""
    # Отдельно проверяем данные и сам fallback-контракт, без DOM в Node.
    assert "fillHistory" in dashboard
    assert "recentRuns({ savedRuns: items, run: {} }, true)" in dashboard
    assert "runTrend({ savedRuns: items }, true)" in dashboard
    # Выполняем только mapping; DOM в этом тесте не нужен.
    script = script.replace("const trend = document.getElementById('home-trend-data');\n", "")
    assert _run(tmp_path, "dashboard-history.js", script) == "ok"



def test_atlas_scene_and_links_share_section_without_losing_node_navigation(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    show_section = "function showSection(next" + _between(
        dock, "function showSection(next", "/* Переход на подраздел")
    script = f"""
const assert = require('node:assert/strict');
let section = 'home', tab = 'links';
const lastTab = {{map: 'map'}};
const SECTIONS = [['map', 'Атлас', [['map', 'Сцена'], ['links', 'Связи']]]];
const views = {{map: {{hidden: true}}, page: {{hidden: false, dataset: {{}}, scrollTop: 0}}}};
global.document = {{
  getElementById: (id) => id === 'view-map' ? views.map : views.page,
  querySelectorAll: () => [],
}};
let g = null;
function writeHash() {{}}
function AT() {{ return {{shown() {{ section = 'scene-shown'; }}}} }}
{show_section}
showSection('map', false, true);
assert.equal(views.map.hidden, true);
assert.equal(views.page.hidden, false);
showSection('map');
assert.equal(tab, 'map');
tab = 'links';
showSection('map', false, true);
assert.equal(views.map.hidden, true);
assert.equal(views.page.hidden, false);
showSection('map');
assert.equal(views.map.hidden, false);
assert.equal(tab, 'map');
process.stdout.write('ok');
"""
    assert _run(tmp_path, "atlas-scene-links.js", script) == "ok"



def test_coverage_overview_switches_cumulative_and_selected_run(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    overview = "function viewOverview()" + _between(
        dock, "function viewOverview()", "/* -------------------------------------------------------------- эндпоинты */")
    script = f"""
const assert = require('node:assert/strict');
const esc = (s) => String(s ?? '');
const num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
const pct = (v) => String(v ?? '—');
const ms = (v) => String(v ?? '—');
const covColor = () => 'color';
let coverageBasis = 'cumulative';
const g = {{
  meta: {{partialRun: true, endpoints: 20}},
  run: {{runKey: 'run-b', suite: 'ui', total: 8, passed: 8,
        failed: 0, broken: 0, skipped: 0, startedAt: 1700000000000}},
  savedRuns: [{{snapshot: 'run-b', mapScope: 'ui'}}],
  coverage: {{
    summary: {{avg: 75, endpoints: 20, full: 10, partial: 5, empty: 5,
              cumulative: true, runCount: 3, updatedAt: 1700000000}},
    missingTop: [], services: [],
    selected: {{summary: {{avg: 33, endpoints: 8, full: 1, partial: 2, empty: 5}}, runs: {{}}}},
  }},
}};
{overview}
let html = viewOverview();
assert(html.includes('Актуальное покрытие · накопленные наблюдения'));
assert(html.includes('>75<'));
assert(html.includes('3 прогонов'));
assert(html.includes('data-covbasis="selected"'));
coverageBasis = 'selected';
html = viewOverview();
assert(html.includes('Частичный прогон'));
assert(html.includes('>33<'));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "coverage-cumulative.js", script) == "ok"



def test_allure_links_only_target_published_snapshots(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    helpers = "function allureUrl(report, suite)" + _between(
        dock, "function allureUrl(report, suite)", "function viewRunner()")
    script = f"""
const assert = require('node:assert/strict');
{helpers}
assert.equal(allureUrl({{status: 'published', snapshot: 'run-a'}}, 'ui_smoke'),
  '/allure/ui_smoke/run-a/index.html');
assert.equal(allureUrl({{status: 'failed', snapshot: 'run-a'}}, 'ui_smoke'), '');
assert.equal(allureUrl({{status: 'published'}}, 'ui_smoke'), '');
process.stdout.write('ok');
"""
    assert _run(tmp_path, "allure-links.js", script) == "ok"



def test_endpoint_expands_inline_with_history_requirements_and_export(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    details = "function rowHtml(n)" + _between(
        dock, "function rowHtml(n)", "function downloadJson")
    script = f"""
const assert = require('node:assert/strict');
const esc = (s) => String(s ?? '');
const num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
const pct = (v) => String(v ?? '—') + '%';
const covColor = () => 'color';
const Map2D = {{cov: () => 'part'}};
const g = {{specs: {{requirements: [{{id: 'REQ-1', title: 'Users', nodes: ['api:a']}}]}}}};
{details}
const node = {{id: 'api:a', label: 'GET /users', meta: {{
  method: 'GET', path: '/users', service: 'users', subtype: 'GET LIST',
  coverage: 50, status: 'partial', executed: ['RequestDefault'], missing: ['RequestNotFound'],
  calls: 3, timing: {{}}, observed: [{{test: 'test_users', nodeid: 'a.py::test_users', status: 'passed'}}],
  lastRun: {{id: 'run-b', suite: 'smoke'}}, coverageRuns: ['run-a', 'run-b'],
}}}};
const html = rowHtml(node);
assert(html.includes('data-endpoint="api:a"'));
assert(html.includes('aria-expanded="false"'));
assert(html.includes('class="endpoint-detail" hidden'));
assert(!html.includes('data-node="api:a"'));
assert(html.includes('data-atlas-node="api:a"'));
assert(html.includes('data-export-node="api:a"'));
assert(html.includes('RequestDefault'));
assert(html.includes('RequestNotFound'));
assert(html.includes('2 прогонов'));
assert(html.includes('data-req-open="REQ-1"'));
assert(html.includes('data-run-q="a.py::test_users"'));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "endpoint-detail.js", script) == "ok"



def test_requirement_and_contract_are_master_detail_with_actions(tmp_path):
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    requirement = "function requirementDetail(r)" + _between(
        dock, "function requirementDetail(r)", "let _labels = null;")
    contract = "function contractParam(param)" + _between(
        dock, "function contractParam(param)", "/* -------------------------------------------------------------- требования")
    script = f"""
const assert = require('node:assert/strict');
const esc = (s) => String(s ?? '');
const num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
const HOW = {{direct: ['прямая ссылка', 'ok'], none: ['не проверено', '']}};
const nodeLabel = (id) => id;
{requirement}
{contract}
const req = requirementDetail({{
  id: 'REQ-1', title: 'Users', source: 'spec', path: ['API'], chars: 42,
  lead: 'полный текст требования', how: 'direct', testCount: 1,
  tests: [{{file: 'a.json', name: 'test_users', status: 'passed'}}],
  nodes: ['api:a'], missingApi: ['/missing'],
}});
assert(req.includes('полный текст требования'));
assert(req.includes('data-req-test="a.json"'));
assert(req.includes('data-atlas-node="api:a"'));
assert(req.includes('/missing'));
const detail = contractDetail({{id: 'api:a', meta: {{method: 'POST', path: '/users',
  contract: {{operationId: 'createUser', tags: ['users'],
    params: ['clientId', {{name: 'id', in: 'query', required: true}}],
    body: {{required: ['name']}}, responses: ['201', '400']}}}}}});
assert(detail.includes('createUser'));
assert(detail.includes('clientId'));
assert(detail.includes('id · query · обязательный'));
assert(!detail.includes('[object Object]'));
assert(detail.includes('data-atlas-node="api:a"'));
assert(detail.includes('201'));
process.stdout.write('ok');
"""
    assert _run(tmp_path, "requirement-contract.js", script) == "ok"



def test_palette_ranks_exact_prefix_substring_and_fuzzy_matches(tmp_path):
    atlas = (STATIC / "atlas.js").read_text(encoding="utf-8")
    score = "function paletteScore(command, query)" + _between(
        atlas, "function paletteScore(command, query)", "function runPalette")
    script = f"""
const assert = require('node:assert/strict');
{score}
assert.equal(paletteScore({{label: 'Прогон', kind: 'раздел'}}, 'прогон'), 0);
assert.equal(paletteScore({{label: 'Прогоны', kind: 'раздел'}}, 'прог'), 1);
assert.equal(paletteScore({{label: 'Запуск', kind: 'раздел'}}, 'раз'), 2);
assert.equal(paletteScore({{label: 'GET /users', kind: 'эндпоинт'}}, 'users'), 3);
assert.equal(paletteScore({{label: 'Требования', hint: 'REQ-1', kind: 'раздел'}}, 'req'), 4);
const fuzzy = paletteScore({{label: 'abcdef', kind: 'узел'}}, 'ace');
assert(fuzzy >= 5 && fuzzy < 6);
assert.equal(paletteScore({{label: 'abcdef', kind: 'узел'}}, 'zzz'), 99);
process.stdout.write('ok');
"""
    assert _run(tmp_path, "palette-score.js", script) == "ok"


def test_cases_overview_rerun_and_requirement_scroll_contracts(tmp_path):
    dashboard = (STATIC / "dashboard.js").read_text(encoding="utf-8")
    latest = "function latestBugs(payload, isStatic)" + _between(
        dashboard, "function latestBugs(payload, isStatic)", "function recentRuns")
    script = f"""
const assert = require('node:assert/strict');
const esc = (value) => String(value ?? '');
const dateText = () => 'сегодня';
{latest}
const html = latestBugs({{items: [{{
  name: 'flaky', status: 'failed', suiteLabel: 'API', runKey: 'run-b',
  file: 'result.json', nodeid: 'tests/test_demo.py::test_flaky', feature: 'Demo', observedAt: 1,
}}]}}, false);
assert(html.includes('data-dashboard-case="result.json"'));
assert(html.includes('data-case-run="run-b"'));
assert(html.includes('data-dashboard-rerun="tests/test_demo.py::test_flaky"'));
assert(html.includes('Актуальных багов нет') === false);
process.stdout.write('ok');
"""
    assert _run(tmp_path, "latest-bugs.js", script) == "ok"
    dock = (STATIC / "dock.js").read_text(encoding="utf-8")
    assert "['cases', 'Тест-кейсы']" in dock
    assert "function viewCases()" in dock
    assert "data-case-status" in dock
    assert "again.scrollTop = scrollTop" in dock
    assert "selected.focus({ preventScroll: true })" in dock
    assert "openCaseAttachment(el.dataset.att, el.dataset.attn)" in dock
    atlas = (STATIC / "atlas.js").read_text(encoding="utf-8")
    assert "testCases('issues', '', '', 6, 0)" in atlas
    assert "window.vehaDock.openCase" in atlas


def test_static_cases_open_the_single_exported_run(tmp_path):
    api = (STATIC / "api.js").read_text(encoding="utf-8")
    helper = "function filterCases(d, status, q, suite, limit, offset)" + _between(
        api, "function filterCases(d, status, q, suite, limit, offset)",
        "/* Кнопка действия, которому нужен сервер")
    script = f"""
const assert = require('node:assert/strict');
{helper}
const result = filterCases({{items: [
  {{name: 'one', status: 'failed', runKey: 'published-run'}},
  {{name: 'two', status: 'passed', runKey: '__current__'}},
]}}, '', '', '', 200, 0);
assert.deepEqual(result.items.map((item) => item.runKey), ['', '']);
process.stdout.write('ok');
"""
    assert _run(tmp_path, "static-cases.js", script) == "ok"
