/* Разделы Вехи: Покрытие, Система, Требования, Прогон — страницы рядом с картой.
 *
 * Числа не пересчитываем — берём готовые срезы coverage.json (те же, что в
 * coverage_report.html) и сводку прогона из allure-results. Раздел связан с
 * картой: фильтр таблицы гасит узлы на карте, клик по строке открывает узел
 * на карте с его цепочкой.
 */
'use strict';

// Обёртка обязательна: atlas.js держит в глобальной области `esc` и `CSS`
// (последняя перекрывает штатный window.CSS), иначе скрипт падает на загрузке.
(function () {
const AT = () => window.atlas;
const dockBody = document.getElementById('dock-body');
const dockNote = document.getElementById('dock-note');

let g = null;
let tab = 'home';
let section = 'home';      // home — обзор; map — Атлас; остальное — рабочие страницы
/* История переходов между вкладками: из «Обзора» кликом уходят в «Эндпоинты»,
 * из требования — в «Отчёт», и вернуться было некуда. */
const trail = [];
let selNode = '';          // что выделено на карте — подсвечиваем строку
let sortKey = 'coverage', sortDir = 1;
const F = { q: '', method: '', service: '', subtype: '', status: '', missing: '', run: '' };

/* Пять разделов в шапке: карта и четыре страницы, у каждой свои подразделы.
 * Подраздел — вид со своей разметкой (view*), раздел только выбирает, какой показать. */
const SECTIONS = [
  ['home', 'Обзор', [['home', 'Состояние']]],
  ['run', 'Прогоны', [['run', 'Выбранный прогон'], ['cases', 'Тест-кейсы'],
                      ['runner', 'Запуск и история'], ['log', 'Логи']]],
  ['cov', 'Покрытие', [['overview', 'Функциональное'],
                       ['requirementsCoverage', 'Требования'], ['loadCoverage', 'Нагрузка'],
                       ['endpoints', 'Эндпоинты'], ['services', 'По сервисам'], ['matrix', 'Методика']]],
  ['map', 'Атлас', [['map', 'Сцена'], ['links', 'Связи'], ['atlasEndpoints', 'Эндпоинты']]],
  ['req', 'Требования', [['specs', 'Требования'], ['contract', 'Контракт']]],
  ['sys', 'Система', [['live', 'Стенд и MR'], ['schema', 'Данные'],
                      ['sources', 'Источники'], ['plugins', 'Настройки']]],
];
const TABS = SECTIONS.flatMap(([, , tabs]) => tabs);
const sectionOf = (t) => (SECTIONS.find(([, , tabs]) => tabs.some(([k]) => k === t)) || ['home'])[0];
const lastTab = { home: 'home', cov: 'overview', map: 'map', sys: 'live', req: 'specs', run: 'run' };
// для палитры команд: разделы и подразделы
window.vehaSections = [['home', 'Обзор'], ['map', 'Атлас'], ['links', 'Атлас → Связи'],
  ['atlasEndpoints', 'Атлас → Эндпоинты']].concat(
  SECTIONS.filter(([key]) => !['home', 'map'].includes(key)).flatMap(([, label, tabs]) =>
    tabs.map(([k, l]) => [k, l === label ? l : `${label} → ${l}`])));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* Число из данных — только число: всё, что пришло строкой с разметкой, становится
 * пустотой, а не HTML. */
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : ''; };
/* Ссылка наружу — только http(s): `javascript:` в href из чужого снимка выполнился
 * бы в контексте вебморды. */
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '#');
const pct = (v) => (v == null || num(v) === '' ? '—' : `${Number(num(v).toFixed(2))} %`);
const covColor = (st) => (Object.hasOwn(COV_VAR, st) ? COV_VAR[st] : 'var(--unseen)');
const COV_VAR = { full: 'var(--ok)', partial: 'var(--part)',
  empty: 'var(--line-2)' };
const ms = (v) => (v == null ? '—' : v >= 1000 ? `${(v / 1000).toFixed(1)} с` : `${Math.round(v)} мс`);

/* ------------------------------------------------------------------ данные */
function endpoints() {
  return g.nodes.filter((n) => n.layer === 'api');
}

/* Один предикат на всё: и таблица, и сцена показывают один и тот же срез. */
function matches(n) {
  const m = n.meta || {};
  if (F.q) {
    const hay = `${n.label} ${m.service || ''} ${m.subtype || ''} ${(m.missing || []).join(' ')}`;
    if (!hay.toLowerCase().includes(F.q.toLowerCase())) return false;
  }
  if (F.method && m.method !== F.method) return false;
  if (F.service && (m.service || '—') !== F.service) return false;
  if (F.subtype && (m.subtype || '') !== F.subtype) return false;
  if (F.status && (m.status || 'unseen') !== F.status) return false;
  if (F.missing && !(m.missing || []).includes(F.missing)) return false;
  if (F.run && (m.runStatus || 'none') !== F.run) return false;
  return true;
}

function filtered() {
  const rows = endpoints().filter(matches);
  const dir = sortDir;
  rows.sort((a, b) => {
    const va = pick(a, sortKey), vb = pick(b, sortKey);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    return (typeof va === 'string' ? va.localeCompare(vb) : va - vb) * dir;
  });
  return rows;
}
function pick(n, key) {
  const m = n.meta || {};
  return { path: n.label, method: m.method, service: m.service, subtype: m.subtype,
    coverage: m.coverage, calls: m.calls, missing: (m.missing || []).length,
    p95: (m.timing || {}).msP95, fails: m.runFailed }[key];
}

function applyFilter() {
  const anyFilter = Object.values(F).some(Boolean);
  AT().setFilter(anyFilter ? matches : null);
  const total = endpoints().length, shown = endpoints().filter(matches).length;
  dockNote.textContent = anyFilter ? `фильтр: ${shown} из ${total}` : `${total} эндпоинтов`;
  renderActiveFilters();
  render();
}

/* Активные фильтры собраны в одном месте и снимаются по клику: иначе легко
 * забыть про включённый срез и удивляться, куда делись узлы. */
const F_LABEL = { q: 'поиск', method: 'метод', service: 'сервис', subtype: 'подтип',
                  status: 'покрытие', missing: 'нет TC', run: 'прогон' };
function renderActiveFilters() {
  const box = document.getElementById('active-filters');
  if (!box) return;
  const on = Object.entries(F).filter(([, v]) => v);
  if (!on.length) { box.innerHTML = '<span class="muted">фильтров нет</span>'; return; }
  box.innerHTML = on.map(([k, v]) =>
    `<button class="chip on" data-drop="${k}">${F_LABEL[k] || k}: ${esc(v)} ×</button>`
  ).join('') + '<button class="chip" data-drop="*">снять всё</button>';
  box.querySelectorAll('[data-drop]').forEach((el) => el.addEventListener('click', () => {
    if (el.dataset.drop === '*') Object.keys(F).forEach((k) => (F[k] = ''));
    else F[el.dataset.drop] = '';
    applyFilter();
  }));
}

/* ------------------------------------------------------------------- обзор */
function viewHome() {
  return window.vehaDashboard.render(g, { isStatic: window.vehaApi.isStatic });
}

function viewAtlasEndpoints() {
  return `<div class="page-heading"><div><h1>Эндпоинты Атласа</h1>
    <p>Тот же перечень, но с осознанным переходом к системной модели: раскройте строку,
      затем откройте узел в Атласе или экспортируйте его.</p></div></div>` + viewEndpoints();
}

const SOURCE_PURPOSE = {
  'contract.openapi': 'Операции, параметры, тело и коды API',
  'db.schema': 'Таблицы, колонки, ключи и размер базы',
  'db.effects': 'Какие данные изменяют тесты',
  'bus.flow': 'События и сообщения между сервисами',
  'containers.logs': 'Логи работы контейнеров',
  'specs.requirements': 'Требования и их связь с тестами',
  'ui.flow': 'Связи экранов и API',
  'load.profile': 'Нагрузка и деградация',
  'runner.history': 'История исходов и покрытия прогонов',
};
let sourceOpen = '';
function viewSources() {
  const rows = window.vehaDashboard.sources(g);
  const diagnostics = AT().diagnostics ? AT().diagnostics() : '';
  const scope = (g.artifacts || {}).scope || {};
  const ok = rows.filter((item) => item.state === 'ok').length;
  const bad = rows.filter((item) => !['ok', 'missing'].includes(item.state)
    || item.problems.length).length;
  return `<div class="page-heading"><div><h1>Источники данных</h1>
    <p>${esc(scope.system || 'система не выбрана')} / ${esc(scope.env || 'контур не выбран')}
      · ${ok} готовы · ${bad} с ошибками. Здесь видно происхождение каждого показателя.</p></div></div>
    ${diagnostics ? `<details class="source-notes"><summary>Технические предупреждения и оговорки</summary>
      <div class="notes">${diagnostics}</div></details>` : ''}
    <div class="tbl-wrap"><table class="tbl"><thead><tr>
      <th>Что читаем</th><th>Зачем</th><th>Состояние</th><th>Обновлено</th><th>Диагностика</th><th></th>
    </tr></thead><tbody>${rows.map((item) => `<tr>
      <td>${esc(item.label)}${item.optional ? ' <span class="chip">опционально</span>' : ''}</td>
      <td class="muted">${esc(SOURCE_PURPOSE[item.kind] || 'наблюдения проекта')}</td>
      <td><span class="chip ${item.state === 'ok' ? 'ok' : item.state === 'missing' ? '' : 'bad'}">${
        esc(item.stateLabel)}</span></td>
      <td class="muted">${esc(item.collectedAt || '—')}</td>
      <td>${esc(item.problems.join('; ') || (item.optional && item.state === 'missing'
        ? 'источник не подключён; остальные показатели доступны' : '—'))}</td>
      <td><button class="act sm" data-source-open="${esc(item.kind)}">${item.problems.length ? 'Причина' : 'Открыть'}</button></td>
    </tr>${sourceOpen === item.kind ? `<tr class="endpoint-detail"><td colspan="6"><section>
      <h3>${esc(item.label)}</h3><p>${esc(item.problems.join('; '))}</p>
      <p class="muted">Артефакт: ${esc(item.file || 'не найден')} · состояние: ${esc(item.stateLabel)}</p>
      <button class="act sm" data-source-open="${esc(item.kind)}">Скрыть</button></section></td></tr>` : ''}`).join('')}</tbody></table></div>`;
}

function dimensionCards() {
  const d = g.dimensions || {};
  const f = d.functional || {}, r = d.requirements || {}, l = d.load || {};
  const fs = f.summary || {};
  const card = (label, value, note, target, cls) => `<button class="ov-kpi ${cls || ''}"
    data-coverage-tab="${target}"><span class="ov-label">${esc(label)}</span>
    <span class="ov-value">${esc(value)}</span><span class="ov-note">${esc(note)}</span></button>`;
  const reqSecondary = num((r.confidence || {}).table) + num((r.confidence || {}).feature);
  return `<div class="ov-kpis coverage-dimensions">
    ${card('Функциональное', pct(f.score), f.measured
      ? `наблюдено ${pct(f.observedRatio)} · неизвестных ${num(fs.unknownOperations)}`
      : 'наблюдений нет', 'overview', f.score == null ? 'part' : '')}
    ${card('Требования', pct(r.score), r.measured
      ? `direct + anchor ${num(r.covered)}/${num(r.total)} · слабые связи ${reqSecondary}`
      : 'источник не подключён', 'requirementsCoverage', r.measured ? '' : 'part')}
    ${card('Нагрузка', pct(l.score), l.measured
      ? `${num(l.coveredOperations)}/${num(l.totalOperations)} операций · ${pluralRu(l.profiles, ['профиль', 'профиля', 'профилей'])}`
      : 'нет нагрузочных замеров', 'loadCoverage', l.measured ? '' : 'part')}
  </div>`;
}

let coverageBasis = 'cumulative';
function viewOverview() {
  const selectedCoverage = coverageBasis === 'selected'
    ? ((g.coverage || {}).selected || {}) : (g.coverage || {});
  const s = selectedCoverage.summary || {};
  const runs = selectedCoverage.runs || {};
  const r = g.run || {};
  // `summary.avg: null` — отчёт ничего не посчитал (partest 2.7.0 при `endpoints: 0`):
  // среднего нет, и разницы с прошлым прогоном тоже
  // (`num(null)` — 0, поэтому null проверяется отдельно)
  const noAvg = s.avg == null || num(s.avg) === '';
  const d = noAvg || runs.deltaCoverage == null || num(runs.deltaCoverage) === '' ? null
    : num(runs.deltaCoverage);
  const passRate = r.total ? Math.round((r.passed / r.total) * 100) : null;
  const saved = (g.savedRuns || []).find((item) =>
    (item.snapshot || item.key) === (r.runKey || r.key));
  const mapScope = (saved && saved.mapScope) || r.mapScope || '';
  const partial = coverageBasis === 'selected' && (g.meta || {}).partialRun === true;
  const cumulative = coverageBasis === 'cumulative';
  const context = `<div class="cov-context ${partial ? 'part' : ''}">
    <strong>${cumulative ? 'Актуальное покрытие · накопленные наблюдения'
      : `${partial ? 'Частичный прогон' : 'Выбранный прогон'} · ${esc(r.suiteLabel || r.suite || 'текущий')}`}</strong>
    <span>${cumulative
      ? `Выполненные проверки объединены без дублей: ${s.runCount == null
        ? 'история не размечена' : `${num(s.runCount)} прогонов`}. Обновлено ${esc(
        s.updatedAt ? new Date(s.updatedAt * 1000).toLocaleString('ru-RU') : 'время не записано')}.`
      : partial
        ? 'Это не общий KPI системы: покрытие относится только к области этого прогона.'
        : 'Покрытие и исходы тестов относятся к выбранному прогону.'}
      ${mapScope && !cumulative ? ` Область: <b>${esc(mapScope)}</b>.` : ''}</span></div>
    <div class="chips pad-b" role="group" aria-label="Основа покрытия">
      <button class="chip ${cumulative ? 'on' : ''}" data-covbasis="cumulative">Актуальное покрытие</button>
      <button class="chip ${!cumulative ? 'on' : ''}" data-covbasis="selected">Выбранный прогон</button>
    </div>`;

  const kpi = (label, value, sub, color) => `<div class="kpi">
    <div class="kv-label">${esc(label)}</div>
    <div class="kv-value" ${color ? `data-css="color:${color}"` : ''}>${value}</div>
    <div class="kv-sub">${sub || ''}</div></div>`;

  const stack = [['full', num(s.full) || 0, 'полное'],
                 ['partial', num(s.partial) || 0, 'частичное'],
                 ['empty', num(s.empty) || 0, 'пустое']];
  const stackTotal = stack.reduce((a, x) => a + (x[1] || 0), 0) || 1;

  const warn = r.runsFound > 1 ? `<div class="warn">
      В <code>allure-results</code> лежит ${num(r.runsFound)} прогона — показан только
      последний. Чтобы цифры были однозначными, чистите папку перед запуском:
      <code>rm -rf allure-results</code>.
    </div>` : '';

  const functional = (g.dimensions || {}).functional || {};
  const depth = (functional.summary || {}).depth || {};
  const ui = functional.ui || {};
  const functionalValue = functional.score == null ? s.avg : functional.score;
  const functionalNote = functional.measured
    ? `наблюдено ${pct(functional.observedRatio)} · unknown ${num((functional.summary || {}).unknownOperations)}`
    : `${num(s.endpoints)} эндпоинтов · ${s.runCount == null
      ? 'история не размечена' : `${num(s.runCount)} прогонов`} · накопленные наблюдения`;
  const dimensionHtml = typeof dimensionCards === 'function' ? dimensionCards() : '';
  const legacy = (functional.summary || {}).legacy;
  return context + warn + `<div class="grid-kpi">
    ${kpi(cumulative && functional.measured ? 'Методика · наблюденные'
      : cumulative ? 'Актуальное покрытие' : 'Покрытие прогона',
      cumulative ? pct(functionalValue) : pct(s.avg), cumulative ? functionalNote
        : noAvg && s.avg === null ? 'не посчитано'
        : d == null ? 'по методике'
        : `${d > 0 ? '▲' : '▼'} ${Math.abs(d)} п.п. к прошлому прогону`,
      d == null || d < 0 ? null : 'var(--ok)')}
    ${kpi('Глубина проверок', pct(depth.schemaPct), `status ${pct(depth.statusPct)} · values не измеряется`)}
    ${kpi('UI-наблюдения', num(ui.observations) || '—', 'подраздел функционального · процента нет')}
    ${legacy ? kpi('Legacy / 405', `${num(legacy.observedOperations)}/${num(legacy.observedOperations + legacy.unknownOperations)}`,
      'история, а не цель полного P1-набора') : ''}
    ${kpi('Эндпоинтов в отчёте', s.endpoints == null ? '—' : num(s.endpoints),
      `${num(g.meta.endpoints)} узлов на карте`)}
    ${kpi('Прогон', r.total ? `${num(r.passed)}/${num(r.total)}` : '—',
      passRate == null ? 'нет allure-results' : `${passRate}% зелёных`,
      passRate == null ? null : (passRate === 100 ? 'var(--ok)' : 'var(--warn)'))}
    ${kpi('Упало', (num(r.failed) || 0) + (num(r.broken) || 0),
      r.skipped ? `+${num(r.skipped)} пропущено` : 'failed + broken',
      (r.failed || r.broken) ? 'var(--bad)' : 'var(--ok)')}
    ${kpi('Время прогона', ms(r.wallMs), `сумма тестов ${ms(r.sumMs)}`)}
    ${kpi('Отклик API', ms(s.msAvg), `p95 ${ms(s.msP95)} · макс ${ms(s.msMax)}`)}
  </div>
  ${dimensionHtml}
  <div class="cols">
    <section class="win">
      <h3>Покрытие по статусам</h3>
      <div class="stack">${stack.map(([k, v]) =>
        `<i data-css="width:${((v || 0) / stackTotal) * 100}%;background:${covColor(k)}"
            title="${esc(k)}: ${v || 0}"></i>`).join('')}</div>
      <div class="legend-row">${stack.map(([k, v, label]) =>
        `<span><i data-css="background:${covColor(k)}"></i>${label} <b>${v || 0}</b></span>`).join('')}</div>
      <div class="hint-row">Клик по статусу фильтрует и таблицу, и сцену</div>
      <div class="chips">${stack.map(([k, , label]) =>
        `<button class="chip" data-set="status" data-val="${k}">${label}</button>`).join('')}
        <button class="chip" data-set="status" data-val="">все</button></div>
    </section>

    <section class="win">
      <h3>Чего не хватает чаще всего (ось B)</h3>
      <table class="mini"><tbody>${(selectedCoverage.missingTop || []).slice(0, 8)
        .map((x) => `<tr class="click" data-set="missing" data-val="${esc(x.tc)}">
          <td>${esc(x.tc)}</td><td class="num">${num(x.count)}</td>
          <td class="barcell"><i data-css="width:${Math.min(100, (num(x.count) || 0) * 4)}%"></i></td></tr>`)
        .join('') || '<tr><td class="muted">нет данных</td></tr>'}</tbody></table>
    </section>

    <section class="win">
      <h3>Где болит в прогоне</h3>
      <table class="mini"><tbody>${(r.failuresByFeature || []).slice(0, 8)
        .map(([name, cnt]) => `<tr class="click" data-goto-feature="${esc(name)}">
          <td>${esc(name)}</td><td class="num bad">${num(cnt)}</td>
          <td class="barcell"><i class="bad" data-css="width:${Math.min(100, (num(cnt) || 0) * 1.5)}%"></i></td></tr>`)
        .join('') || '<tr><td class="muted">падений нет</td></tr>'}</tbody></table>
    </section>
  </div>`;
}

/* ---------------------------------------------------- измерения покрытия */
function viewRequirementsCoverage() {
  const d = (g.dimensions || {}).requirements || {};
  const confidence = d.confidence || {};
  const kpi = (label, value, note) => `<div class="kpi"><div class="kv-label">${esc(label)}</div>
    <div class="kv-value">${esc(value)}</div><div class="kv-sub">${esc(note)}</div></div>`;
  return `<div class="page-heading"><div><h1>Покрытие требований</h1>
    <p>Основной KPI — direct + anchor. Table и feature видны отдельно и не повышают его.</p></div></div>
    ${dimensionCards()}<div class="grid-kpi">
      ${kpi('Основное покрытие', pct(d.score), `${num(d.covered)} из ${num(d.total)} требований`)}
      ${kpi('Любая связь', pct(d.observedRatio), `${num(d.linked)} связано · ${num(d.unknown)} без связи`)}
      ${kpi('Прямые и anchor', num((confidence.direct || 0) + (confidence.anchor || 0)),
        `direct ${num(confidence.direct)} · anchor ${num(confidence.anchor)}`)}
      ${kpi('Слабая доказательность', num((confidence.table || 0) + (confidence.feature || 0)),
        `table ${num(confidence.table)} · feature ${num(confidence.feature)}`)}
    </div>${viewSpecs()}`;
}

let loadMode = 'operations';
let loadOpen = '';

function pluralRu(value, forms) {
  const n = Math.abs(num(value)) % 100, d = n % 10;
  const index = d === 1 && n !== 11 ? 0 : (d >= 2 && d <= 4 && (n < 12 || n > 14) ? 1 : 2);
  return `${num(value)} ${forms[index]}`;
}

function loadStatus(status) {
  return ({ completed: 'завершён', stopped: 'остановлен по порогу', breached: 'порог достигнут',
    cancelled: 'отменён', interrupted: 'прерван' })[status] || status || 'неизвестно';
}

function loadDetail(row) {
  const m = row.metrics || {}, run = row.run || {}, latency = m.latencyMs || {};
  const events = row.events || [];
  return `<tr class="endpoint-detail"><td colspan="8"><div class="endpoint-detail-grid">
    <section><h3>Прогон и профиль</h3><p>${esc(run.id || '—')} · ${esc(run.startedAt || '—')} → ${esc(run.finishedAt || '—')}</p>
      <p>${esc((row.profile || {}).name || '—')} / ${esc((row.profile || {}).type || '—')} · ${esc(loadStatus(run.status))}</p>
      <p>Запросов ${num(m.totalRequests)} · успешных ${num(m.successRequests)} · ошибок ${num(m.errorRequests)}
        · 5xx ${num(m.server5xxRequests)} · длительность ${num(m.durationSec)} с</p>
      <button class="act sm" data-atlas-node="${esc(row.id || '')}">Открыть операцию в Атласе</button>
      <button class="act sm" data-export-load="${esc(run.id || '')}">Экспорт замера</button></section>
    <section><h3>Насыщение и деградация</h3>
      <p>p50 ${ms(latency.p50)} · p95 ${ms(latency.p95)} · p99 ${ms(latency.p99)} · max ${ms(latency.max)}</p>
      <p>Точка насыщения: ${m.saturationPointConcurrency == null ? 'не измерено' : num(m.saturationPointConcurrency)}</p>
      <p>Наклон: ${m.degradationSlopePctPerMin == null ? 'не измерено' : `${num(m.degradationSlopePctPerMin)} %/мин`}
        · ${esc(m.degradationStatus || 'not_measured')}</p></section>
    <section><h3>События и причины остановки</h3>
      ${events.length ? `<pre class="attach">${esc(JSON.stringify(events, null, 2))}</pre>`
        : '<p class="muted">Событий не записано</p>'}</section>
  </div></td></tr>`;
}

function viewLoadCoverage() {
  const d = (g.dimensions || {}).load || {};
  const operations = d.operations || [];
  const history = (d.history || []).slice().reverse();
  const modeButtons = `<div class="chips pad-b" role="group" aria-label="Нагрузочные данные">
    <button class="chip ${loadMode === 'operations' ? 'on' : ''}" data-load-mode="operations">Операции и профили</button>
    <button class="chip ${loadMode === 'history' ? 'on' : ''}" data-load-mode="history">История замеров</button></div>`;
  const empty = `<div class="pad muted">Нагрузочных замеров нет. Это не 0% и не падение:
    источник <code>load.profile</code> не подключён. Пороги RPS и latency назначает владелец стенда.</div>`;
  let body = empty;
  if (loadMode === 'operations' && operations.length) {
    body = `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Операция</th><th>Профиль</th><th>Статус</th>
      <th>RPS</th><th>p95 / p99</th><th>Ошибки</th><th>Деградация</th><th></th></tr></thead><tbody>
      ${operations.map((row) => {
        const m = row.metrics || {}, latency = m.latencyMs || {}, run = row.run || {};
        const open = loadOpen === row.id;
        return `<tr><td><code>${esc((row.operation || {}).key || row.id)}</code></td>
          <td>${esc((row.profile || {}).name || '—')}<small class="muted"> · ${pluralRu(row.historyCount, ['замер', 'замера', 'замеров'])}</small></td>
          <td><span class="chip ${['stopped', 'breached', 'interrupted'].includes(run.status) ? 'bad' : ''}">${esc(loadStatus(run.status))}</span></td>
          <td class="num">${num(m.actualRps)}</td><td class="num">${ms(latency.p95)} / ${ms(latency.p99)}</td>
          <td class="num">${pct(m.errorRatePct)} · 5xx ${pct(m.server5xxRatePct)}</td>
          <td>${esc(m.degradationStatus || 'not_measured')}</td>
          <td><button class="act sm" data-load-open="${esc(row.id)}" aria-expanded="${open}">${open ? 'Скрыть' : 'Подробнее'}</button></td></tr>
          ${open ? loadDetail(row) : ''}`;
      }).join('')}</tbody></table></div>`;
  } else if (loadMode === 'history' && history.length) {
    body = `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Время</th><th>Операция</th><th>Профиль</th>
      <th>Статус</th><th>RPS</th><th>p95</th><th>Ошибки</th><th></th></tr></thead><tbody>
      ${history.map((row) => {
        const m = row.metrics || {}, run = row.run || {}, latency = m.latencyMs || {};
        const open = loadOpen === run.id;
        return `<tr><td>${esc(run.finishedAt || run.startedAt || '—')}</td>
          <td><code>${esc((row.operation || {}).key || '—')}</code></td><td>${esc((row.profile || {}).name || '—')}</td>
          <td>${esc(loadStatus(run.status))}</td><td class="num">${num(m.actualRps)}</td>
          <td class="num">${ms(latency.p95)}</td><td class="num">${pct(m.errorRatePct)}</td>
          <td><button class="act sm" data-load-open="${esc(run.id)}" aria-expanded="${open}">${open ? 'Скрыть' : 'Подробнее'}</button></td></tr>
          ${open ? loadDetail({ ...row, id: run.id }) : ''}`;
      }).join('')}</tbody></table></div>`;
  }
  return `<div class="page-heading"><div><h1>Покрытие нагрузки</h1>
    <p>${d.measured ? `${num(d.coveredOperations)} из ${num(d.totalOperations)} операций имеют замер · ${pluralRu(d.profiles, ['профиль', 'профиля', 'профилей'])}`
      : 'Нет данных для процента. Нагрузка не считается нулевой.'}</p></div></div>
    ${dimensionCards()}${modeButtons}${body}`;
}

/* -------------------------------------------------------------- эндпоинты */
const GROUP_BY = [['', 'без группировки'], ['service', 'по сервису'],
                  ['domain', 'по домену'], ['method', 'по методу'],
                  ['status', 'по покрытию'], ['runStatus', 'по прогону']];
let groupBy = '';
const collapsed = new Set();

function groupKey(n) {
  const m = n.meta || {};
  const dl = ((g && g.domains) || []).find((d) => d.key === m.domain);
  const domain = !m.domain || m.domain === 'other' ? 'Прочее' : (dl ? dl.label : m.domain);
  return ({ service: m.service, domain, method: m.method,
            status: m.status, runStatus: m.runStatus }[groupBy]) || '—';
}

function viewEndpoints() {
  const rows = filtered();
  const cols = [['method', 'Метод'], ['path', 'Путь'], ['service', 'Сервис'],
    ['subtype', 'Подтип (ось A)'], ['coverage', 'Покрытие'], ['missing', 'Нет TC'],
    ['calls', 'Вызовов'], ['p95', 'p95'], ['fails', 'Падений']];
  const head = `<thead><tr>${cols.map(([k, l]) =>
      `<th data-sort="${k}" class="${sortKey === k ? 'on' : ''}">${l}${
        sortKey === k ? (sortDir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr></thead>`;

  if (groupBy) {
    const groups = {};
    rows.forEach((n) => (groups[groupKey(n)] ||= []).push(n));
    const keys = Object.keys(groups).sort((a, b) => groups[b].length - groups[a].length);
    return filterBar() + groupBar() + `<div class="tbl-wrap"><table class="tbl">${head}
      <tbody>${keys.map((k) => {
        const open = !collapsed.has(k);
        return `<tr class="grp" data-grp="${esc(k)}">
            <td colspan="${cols.length}">
              <span class="caret">${open ? '▾' : '▸'}</span> ${esc(k)}
              <span class="chip">${groups[k].length}</span>
              <span class="muted">${avgCoverage(groups[k])}</span>
            </td></tr>`
          + (open ? groups[k].slice(0, 120).map(rowHtml).join('') : '');
      }).join('')}</tbody></table></div>`;
  }

  return filterBar() + groupBar() + `
    <div class="tbl-wrap">
      <table class="tbl">
        ${head}
        <tbody>${rows.slice(0, 400).map(rowHtml).join('')}</tbody>
      </table>
      ${rows.length > 400 ? `<div class="muted pad">показаны первые 400 из ${rows.length}</div>` : ''}
      ${rows.length ? '' : '<div class="muted pad">под фильтр ничего не подошло</div>'}
    </div>`;
}

function groupBar() {
  return `<div class="chips pad-b">
    <span class="muted" data-css="font-size:12px;margin-right:4px">Группировать:</span>
    ${GROUP_BY.map(([k, l]) => `<button class="chip ${groupBy === k ? 'on' : ''}"
      data-grpby="${k}">${l}</button>`).join('')}</div>`;
}

/* Среднее покрытие группы строк — правилом отчёта (`vehaApi.coverageAverage`): при
 * `meta.avgRule: 2` строки exception вне среднего, как у partest. */
function avgCoverage(list) {
  const { value, reason } = window.vehaApi.coverageAverage(g, list);
  if (value != null) return `покрытие ${value.toFixed(1)}%`;
  return { exception: 'покрытие не измерено: только exception',
           rule: 'покрытие: правило среднего отчёта не известно' }[reason] || '';
}

function rowHtml(n) {
  const m = n.meta || {};
  const row = `<tr class="click" data-endpoint="${esc(n.id)}" aria-expanded="false">
    <td><span class="m m-${esc((m.method || '').toLowerCase())}">${esc(m.method || '')}</span></td>
    <td class="path">${esc(m.path || n.label)}</td>
    <td>${esc(m.service || '—')}</td>
    <td class="muted">${esc(m.subtype || '—')}</td>
    <td><span class="dotc" data-css="background:${covColor(m.status)}"></span>${pct(m.coverage)}</td>
    <td>${(m.missing || []).length ? `<span class="chip">${(m.missing || []).length}</span>` : ''}</td>
    <td class="num">${m.calls == null ? '' : num(m.calls)}</td>
    <td class="num">${num((m.timing || {}).msP95 ?? '')}</td>
    <td class="num">${m.runFailed ? `<span class="chip bad">${num(m.runFailed)}</span>` : ''}</td>
  </tr>`;
  return row + endpointDetail(n);
}

function endpointDetail(n) {
  const m = n.meta || {};
  const requirements = ((g.specs || {}).requirements || []).filter((r) => (r.nodes || []).includes(n.id));
  const lastRun = m.lastRun || {};
  const tests = (m.observed || []).slice(0, 8);
  return `<tr class="endpoint-detail" hidden><td colspan="9"><div class="endpoint-detail-grid">
    <section><h3>${esc(m.method || '')} ${esc(m.path || n.label)}</h3>
      <p class="muted">${esc(m.service || '—')} · ${esc(m.subtype || 'подтип не задан')}</p>
      <div class="badges"><span class="badge ${Map2D.cov(n)}">${pct(m.coverage)}</span>
        <span class="badge">выполнено ${(m.executed || []).length} · пробелов ${(m.missing || []).length}</span>
        ${m.runFailed ? `<span class="badge bad">есть падения ${num(m.runFailed)}</span>` : ''}</div>
      <div class="row">
        <button class="act sm" data-atlas-node="${esc(n.id)}">Открыть в Атласе</button>
        <button class="act sm" data-export-node="${esc(n.id)}">Экспорт JSON</button>
      </div></section>
    <section><h4>Проверки</h4>
      <div class="chips">${(m.executed || []).map((x) => `<span class="chip ok">✓ ${esc(x)}</span>`).join('')}
        ${(m.missing || []).map((x) => `<span class="chip ghost">${esc(x)}</span>`).join('') ||
          '<span class="muted">полного списка проверок нет</span>'}</div>
      <p class="muted">${m.coverageRuns && m.coverageRuns.length
        ? `Наблюдения из ${m.coverageRuns.length} прогонов; последний: ${esc(lastRun.suite || lastRun.id || '—')}`
        : 'История прогонов пока не размечена'}</p></section>
    <section><h4>Тесты и вызовы</h4>
      ${tests.length ? tests.map((test) => `<button class="detail-link" data-run-q="${esc(test.nodeid)}">
        ${esc(test.test || test.nodeid)} · ${esc(test.status || '—')}</button>`).join('')
        : '<span class="muted">В текущем Allure вызовов нет</span>'}
      ${m.observed && m.observed.length > tests.length
        ? `<button class="detail-link" data-run-q="">все ${m.observed.length} — в прогоне</button>` : ''}</section>
    <section><h4>Требования</h4>
      ${requirements.length ? requirements.map((r) => `<button class="detail-link" data-req-open="${esc(r.id)}">
        <code>${esc(r.id)}</code> ${esc(r.title)}</button>`).join('')
        : '<span class="muted">Связанных требований не найдено</span>'}</section>
  </div></td></tr>`;
}

function downloadJson(filename, kind, data) {
  const payload = { schema: 'veha.export.v1', kind, generatedAt: new Date().toISOString(), data };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = filename;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function filterBar() {
  const uniq = (fn) => [...new Set(endpoints().map(fn).filter(Boolean))].sort();
  const sel = (key, label, values) => `<select data-f="${key}">
    <option value="">${label}</option>
    ${values.map((v) => `<option value="${esc(v)}" ${F[key] === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}
  </select>`;
  const allMissing = [...new Set(endpoints().flatMap((n) => n.meta.missing || []))].sort();
  return `<div class="filters">
    <input type="search" data-f="q" value="${esc(F.q)}" placeholder="путь, сервис, подтип, missing…">
    ${sel('method', 'метод', uniq((n) => n.meta.method))}
    ${sel('service', 'сервис', uniq((n) => n.meta.service))}
    ${sel('subtype', 'подтип', uniq((n) => n.meta.subtype))}
    ${sel('status', 'покрытие', ['full', 'partial', 'empty', 'unseen'])}
    ${sel('missing', 'нет TC', allMissing)}
    ${sel('run', 'прогон', ['passed', 'failed', 'none'])}
    <button class="act" id="f-clear">Сбросить</button>
  </div>`;
}

/* ----------------------------------------------------------------- матрица */
/* Вкладка «Методика»: два взгляда на одни и те же данные оси A × оси B —
 * сетка и списки пробелов. Раньше это были вкладки «Матрица» и «Пробелы»:
 * разными они не были, просто разной подробности. */
let mxMode = 'grid';           // grid | gaps
function viewMethod() {
  const sw = `<div class="page-heading"><div><h1>Матрица проверок</h1>
      <p>Ось A — тип операции и данные эндпоинта. Ось B — обязательные виды проверок:
      успех, ошибки, права, контракт и граничные случаи. Ячейка показывает факт выполнения,
      а не просто число вызовов.</p></div></div>
    <div class="chips pad-b">
      <button class="chip ${mxMode === 'grid' ? 'on' : ''}" data-mxmode="grid">Матрица</button>
      <button class="chip ${mxMode === 'gaps' ? 'on' : ''}" data-mxmode="gaps">Пробелы</button>
    </div>`;
  return sw + (mxMode === 'gaps' ? viewGaps() : viewMatrix());
}

function viewMatrix() {
  const rows = filtered();
  const tcs = [...new Set(endpoints().flatMap(
    (n) => [...(n.meta.executed || []), ...(n.meta.missing || [])]))].sort();
  if (!tcs.length) return '<div class="muted pad">нет coverage.json — матрицу строить не из чего</div>';
  return filterBar() + `
    <div class="tbl-wrap">
      <table class="tbl matrix">
        <thead><tr><th class="sticky">Эндпоинт</th>
          ${tcs.map((t) => `<th class="rot"><span>${esc(t.replace(/^Request/, ''))}</span></th>`).join('')}
        </tr></thead>
        <tbody>${rows.slice(0, 250).map((n) => {
          const m = n.meta || {};
          const ex = new Set(m.executed || []), mi = new Set(m.missing || []);
          return `<tr class="click" data-node="${esc(n.id)}">
            <td class="sticky path"><span class="m m-${esc((m.method || '').toLowerCase())}">${
              esc(m.method || '')}</span> ${esc(m.path || n.label)}</td>
            ${tcs.map((t) => `<td class="cell ${ex.has(t) ? 'ok' : mi.has(t) ? 'no' : 'na'}"
              title="${esc(t)}">${ex.has(t) ? '✓' : mi.has(t) ? '✕' : ''}</td>`).join('')}
          </tr>`;
        }).join('')}</tbody>
      </table>
      ${rows.length > 250 ? `<div class="muted pad">показаны первые 250 из ${rows.length}</div>` : ''}
    </div>`;
}

/* ------------------------------------------------------------------ прогон */
let runFeature = '';
/* Шапка прогона: одна на обе половины вкладки — падения и полный отчёт
 * говорят про один и тот же последний прогон, и цифры у них общие. */
function runBar() {
  const r = g.run;
  if (!r) return '';
  const when = r.startedAt ? new Date(r.startedAt).toLocaleString('ru-RU') : '—';
  const selected = RS.run || r.runKey || '';
  const choices = (g.savedRuns || []).slice().reverse();
  const picker = window.vehaApi.isStatic ? `<div class="filters">
      <span class="muted">Статический снимок содержит один прогон; выбор другого
      сохранённого прогона недоступен.</span>
    </div>` : (choices.length ? `<div class="filters">
      <label class="muted" for="saved-run">Сохранённый прогон</label>
      <select id="saved-run" data-run-select>${choices.map((x) => {
        const at = x.startedAt ? new Date(x.startedAt * 1000).toLocaleString('ru-RU') : '—';
        return `<option value="${esc(x.key)}" ${selected === x.key ? 'selected' : ''}>${
          esc(x.suiteLabel || x.suite)} · ${esc(at)} · ${num(x.passed)}/${num(x.total)}</option>`;
      }).join('')}</select>
      <span class="muted">карта остаётся накопленной; здесь меняется только просматриваемый прогон</span>
    </div>` : '');
  return picker + `<div class="runbar">
      <span class="stat">начало <b>${esc(when)}</b></span>
      <span class="stat" title="От первого до последнего теста в Allure, без cleanup и публикации">время тестов <b>${ms(r.wallMs)}</b></span>
      <span class="stat ok">passed <b>${num(r.passed)}</b></span>
      <span class="stat bad">failed <b>${num(r.failed)}</b></span>
      ${r.broken ? `<span class="stat bad">broken <b>${num(r.broken)}</b></span>` : ''}
      ${r.skipped ? `<span class="stat">skipped <b>${num(r.skipped)}</b></span>` : ''}
      ${reportChip(r.report, r.suite)}
    </div>`;
}

/* Половина «Падения»: что упало и почему. */
function failsBody() {
  const r = g.run;
  if (!r) return '<div class="muted pad">в allure-results нет результатов</div>';
  const feats = r.failuresByFeature || [];
  const list = r.failures.filter((t) => !runFeature || (t.feature || t.parentSuite) === runFeature);
  return `<div class="chips pad-b">
      <button class="chip ${runFeature ? '' : 'on'}" data-feat="">все падения</button>
      ${feats.map(([n, c]) => `<button class="chip ${runFeature === n ? 'on' : ''}"
        data-feat="${esc(n)}">${esc(n)} <b>${num(c)}</b></button>`).join('')}
    </div>
    <div class="fails">${list.slice(0, 120).map((t) => `
      <div class="fail">
        <div class="fail-h">
          <span class="chip bad">${esc(t.status)}</span>
          <span class="fail-n">${esc(t.name)}</span>
          <span class="muted">${esc(t.feature || '')}</span>
        </div>
        <div class="nodeid">${esc(t.nodeid)}</div>
        <div class="err">${esc((t.error || {}).head || '')}</div>
        ${(t.error || {}).body ? `<pre class="errb">${esc(t.error.body)}</pre>` : ''}
        <div class="row">
          ${rerunButton(t.nodeid)}
          ${(t.error || {}).trace
            ? `<button class="act sm" data-trace="${esc(t.file)}">Трейс</button>`
            : '<span class="muted">traceback не записан</span>'}
        </div>
        ${(t.error || {}).trace ? `<pre class="out hidden"
          data-trace-for="${esc(t.file)}">${esc(t.error.trace)}</pre>` : ''}
      </div>`).join('') || '<div class="muted pad">в этой группе падений нет</div>'}
    </div>
    <section class="win">
      <h3>Самые долгие тесты</h3>
      <table class="mini"><tbody>${(r.slowest || []).slice(0, 10).map((t) => `
        <tr><td>${esc(t.name)}</td><td class="num">${ms(t.ms)}</td></tr>`).join('')}</tbody></table>
    </section>`;
}

/* ------------------------------------------------------------------ связи */
/* Связи списком: структура и выбранный здесь набор сходства (`linkSet`); видно
 * вес связи и обе стороны. На карте сходства нет — только здесь. */
let linkKind = '';
/* Выведенные связи — сходство, а не поток: на карте их нет, здесь они рядом со
 * структурой, и набор выбирается тут же. */
let linkSet = 'structure';
let linkQ = '';
function viewLinks() {
  const sets = g.edgeSets || {};
  const ds = linkSet;
  const all = sets[ds] || [];
  const label = (id) => {
    const n = g.nodes.find((x) => x.id === id);
    return n ? n.label : id;
  };
  const KINDS = {
    cotest: 'вызваны в одном тесте', cofeature: 'одна фича в отчёте',
    gap: 'одинаковые пробелы оси B', subtype: 'один подтип оси A',
    calls: 'кнопка → эндпоинт', contains: 'экран содержит',
    publish: 'публикует в топик', consume: 'читает из топика',
    writes: 'пишет в таблицу', reads: 'читает таблицу', storage: 'кладёт в хранилище',
  };
  const EVIDENCE = { measured: 'снято на прогоне', declared: 'объявлено',
                     inferred: 'выведено', probe: 'зонд' };
  const counts = {};
  all.forEach((e) => (counts[e.kind] = (counts[e.kind] || 0) + 1));
  const rows = all
    .filter((e) => !linkKind || e.kind === linkKind)
    .filter((e) => !linkQ || (label(e.source) + ' ' + label(e.target)).toLowerCase()
      .includes(linkQ.toLowerCase()))
    .sort((a, b) => (b.w || 0) - (a.w || 0));
  const setButton = (key, text) => `<button class="chip ${ds === key ? 'on' : ''}"
    data-lset="${key}">${text} <b>${(sets[key] || []).length}</b></button>`;

  return `<div class="chips pad-b">
      <span class="muted" data-css="font-size:12.5px;margin-right:4px">Тип набора:</span>
      ${setButton('structure', 'Структура')}
      ${setButton('coverage', 'Сходство: пробелы и подтип')}
      ${setButton('tests', 'Сходство: общий тест и фича')}
    </div>
    <div class="hint-row">Структура — направленные связи системы. Сходство — отдельный
      выведенный набор, оно не рисуется на карте как поток. У каждой строки указано происхождение.</div>
    <div class="filters">
      <input type="search" data-lq value="${esc(linkQ)}" placeholder="узел в связи…">
      <div class="chips">
        <button class="chip ${linkKind ? '' : 'on'}" data-lk="">все ${all.length}</button>
        ${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, c]) =>
          `<button class="chip ${linkKind === k ? 'on' : ''}" data-lk="${esc(k)}">${
            esc(KINDS[k] || k)} <b>${num(c)}</b></button>`).join('')}
      </div>
    </div>
    <div class="tbl-wrap"><table class="tbl links-tbl">
      <thead><tr><th>Откуда</th><th></th><th>Куда</th><th>Связь</th><th>Происхождение</th><th>Вес</th></tr></thead>
      <tbody>${rows.slice(0, 400).map((e) => {
        const evidence = ds === 'structure' ? Map2D.evidence(e) : 'inferred';
        return `<tr>
          <td class="path"><button class="link-node" data-node="${esc(e.source)}">${esc(label(e.source))}</button></td>
          <td class="muted" aria-label="направление">→</td>
          <td class="path"><button class="link-node" data-node="${esc(e.target)}">${esc(label(e.target))}</button></td>
          <td class="muted">${esc(KINDS[e.kind] || e.kind)}</td>
          <td><span class="evidence ev-${esc(evidence)}">${esc(EVIDENCE[evidence] || evidence)}</span></td>
          <td class="num">${ds === 'structure' ? '—' : (num(e.w) || '')}</td></tr>`;
      }).join('')}</tbody>
    </table>
    ${rows.length > 400 ? `<div class="muted pad">первые 400 из ${rows.length}</div>` : ''}
    ${rows.length ? '' : '<div class="muted pad">в этом наборе связей нет</div>'}
    </div>`;
}

/* ---------------------------------------------------------------- пробелы */
/* Обратный срез матрицы: не «что покрыто у эндпоинта», а «кому не хватает
 * этого тест-кейса». Прямая рабочая очередь. */
function viewGaps() {
  const eps = endpoints();
  const byTc = {};
  eps.forEach((n) => (n.meta.missing || []).forEach((tc) => (byTc[tc] ||= []).push(n)));
  const bySub = {};
  eps.forEach((n) => {
    if (!(n.meta.missing || []).length) return;
    const k = n.meta.subtype || '—';
    (bySub[k] ||= { n: 0, holes: 0 });
    bySub[k].n += 1;
    bySub[k].holes += n.meta.missing.length;
  });
  const list = Object.entries(byTc).sort((a, b) => b[1].length - a[1].length);
  if (!list.length) return '<div class="muted pad">пробелов по методике нет</div>';

  return `<div class="cols">
      <section class="win">
        <h3>Подтипы с дырами (ось A)</h3>
        <table class="mini"><tbody>${Object.entries(bySub)
          .sort((a, b) => b[1].holes - a[1].holes).slice(0, 10)
          .map(([k, v]) => `<tr class="click" data-set="subtype" data-val="${esc(k)}">
            <td>${esc(k)}</td><td class="num">${num(v.n)}</td>
            <td class="num">${num(v.holes)}</td></tr>`).join('')}</tbody></table>
      </section>
      <section class="win">
        <h3>Как читать</h3>
        <div class="hint-row">Слева — сколько эндпоинтов подтипа имеют дыры и сколько
          всего недостающих TC. Ниже — по каждому тест-кейсу список эндпоинтов,
          где он не выполнялся. Клик по строке ведёт к узлу на карте.</div>
      </section>
    </div>
    <div class="gaps">${list.map(([tc, arr]) => `
      <section class="win">
        <h3>${esc(tc)} <span class="chip">${arr.length}</span></h3>
        <div class="chips">${arr.slice(0, 40).map((n) => `
          <button class="chip" data-node="${esc(n.id)}"
            title="${esc(n.meta.service || '')}">${esc(n.meta.path || n.label)}</button>`).join('')}
          ${arr.length > 40 ? `<span class="muted">и ещё ${arr.length - 40}</span>` : ''}
        </div>
      </section>`).join('')}</div>`;
}

/* ---------------------------------------------------------------- контракт */
/* Что объявлено в OpenAPI против того, что видели на прогоне. Ценность именно
 * в разнице: объявленное и не тронутое, вызванное и не объявленное. */
let contractQ = '', contractKind = 'all', contractOpen = '';
function viewContract() {
  const c = g.contract || {};
  if (!c.operations) {
    return `<div class="pad muted">Контракт не снят: нет артефакта
      <code>contract.openapi</code> агента partest-atlas или он не прочитан.
      Причина доступна в «Система → Источники».</div>`;
  }
  const codes = c.codes || {};
  const unused = new Set(c.declaredUnused || []);
  const missing = new Set(c.missingFromContract || []);
  const rows = endpoints().filter((n) => (n.meta || {}).contract)
    .filter((n) => contractKind === 'all'
      || (contractKind === 'unused' && unused.has(n.id))
      || (contractKind === 'missing' && missing.has(n.id))
      || (contractKind === 'observed' && !unused.has(n.id)))
    .filter((n) => !contractQ || `${n.meta.method} ${n.meta.path} ${n.meta.service || ''}`
      .toLowerCase().includes(contractQ.toLowerCase()));

  return `<div class="page-heading"><div><h1>Контракт OpenAPI</h1>
      <p>${num(c.operations)} операций · ${unused.size} объявлены, но не вызывались ·
        ${missing.size} вызывались вне контракта</p></div></div>
    <div class="cols">
      <section class="win"><h3>Коды ответов</h3>
        ${codes.systemic ? `<p class="hint-row">Контракт объявляет только успешный код:
          ошибочных 4xx/5xx нет ни у одной из ${num(c.operations)} операций.</p>`
          : '<p class="hint-row">Коды по контракту:</p>'}
        <div class="chips">${Object.entries(codes.declared || {}).map(([k, v]) =>
          `<span class="chip">${esc(k)} <b>${num(v)}</b></span>`).join('')}</div></section>
      <section class="win"><h3>Как читать</h3>
        <p class="hint-row">Сравнивайте контракт с фактическими вызовами. Откройте операцию,
          чтобы увидеть контроллер, параметры, тело и коды; переход в Атлас — только действие.</p>
        <div class="req-path">${esc(c.source || '')}</div></section>
    </div>
    <div class="filters">
      <input type="search" data-contract-q value="${esc(contractQ)}" placeholder="метод, путь или сервис…">
      ${[['all', 'все'], ['observed', 'вызывались'], ['unused', 'не вызывались'], ['missing', 'вне контракта']]
        .map(([key, label]) => `<button class="chip ${contractKind === key ? 'on' : ''}"
          data-contract-kind="${key}">${label}</button>`).join('')}
      <span class="muted">${rows.length} операций</span>
    </div>
    <div class="tbl-wrap"><table class="tbl"><thead><tr>
      <th>Метод</th><th>Путь</th><th>Сервис</th><th>Статус</th><th>Контроллер</th><th>Коды</th>
    </tr></thead><tbody>${rows.slice(0, 300).map((n) => {
      const m = n.meta, contract = m.contract || {};
      return `<tr class="click" data-contract="${esc(n.id)}">
        <td><span class="m m-${esc((m.method || '').toLowerCase())}">${esc(m.method || '')}</span></td>
        <td class="path">${esc(m.path || n.label)}</td>
        <td>${esc(m.service || '—')}</td>
        <td>${missing.has(n.id) ? '<span class="chip bad">вне контракта</span>'
          : unused.has(n.id) ? '<span class="chip warn">не вызывался</span>'
          : '<span class="chip ok">вызывался</span>'}</td>
        <td class="muted">${esc(contract.operationId || '—')}</td>
        <td class="muted">${(contract.responses || []).map((r) => esc(r)).join(', ') || '—'}</td>
      </tr>${contractOpen === n.id ? contractDetail(n) : ''}`;
    }).join('')}</tbody></table>
    ${rows.length > 300 ? `<div class="muted pad">показаны первые 300 из ${rows.length}</div>` : ''}
    ${rows.length ? '' : '<div class="muted pad">под фильтр ничего не подошло</div>'}</div>`;
}

function contractParam(param) {
  if (typeof param === 'string') return param;
  const p = param && typeof param === 'object' ? param : {};
  return `${p.name || 'параметр без имени'}${p.in ? ` · ${p.in}` : ''}${p.required ? ' · обязательный' : ''}`;
}

function contractDetail(n) {
  const contract = n.meta.contract || {};
  return `<tr class="endpoint-detail"><td colspan="6"><div class="endpoint-detail-grid">
    <section><h3>${esc(n.meta.method)} ${esc(n.meta.path)}</h3>
      <p class="muted">${esc(contract.operationId || 'операция без id')}</p>
      <div class="chips">${(contract.tags || []).map((tag) => `<span class="chip">${esc(tag)}</span>`).join('')}
        ${contract.deprecated ? '<span class="chip bad">deprecated</span>' : ''}</div>
      <button class="act sm" data-atlas-node="${esc(n.id)}">Открыть в Атласе</button></section>
    <section><h4>Параметры и тело</h4>
      <div class="chips">${(contract.params || []).map((p) => `<span class="chip">${esc(contractParam(p))}</span>`).join('') ||
        '<span class="muted">параметры не описаны</span>'}</div>
      ${contract.body ? `<pre class="attach">${esc(JSON.stringify(contract.body, null, 2))}</pre>`
        : '<p class="muted">Тело запроса не описано</p>'}</section>
    <section><h4>Ответы</h4>
      <div class="chips">${(contract.responses || []).map((code) => `<span class="chip">${esc(code)}</span>`).join('') ||
        '<span class="muted">коды не описаны</span>'}</div></section>
  </div></td></tr>`;
}

/* -------------------------------------------------------------- требования */
/* «Как должно работать» из спецификаций аналитики, разобранных сборщиком
 * `specs` агента partest-atlas. Требование связано с узлами карты по якорям
 * (пути API, таблицы, экраны) и с тестами — четырьмя способами, от точного к
 * приблизительному. Способ подписан у каждой связи: догадка не должна
 * выглядеть как факт. */
const SP = { q: '', how: '', src: '', open: '' };

const HOW = {
  direct: ['прямая ссылка', 'ok'],
  anchor: ['по эндпоинту', 'ok'],
  table: ['по таблице, по окну теста с фикстурами', 'warn'],
  feature: ['по названию фичи', 'warn'],
  none: ['не проверено', ''],
};

function viewSpecs() {
  const sp = g.specs || { requirements: [], sources: [] };
  const all = sp.requirements;
  if (!all.length) {
    return `<div class="pad muted">Требования не собраны: нет артефакта
      <code>specs.requirements</code> агента partest-atlas или он не прочитан.
      Причина доступна в «Система → Источники».</div>`;
  }
  const list = all.filter((r) => {
    if (SP.how && r.how !== SP.how) return false;
    if (SP.src && r.source !== SP.src) return false;
    if (SP.q) {
      const hay = `${r.id} ${r.title} ${r.lead} ${r.path.join(' ')}`.toLowerCase();
      if (!hay.includes(SP.q.toLowerCase())) return false;
    }
    return true;
  });
  const selected = all.find((r) => r.id === SP.open) || list[0];
  const sources = [...new Set(all.map((r) => r.source))];
  const missing = [...new Set(all.flatMap((r) => r.missingApi || []))].sort();
  const linked = all.filter((r) => num(r.testCount) > 0).length;

  return `<div class="page-heading"><div><h1>Требования</h1>
      <p>${all.length} требований · ${linked} связаны с тестами · ${all.length - linked}
        требуют разбора · ${missing.length} путей не найдено в реализации</p></div>
      ${selected ? `<button class="act sm" data-export-req="${esc(selected.id)}">Экспорт требования</button>` : ''}</div>
    <div class="filters">
      <input data-sp="q" value="${esc(SP.q)}" placeholder="id, название или текст требования">
      <select data-sp="how"><option value="">любая проверка</option>
        ${Object.entries(HOW).map(([key, value]) => `<option value="${key}" ${
          SP.how === key ? 'selected' : ''}>${esc(value[0])}</option>`).join('')}
      </select>
      <select data-sp="src"><option value="">все документы</option>
        ${sources.map((s) => `<option ${SP.src === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
      </select>
      <span class="muted">${list.length} из ${all.length}</span>
    </div>
    <div class="spec-layout">
      <div class="spec-list" role="list" aria-label="Список требований">${list.slice(0, 200).map((r) => {
        const [word, cls] = HOW[r.how] || HOW.none;
        return `<button class="spec-row ${selected && selected.id === r.id ? 'on' : ''}" data-sp-open="${esc(r.id)}" role="listitem">
          <span><code>${esc(r.id)}</code><strong>${esc(r.title)}</strong>
            <small>${esc(r.source)} · ${esc(r.path.join(' / '))}</small></span>
          <span class="chip ${cls}">${esc(word)}</span></button>`;
      }).join('') || '<div class="pad muted">под фильтр ничего не подошло</div>'}</div>
      <div class="spec-detail">${selected ? requirementDetail(selected) : ''}</div>
    </div>`;
}

function requirementDetail(r) {
  const [word, cls] = HOW[r.how] || HOW.none;
  return `<article class="spec-article"><div class="spec-article-head">
      <div><code>${esc(r.id)}</code><h2>${esc(r.title)}</h2></div>
      <span class="chip ${cls}">${esc(word)}</span></div>
    <p class="muted">${esc(r.source)} · ${esc(r.path.join(' / '))} · ${num(r.chars)} символов</p>
    <div class="spec-article-body"><pre class="req-text">${esc(r.lead)}</pre></div>
    <section><h3>Связанные тесты <span class="chip">${num(r.testCount)}</span></h3>
      ${(r.tests || []).length ? `<div class="chips">${r.tests.map((t) =>
        `<button class="chip ${t.status === 'passed' ? 'ok' : t.status ? 'bad' : ''}"
          data-req-test="${esc(t.file || '')}" title="${esc((HOW[t.how] || [])[0] || t.how)}">
          ${esc(t.name)}</button>`).join('')}</div>`
        : '<p class="muted">В выбранном прогоне связанных тестов нет</p>'}</section>
    <section><h3>Узлы Атласа</h3>
      ${(r.nodes || []).length ? `<div class="chips">${r.nodes.map((id) =>
        `<button class="chip" data-atlas-node="${esc(id)}">${esc(nodeLabel(id))}</button>`).join('')}</div>`
        : '<p class="muted">Связей с узлами нет</p>'}</section>
    ${(r.missingApi || []).length ? `<section><h3>Нет в реализации</h3>
      <div class="chips">${r.missingApi.map((p) => `<span class="chip bad">${esc(p)}</span>`).join('')}</div>
      <p class="muted">Путь описан в документе, но не найден среди известных Атласу эндпоинтов.</p></section>` : ''}
  </article>`;
}

let _labels = null;
function nodeLabel(id) {
  if (!_labels) {
    _labels = new Map((g.nodes || []).map((n) => [n.id, n.label]));
  }
  return _labels.get(id) || id;
}

/* ---------------------------------------------------------------- схема БД */
/* Снимок схемы — артефакт `db.schema` агента partest-atlas. Отсюда видно, во что
 * упирается тест: какие таблицы есть, какие у них поля и куда ведут ключи. */
let schemaTable = '';
function viewSchema() {
  const dbs = (g.db && g.db.databases) || [];
  if (!dbs.length) {
    return `<div class="pad muted">Схема не снята: нет артефакта
      <code>db.schema</code> агента partest-atlas или он не прочитан — причина в
      <code>/api/artifacts</code>.</div>`;
  }
  const db = dbs[0];
  const q = (F.q || '').toLowerCase();
  const tables = (db.tables || []).filter((t) =>
    !q || t.name.toLowerCase().includes(q)
    || t.columns.some((c) => c.name.toLowerCase().includes(q)));
  const cur = tables.find((t) => t.name === schemaTable) || tables[0];
  const eff = {};
  ((g.dbEffects) || []).forEach((e) => { eff[e.table] = (eff[e.table] || 0) + 1; });

  return `<div class="page-heading"><div><h1>Данные и схема</h1>
      <p>Таблицы, колонки, первичные и внешние ключи, приблизительный размер и
        фактические эффекты тестов. Это снимок схемы, а не прямое подключение к базе.</p></div></div>
    <div class="filters">
      <input type="search" data-f="q" value="${esc(F.q)}" placeholder="таблица или поле…">
      <span class="muted">${esc(db.label)} · таблиц ${(db.tables || []).length}
        · колонок ${num((g.db.stats || {}).columns) || '—'}
        · FK ${num((g.db.stats || {}).foreignKeys) || '—'}</span>
    </div>
    <div class="schema">
      <div class="schema-list">${tables.map((t) => `
        <div class="srow ${cur && t.name === cur.name ? 'on' : ''}" data-tbl="${esc(t.name)}">
          <span class="n">${esc(t.name)}</span>
          <span class="muted">${t.columns.length}</span>
          <span class="muted">${t.rows == null ? '' : '≈' + num(t.rows)}</span>
          ${eff[t.name] ? `<span class="chip ok">${num(eff[t.name])}</span>` : ''}
        </div>`).join('') || '<div class="pad muted">ничего не нашлось</div>'}</div>
      <div class="schema-detail">${cur ? renderTableCard(cur) : ''}</div>
    </div>`;
}

function renderTableCard(t) {
  const refs = [];
  ((g.db.databases[0] || {}).tables || []).forEach((o) =>
    o.columns.forEach((c) => {
      if (c.fk && c.fk.table === t.name) refs.push(`${o.name}.${c.name}`);
    }));
  const effects = (g.dbEffects || []).filter((e) => e.table === t.name);
  return `<section class="win">
      <h3>${esc(t.schema)}.${esc(t.name)}
        <span class="chip">${t.rows == null ? '—' : '≈' + num(t.rows) + ' строк'}</span></h3>
      <table class="cols">${t.columns.map((c) => `<tr>
        <td>${c.pk ? '<span class="key pk">PK</span>' : ''}${
          c.fk ? '<span class="key fk">FK</span>' : ''}</td>
        <td class="cname">${esc(c.name)}</td>
        <td class="muted">${esc(c.type)}</td>
        <td class="muted">${c.nullable ? '' : 'NOT NULL'}</td>
        <td class="muted">${c.fk ? `→ ${esc(c.fk.table)}.${esc(c.fk.column)}
          <span class="chip">${esc(c.fk.onDelete)}</span>` : ''}</td>
      </tr>`).join('')}</table>
      <div data-css="margin-top:10px"><h3>Эффекты тестов (${effects.length})</h3>
        ${effects.length ? effects.slice(0, 8).map((effect) => `<div class="row">
          <button class="detail-link" data-run-q="${esc(effect.nodeid || '')}">${esc(effect.nodeid || '—')}</button>
          <span class="chip">${esc(effect.phase || 'call')}</span>
          <span class="chip ok">+${num(effect.insert)}</span><span class="chip">~${num(effect.update)}</span>
          <span class="chip bad">−${num(effect.delete)}</span></div>`).join('')
          : '<p class="muted">Тестовые эффекты этой таблицы не зафиксированы</p>'}
      </div>
      ${refs.length ? `<div data-css="margin-top:9px">
        <h3>На неё ссылаются (${refs.length})</h3>
        <div class="chips">${refs.slice(0, 24).map((r) =>
          `<span class="chip">${esc(r)}</span>`).join('')}</div></div>` : ''}
      <div class="row" data-css="margin-top:10px">
        <button class="act sm" data-atlas-node="store:${esc(t.name)}">Показать в Атласе</button>
      </div>
    </section>`;
}

/* --------------------------------------------------------------------- лог */
let logState = { name: '', lines: [], files: [], note: '', filter: '',
                 loading: false, fetched: false, request: 0,
                 start: 0, end: 0, total: 0, hasMore: false };

function viewLog() {
  // грузим один раз: без флага пустой лог заставлял перезапрашивать
  // сервер на каждую перерисовку вкладки
  if (!logState.fetched && !logState.loading) loadLog();
  const q = logState.filter.toLowerCase();
  const lines = q ? logState.lines.filter((l) => l.toLowerCase().includes(q))
                  : logState.lines;
  const level = (l) => /error|traceback|failed|критич/i.test(l) ? 'err'
    : (/warn|предупре/i.test(l) ? 'warn' : '');
  return `<div class="filters">
      ${logState.files.map((f) => `<button class="chip ${
        logState.name === f ? 'on' : ''}" data-log="${esc(f)}">${esc(f)}</button>`).join('')}
      <input type="search" data-logq value="${esc(logState.filter)}" placeholder="фильтр строк…">
      <button class="act" data-log-reload>Обновить</button>
      <span class="muted">${logState.loading ? 'читаю…'
        : `${lines.length} из ${logState.lines.length} строк`}</span>
    </div>
    ${logState.hasMore ? `<div class="row"><button class="act" data-log-more
      ${logState.loading ? 'disabled' : ''}>Показать предыдущие 400</button></div>` : ''}
    ${logState.note ? `<div class="warn">${esc(logState.note)}</div>` : ''}
    <pre class="logview">${lines.map((l) =>
      `<span class="${level(l)}">${esc(l)}</span>`).join('\n')}</pre>`;
}

function logPage(d, lines) {
  return { start: num(d.start) === '' ? 0 : num(d.start),
           end: num(d.end) === '' ? lines.length : num(d.end),
           total: num(d.total) === '' ? lines.length : num(d.total),
           hasMore: d.hasMore === true };
}

async function loadLog(name) {
  const request = ++logState.request;
  logState.loading = true;
  logState.note = '';
  try {
    const d = await window.vehaApi.log(name, 400);
    if (request !== logState.request) return;
    const lines = d.lines || [];
    logState = { ...logState, ...d, ...logPage(d, lines), lines,
                 loading: false, fetched: true, note: d.note || '' };
  } catch (e) {
    if (request !== logState.request) return;
    logState = { ...logState, loading: false, fetched: true,
                 note: 'не прочитать: ' + e };
  }
  if (tab === 'log') render();
}

async function loadMoreLog() {
  if (logState.loading || !logState.hasMore) return;
  const request = ++logState.request;
  const name = logState.name, end = logState.start;
  logState.loading = true;
  logState.note = '';
  if (tab === 'log') render();
  try {
    const d = await window.vehaApi.log(name, 400, end);
    if (request !== logState.request) return;
    const older = d.lines || [];
    logState = { ...logState, ...d, ...logPage(d, older),
                 lines: older.concat(logState.lines), loading: false, fetched: true,
                 note: d.note || '' };
  } catch (e) {
    if (request !== logState.request) return;
    logState = { ...logState, loading: false, note: 'не прочитать: ' + e };
  }
  if (tab === 'log') render();
}

/* ------------------------------------------------------------------ отчёт */
/* Allure-отчёт внутри атласа: список тестов прогона, дерево шагов и вложения
 * (request/response, лог, скриншот) — без запуска allure serve. */
const RS = { status: '', q: '', tests: [], total: 0, loaded: false,
             open: null, detail: null, att: null, attName: '', groupBy: 'feature',
             slowMs: 0, hasAttachments: false, sort: 'status', expanded: new Set(),
             mode: 'tests', run: '', error: '',
             runRequest: 0, testsRequest: 0, detailRequest: 0, attachmentRequest: 0 };
const CS = { status: '', q: '', suite: '', items: [], suites: [], summary: {}, total: 0,
             offset: 0, limit: 100, truncated: false, loaded: false, loading: false,
             error: '', request: 0, detailRequest: 0, attachmentRequest: 0,
             open: '', run: '', detail: null, att: null, attName: '' };
let caseSearchTimer = 0;

/* atlas.js и этот файл имеют разные области видимости: состояние прогона и ошибку
 * refresh передаём только через явный мост, без обращения к приватным RS/openTab снаружи. */
window.vehaDock = {
  selectedRun: () => RS.run,
  selectRun: (run) => selectRun(run),
  openCase: (file, run) => openCase(file, run),
  rerunFromDock: (btn, nodeid) => rerunFromDock(btn, nodeid),
  refreshError(error) {
    RS.loaded = true;
    RS.error = 'данные не обновлены: ' + error;
    openTab('run');
  },
};

/* Вкладка «Прогон»: шапка с итогом и две половины — падения и полный отчёт.
 * Раньше это были две вкладки, «Прогон» и «Отчёт». Разными они не были:
 * обе про один и тот же последний прогон, просто с разной стороны. */
function viewRun() {
  const mode = RS.mode || 'fails';
  const sw = `<div class="chips pad-b">
      <button class="chip ${mode === 'fails' ? 'on' : ''}" data-rmode="fails">Падения</button>
      <button class="chip ${mode === 'tests' ? 'on' : ''}" data-rmode="tests">Все тесты и шаги</button>
    </div>`;
  const error = RS.error ? `<div class="warn" role="alert">${esc(RS.error)}</div>` : '';
  return runBar() + sw + error + (mode === 'tests' ? reportBody() : failsBody());
}

function reportGroupKey(t) {
  if (RS.groupBy === 'status') return t.status || 'unknown';
  if (RS.groupBy === 'file') return String(t.nodeid || t.file || '—').split('::')[0] || '—';
  if (RS.groupBy === 'parentSuite') return t.parentSuite || '—';
  return t.feature || t.parentSuite || '—';
}

function reportFilteredTests() {
  const q = (RS.q || '').trim().toLowerCase();
  const slow = Number(RS.slowMs) || 0;
  const rows = RS.tests.filter((t) => {
    const bad = t.status === 'failed' || t.status === 'broken';
    if (RS.status === 'issues' ? !bad : (RS.status && t.status !== RS.status)) return false;
    if (slow && Number(t.ms || 0) < slow) return false;
    if (RS.hasAttachments && !(t.attachments || []).length) return false;
    if (q) {
      const hay = `${t.name || ''} ${t.nodeid || ''} ${t.feature || ''} ${t.parentSuite || ''} ${t.file || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const rank = { failed: 0, broken: 1, skipped: 2, passed: 3 };
  rows.sort((a, b) => {
    if (RS.sort === 'duration') return Number(b.ms || 0) - Number(a.ms || 0);
    if (RS.sort === 'name') return String(a.name || '').localeCompare(String(b.name || ''));
    if (RS.sort === 'feature') return reportGroupKey(a).localeCompare(reportGroupKey(b));
    return (rank[a.status] ?? 4) - (rank[b.status] ?? 4)
      || Number(b.ms || 0) - Number(a.ms || 0);
  });
  return rows;
}

function reportBody() {
  if (!RS.loaded) { loadTests(); return '<div class="pad muted">читаю allure-results…</div>'; }

  const rows = reportFilteredTests();
  const groups = {};
  rows.forEach((t) => (groups[reportGroupKey(t)] ||= []).push(t));
  const keys = Object.keys(groups).sort((a, b) => {
    const badA = groups[a].filter((t) => t.status === 'failed' || t.status === 'broken').length;
    const badB = groups[b].filter((t) => t.status === 'failed' || t.status === 'broken').length;
    return badB - badA || groups[b].length - groups[a].length || a.localeCompare(b);
  });
  const bad = (t) => t.status === 'failed' || t.status === 'broken';

  return `<div class="filters">
      ${[['', 'все'], ['issues', 'проблемы'], ['failed', 'failed'], ['broken', 'broken'],
        ['passed', 'passed'], ['skipped', 'skipped']].map(([st, label]) =>
        `<button class="chip ${RS.status === st ? 'on' : ''}" data-rst="${st}">${label}</button>`).join('')}
      <input type="search" data-rq value="${esc(RS.q)}" placeholder="тест, фича, nodeid…">
      <label class="muted">медленнее, мс <input type="number" data-slowms min="0" step="50"
        value="${num(RS.slowMs) || 0}" title="0 — без ограничения"></label>
      <label class="check"><input type="checkbox" data-attachments ${RS.hasAttachments ? 'checked' : ''}>
        с вложениями</label>
      <span class="muted">группировка:</span>
      ${[['feature', 'по фиче'], ['parentSuite', 'по модулю'], ['file', 'по файлу'], ['status', 'по статусу']]
        .map(([k, l]) => `<button class="chip ${RS.groupBy === k ? 'on' : ''}"
          data-rgb="${k}">${l}</button>`).join('')}
      <select data-rsort aria-label="Сортировка тестов">
        ${[['status', 'сначала проблемы'], ['duration', 'сначала долгие'],
          ['feature', 'по разделу'], ['name', 'по имени']].map(([k, l]) =>
          `<option value="${k}" ${RS.sort === k ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
      <span class="muted">${rows.length} из ${RS.total}</span>
    </div>
    <div class="report">
      <div class="rep-list">${keys.map((k) => {
        const collapsed = RS.expanded ? !RS.expanded.has(k) : RS.collapsed.has(k);
        const badCount = groups[k].filter(bad).length;
        return `<button class="rep-grp" data-rgroup="${esc(k)}" aria-expanded="${!collapsed}">
          <span>${collapsed ? '▸' : '▾'} ${esc(k)}</span>
          <span class="chip">${badCount ? `${badCount} проблем · ` : ''}${groups[k].length}</span></button>
        ${collapsed ? '' : groups[k].map((t) => `
          <div class="rep-row ${RS.open === t.file ? 'on' : ''} ${bad(t) ? 'bad' : ''}"
               role="button" tabindex="0" aria-label="Открыть тест ${esc(t.name)}"
               data-test="${esc(t.file)}">
            <span class="st st-${esc(t.status)}"></span>
            <span class="nm">${esc(t.name)}</span>
            <span class="muted">${t.ms ? Math.round(t.ms) + ' мс' : ''}</span>
          </div>`).join('')}`;
      }).join('') || '<div class="pad muted">под фильтр ничего не подошло</div>'}</div>
      <div class="rep-detail">${RS.detail ? renderTestDetail() :
        '<div class="pad muted">выберите тест слева</div>'}</div>
    </div>`;
}

function renderTestDetail(detail = RS.detail, attachment = RS.att, attachmentName = RS.attName) {
  const d = detail;
  const t = d.test;
  const sd = d.statusDetails || {};
  const stepRows = [];
  const walk = (steps, depth) => (steps || []).forEach((st) => {
    stepRows.push({ st, depth });
    walk(st.steps, depth + 1);
  });
  walk(d.steps, 0);

  const att = (a) => `<button class="chip" data-att="${esc(a.source)}"
      data-attn="${esc(a.name)}">${esc(a.name)}</button>`;

  return `<section class="win">
      <h3>${esc(t.name)}</h3>
      <div class="nodeid">${esc(t.nodeid)}</div>
      <div class="row" data-css="margin:6px 0">
        <span class="chip ${t.status === 'passed' ? 'ok' : 'bad'}">${esc(t.status)}</span>
        ${t.ms ? `<span class="chip">${Math.round(t.ms)} мс</span>` : ''}
        ${(d.labels || {}).feature ? `<span class="chip">${esc(d.labels.feature)}</span>` : ''}
        ${(d.labels || {}).story ? `<span class="chip">${esc(d.labels.story)}</span>` : ''}
      </div>
      ${(d.parameters || []).length ? `<div class="chips">${d.parameters.map((p) =>
        `<span class="chip">${esc(p.name)}=${esc(p.value)}</span>`).join('')}</div>` : ''}
      ${sd.message ? `<div class="err" data-css="margin-top:8px">${esc(
        String(sd.message).split('\n')[0])}</div>
        <pre class="errb">${esc(String(sd.message).split('\n').slice(1, 10).join('\n'))}</pre>`
        : ''}
      ${(d.attachments || []).length ? `<h3 data-css="margin-top:10px">Вложения теста</h3>
        <div class="chips">${d.attachments.map(att).join('')}</div>` : ''}
    </section>

    <section class="win">
      <h3>Шаги (${stepRows.length})</h3>
      <div class="steps">${stepRows.map(({ st, depth }) => `
        <div class="step" data-css="padding-left:${depth * 14}px">
          <span class="st st-${esc(st.status || 'unknown')}"></span>
          <span class="sn">${esc(st.name || '')}</span>
          ${(st.attachments || []).map(att).join('')}
        </div>`).join('') || '<div class="muted">шагов нет</div>'}</div>
    </section>

    ${attachment ? `<section class="win">
      <h3>${esc(attachmentName)} <span class="chip">${attachment.size} б</span></h3>
      ${attachment.image ? `<img class="shot" src="${esc(attachment.image)}" alt="">`
        : `<pre class="attach">${esc(attachment.text || '')}</pre>`}
    </section>` : ''}

    <div class="row" data-css="margin-top:8px">
      <button class="act sm" data-export-test="${esc(t.file || '')}">Экспорт теста JSON</button>
      ${rerunButton(t.nodeid)}
    </div>`;
}

/* ------------------------------------------------------------- тест-кейсы */
function viewCases() {
  if (!CS.loaded && !CS.loading) loadTestCases();
  const summary = CS.summary || {};
  const rows = CS.items.map((item) => {
    const bad = item.status === 'failed' || item.status === 'broken';
    return `<div class="rep-row case-row ${CS.open === item.file && CS.run === item.runKey ? 'on' : ''} ${bad ? 'bad' : ''}"
      role="button" tabindex="0" aria-label="Открыть тест-кейс ${esc(item.name)}"
      data-case-open="${esc(item.file)}" data-case-run="${esc(item.runKey)}">
      <span class="st st-${esc(item.status)}"></span>
      <span class="nm"><strong>${esc(item.name)}</strong>
        <small>${esc(item.suiteLabel || item.suite)} · ${esc(window.vehaDashboard.dateText(item.observedAt))}</small>
        <small class="nodeid">${esc(item.nodeid)}</small></span>
      <span class="muted">${item.ms ? Math.round(item.ms) + ' мс' : ''}</span>
      ${item.attachmentCount ? `<span class="chip">${num(item.attachmentCount)} влож.</span>` : ''}
    </div>`;
  }).join('');
  return `<div class="page-heading"><div><h1>Тест-кейсы</h1>
      <p>Последнее известное состояние каждого variant по сохранённым опубликованным прогонам
        и текущему raw. Ручной перезапуск попадает сюда из текущего raw.</p></div></div>
    <div class="filters">
      ${[['', 'все'], ['issues', 'актуальные баги'], ['failed', 'failed'], ['broken', 'broken'],
        ['passed', 'passed'], ['skipped', 'skipped']].map(([status, label]) =>
        `<button class="chip ${CS.status === status ? 'on' : ''}" data-case-status="${status}">${label}</button>`).join('')}
      <input type="search" data-case-q value="${esc(CS.q)}" placeholder="тест, фича, nodeid…">
      <select data-case-suite aria-label="Набор тестов"><option value="">все наборы</option>
        ${CS.suites.map((item) => `<option value="${esc(item.key)}" ${CS.suite === item.key ? 'selected' : ''}>${
          esc(item.label || item.key)}</option>`).join('')}</select>
      <span class="muted">${num(CS.total)} из ${num(summary.total)} · источников ${num(summary.runCount)}
        · последнее наблюдение ${esc(window.vehaDashboard.dateText(summary.latestObservation))}</span>
    </div>
    <div class="home-context-note">Это не оценка удалённой истории: реестр ограничен доступными
      saved runs и текущим raw. Статус относится к последнему наблюдению именно этого кейса.</div>
    ${CS.error ? `<div class="warn" role="alert">${esc(CS.error)}</div>` : ''}
    <div class="report case-catalog">
      <div class="rep-list">${CS.loading ? '<div class="pad muted">обновляю реестр…</div>' : ''}
        ${rows || (!CS.loading ? '<div class="pad muted">тест-кейсов в этом срезе нет</div>' : '')}
        <div class="row pad"><button class="act sm" data-case-page="-1" ${CS.offset ? '' : 'disabled'}>← Новее</button>
          <button class="act sm" data-case-page="1" ${CS.truncated ? '' : 'disabled'}>Ещё →</button>
          <span class="muted">${CS.total ? `${CS.offset + 1}–${CS.offset + CS.items.length} из ${CS.total}` : ''}</span></div>
      </div>
      <div class="rep-detail">${CS.detail ? renderTestDetail(CS.detail, CS.att, CS.attName)
        : '<div class="pad muted">Выберите кейс: справа будут шаги, вложения и перезапуск.</div>'}</div>
    </div>`;
}

async function loadTestCases() {
  const request = ++CS.request;
  CS.loading = true; CS.error = '';
  if (tab === 'cases') render();
  try {
    const payload = await window.vehaApi.testCases(
      CS.status, CS.q, CS.suite, CS.limit, CS.offset);
    if (request !== CS.request) return;
    Object.assign(CS, payload, { loaded: true, loading: false });
  } catch (error) {
    if (request !== CS.request) return;
    CS.loading = false; CS.loaded = true; CS.error = 'Реестр не прочитан: ' + error;
  }
  if (tab === 'cases') render();
}

async function openCase(file, run) {
  if (!file) return;
  const request = ++CS.detailRequest;
  CS.open = file; CS.run = run || ''; CS.detail = null; CS.att = null; CS.error = '';
  CS.attachmentRequest += 1;
  go('cases');
  try {
    const detail = await window.vehaApi.test(file, CS.run);
    if (request !== CS.detailRequest || CS.open !== file || CS.run !== (run || '')) return;
    CS.detail = detail;
  } catch (error) {
    if (request !== CS.detailRequest) return;
    CS.error = 'Тест-кейс не открыт: ' + error;
  }
  if (tab === 'cases') render();
}

async function openCaseAttachment(source, name) {
  const request = ++CS.attachmentRequest;
  const test = CS.open, run = CS.run;
  CS.att = null; CS.attName = name; CS.error = '';
  try {
    if (source.endsWith('.png')) {
      CS.att = { size: 0, image: window.vehaApi.attachmentImage(source, run) };
    } else {
      const attachment = await window.vehaApi.attachment(source, run);
      if (request !== CS.attachmentRequest || CS.open !== test || CS.run !== run) return;
      CS.att = attachment;
    }
  } catch (error) {
    if (request !== CS.attachmentRequest) return;
    CS.att = { text: 'не прочитать: ' + error, size: 0 };
    CS.error = 'Вложение не открыто: ' + error;
  }
  if (tab === 'cases') render();
}

async function selectRun(run) {
  const request = ++RS.runRequest;
  RS.error = '';
  try {
    const selected = await window.vehaApi.graph(false, run);
    if (request !== RS.runRequest) return;
    // Сначала успешный graph, потом смена состояния: 404 не должен оставить
    // интерфейс наполовину переключённым на несуществующий прогон.
    RS.run = run; RS.loaded = false; RS.tests = []; RS.total = 0;
    RS.open = null; RS.detail = null;
    if (RS.collapsed) RS.collapsed.clear();
    if (RS.expanded) RS.expanded.clear();
    RS.att = null; RS.attName = '';
    RS.testsRequest += 1; RS.detailRequest += 1; RS.attachmentRequest += 1;
    g = { ...g, ...selected };
  } catch (e) {
    if (request !== RS.runRequest) return;
    RS.error = 'прогон не открыт: ' + e;
  }
  if (tab === 'run') render();
}

async function loadTests() {
  const request = ++RS.testsRequest;
  // Точный статус и поиск фильтрует и сервер; «проблемы» — объединение на клиенте.
  const status = RS.status === 'issues' ? '' : RS.status, q = RS.q, run = RS.run;
  RS.loaded = true;
  RS.error = '';
  try {
    const d = await window.vehaApi.tests(status, q, 2000, run);
    if (request !== RS.testsRequest) return;
    RS.tests = d.tests || [];
    RS.total = d.total || 0;
  } catch (e) {
    if (request !== RS.testsRequest) return;
    RS.tests = []; RS.total = 0;
    RS.error = 'список тестов не прочитан: ' + e;
  }
  if (tab === 'run') render();
}

async function openTest(file, fromRequirement = false) {
  const request = ++RS.detailRequest;
  const run = RS.run, previousOpen = RS.open;
  RS.open = file; RS.att = null; RS.attName = ''; RS.error = '';
  RS.attachmentRequest += 1;
  try {
    const detail = await window.vehaApi.test(file, run);
    if (request !== RS.detailRequest || RS.run !== run || RS.open !== file) return;
    RS.detail = detail;
  } catch (e) {
    if (request !== RS.detailRequest || RS.run !== run || RS.open !== file) return;
    // Старая карточка остаётся целой; рядом видна причина, а не пустота после 404.
    RS.open = previousOpen;
    RS.error = fromRequirement && run
      ? 'Тест из требования недоступен в выбранном сохранённом прогоне: ' + e
      : 'тест не открыт: ' + e;
  }
  if (tab === 'run') render();
}

async function openAttachment(source, name) {
  const request = ++RS.attachmentRequest;
  const run = RS.run, test = RS.open;
  RS.att = null; RS.attName = name; RS.error = '';
  try {
    if (source.endsWith('.png')) {
      RS.att = { size: 0, image: window.vehaApi.attachmentImage(source, run) };
    } else {
      const att = await window.vehaApi.attachment(source, run);
      if (request !== RS.attachmentRequest || RS.run !== run || RS.open !== test) return;
      RS.att = att;
    }
  } catch (e) {
    if (request !== RS.attachmentRequest || RS.run !== run || RS.open !== test) return;
    RS.att = { text: 'не прочитать: ' + e, size: 0 };
    RS.error = 'вложение не открыто: ' + e;
  }
  if (tab === 'run') render();
}

/* ------------------------------------------------------------------- live */
/* Состояние стенда рядом с картой: контейнеры и поток merge request'ов.
 * Сервер читает снимки из `live.snapshot_dir` (`veha/viz/live.py`) и сам наружу
 * не ходит: откуда снимки берутся — дело адаптеров. */
const LV = {
  containers: null, mrs: null, logs: null, logOf: '', generation: '',
  poll: 0, auto: true, loading: false,
  runFor: '',            // номер МР, для которого выбирают набор
};

function viewLive() {
  // В снимке «Live» — только чтение: состояние и очередь на момент снимка; опрос, лог
  // контейнера и отметки МР требуют сервера.
  const OFF = window.vehaApi.isStatic;
  if (!LV.containers && !LV.loading) loadLive();
  // наборы и история нужны для кнопки «прогнать» у МР
  if (!RN.loaded) loadRunner();
  const c = LV.containers, m = LV.mrs;
  const stale = [c, m].find((item) => item && item.stale);
  const staleBlock = stale ? `<div class="warn" role="alert"><b>Данные не Live.</b>
    ${esc(stale.staleReason || 'источник недоступен')}<br>
    Показано последнее валидное поколение <code>${esc(stale.generation || '—')}</code>
    от ${esc(stale.at || 'время неизвестно')}. Это не утверждение, что контейнеры упали.</div>` : '';

  const cState = (x) => x.down ? 'bad' : (x.restarting ? 'warn' : 'ok');
  const containersBlock = !c ? '<div class="pad muted">читаю снимок контейнеров…</div>'
    : (!c.enabled ? `<div class="warn">${esc(c.note || 'снимка состояния контейнеров нет')}</div>`
    : (c.error ? `<div class="warn">состояние контейнеров: ${esc(c.error)}</div>` : `
      <div class="runbar">
        <span class="stat">контейнеров <b>${c.total}</b></span>
        <span class="stat ${c.down ? 'bad' : 'ok'}">down <b>${c.down}</b></span>
        ${c.restarting ? `<span class="stat bad">restarting <b>${c.restarting}</b></span>` : ''}
        <span class="stat">обновлено <b>${when(c.at)}</b></span>
      </div>
      <div class="cgrid">${c.containers.map((x) => `
        <div class="cbox ${cState(x)} ${LV.logOf === x.id ? 'on' : ''}" data-clog="${esc(x.id)}"
             title="${esc(x.status || '')}">
          <div class="ch"><span class="st st-${x.down ? 'failed' : (x.restarting ? 'broken' : 'passed')}"></span>
            <b>${esc(x.name)}</b></div>
          <div class="cm">${esc(x.state)}${x.uptime ? ' · ' + esc(x.uptime) : ''}</div>
          <div class="cm">${x.key ? `<span class="chip">${esc(x.key)}</span>` : ''}
            <span class="muted">${esc((x.image || '').split('/').pop().slice(0, 28))}</span></div>
        </div>`).join('')}</div>`));

  // прогоны, привязанные к МР: очередь проверки должна быть видна рядом со
  // строкой, а не в другой вкладке
  const mrRuns = {};
  (RN.history || []).forEach((h) => {
    const iid = (h.mr || {}).iid;
    if (iid) (mrRuns[iid] ||= []).push(h);
  });

  const mrRow = (x) => `<tr class="click" data-mr="${num(x.iid)}">
      <td><a href="${esc(safeUrl(x.url))}" target="_blank" rel="noopener">!${num(x.iid)}</a></td>
      <td>${esc(x.title || '')}</td>
      <td><span class="chip ${x.state === 'opened' ? '' : 'ok'}">${esc(x.state)}</span></td>
      <td class="muted">${esc(x.author || '')}</td>
      <td class="muted">${esc((x.merged || x.updated || '').slice(0, 10))}</td>
      <td>${x.check
        ? `<span class="chip ${x.check === 'checked' ? 'ok' : 'bad'}">${esc(x.check)}</span>`
        : '<span class="muted">—</span>'}</td>
      <td class="row">${OFF ? window.vehaApi.offline('прогнать · отметить') : `
        <button class="act sm" data-mrrun="${num(x.iid)}"
          ${RN.busy ? 'disabled title="прогон уже идёт"' : ''}>прогнать</button>
        <button class="act sm" data-mrset="checked" data-iid="${num(x.iid)}">проверен</button>
        <button class="act sm" data-mrset="todo" data-iid="${num(x.iid)}">в очередь</button>`}
      </td>
    </tr>
    ${(mrRuns[x.iid] || []).slice(0, 2).map((h) => `<tr class="mrrun">
      <td></td><td colspan="6" class="muted">прогон «${esc(h.label || h.suite)}»
        ${esc(when(h.startedAt))}: ${h.passed || 0} прошло${
        (h.failed || 0) + (h.broken || 0) ? `, <b class="bad">${
          (h.failed || 0) + (h.broken || 0)} упало</b>` : ''}</td>
    </tr>`).join('')}`;

  const mrsBlock = !m ? '<div class="pad muted">читаю очередь МР…</div>'
    : (!m.enabled ? `<div class="warn">${esc(m.note || 'очереди МР нет')}</div>`
    : (m.error ? `<div class="warn">очередь МР не прочитана: ${esc(m.error)}</div>` : `
      <div class="runbar">
        <span class="stat">открытых <b>${m.opened}</b></span>
        <span class="stat">смерженных <b>${m.merged}</b></span>
        <span class="stat ${m.unchecked ? 'bad' : 'ok'}">не проверено <b>${m.unchecked}</b></span>
        <span class="stat">${esc(m.project || '')}</span>
      </div>
      ${m.warn ? `<div class="warn">${esc(m.warn)}</div>` : ''}
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>MR</th><th>Название</th><th>Состояние</th><th>Автор</th>
          <th>Дата</th><th>Проверка</th><th></th></tr></thead>
        <tbody>${m.mrs.map(mrRow).join('')}</tbody></table></div>`));

  return staleBlock + `<div class="filters">${OFF ? `<div class="warn">Снимок стенда на момент сборки
      демо — только чтение. Опрос стенда, лог контейнера в реальном времени, прогон и
      отметки merge request'ов — ${window.vehaApi.OFFLINE}: им нужен сервер veha.</div>` : `
      <button class="act" data-live-reload>Обновить сейчас</button>
      <label class="check"><input type="checkbox" data-live-auto ${LV.auto ? 'checked' : ''}>
        обновлять автоматически</label>
      <span class="muted">${LV.loading ? 'опрашиваю…' : ''}</span>`}
    </div>
    ${LV.runFor ? `<section class="win">
      <h3>Прогон в счёт !${esc(LV.runFor)}</h3>
      <div class="hint-row">Прогон привяжется к этому merge request'у: запись
        попадёт в историю с его номером, а по итогу проставится отметка
        проверки. <b>Атлас не проверяет, что на стенде развёрнута именно эта
        ветка</b> — тесты идут на общий стенд, каким бы он ни был. Убедитесь,
        что МР выкачен, иначе проверите не то.</div>
      <div class="chips">${(RN.suites || []).map((sv) =>
        `<button class="act sm" data-mrsuite="${esc(sv.key)}">${esc(sv.label)}</button>`).join('')}
        <button class="act sm" data-mrcancel>отмена</button></div>
    </section>` : ''}
    <div class="cols">
      <section class="win"><h3>Контейнеры стенда</h3>${containersBlock}</section>
      <section class="win"><h3>Merge request'ы</h3>${mrsBlock}</section>
    </div>
    ${LV.logs ? `<section class="win">
      <h3>Лог контейнера ${esc(LV.logOf)}
        ${LV.logs.stale ? '<span class="chip warn">не Live</span>' : ''}
        ${LV.logs.errorCount ? `<span class="chip bad">${LV.logs.errorCount} ошибок</span>` : ''}</h3>
      ${LV.logs.staleReason ? `<p class="warn">${esc(LV.logs.staleReason)}</p>` : ''}
      <pre class="logview">${(LV.logs.lines || []).map((l) =>
        `<span class="${/error|exception|fatal/i.test(l) ? 'err' : ''}">${esc(l)}</span>`)
        .join('\n') || esc(LV.logs.note || 'пусто')}</pre>
    </section>` : ''}`;
}

function when(ts) {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

async function loadLive() {
  LV.loading = true;
  const pull = async (url) => {
    try { return await url(); } catch (e) { return { error: String(e) }; }
  };
  // Контейнеры задают generation; очередь МР читается уже строго из того же снимка.
  const c = await pull(window.vehaApi.liveContainers);
  const previous = LV.generation;
  LV.containers = c;
  LV.generation = c.generation || '';
  if (previous !== LV.generation) { LV.logs = null; LV.logOf = ''; }
  if (AT().setContainerState) AT().setContainerState(c);
  if (tab === 'live') render();
  LV.mrs = await pull(() => window.vehaApi.liveMrs(LV.generation));
  LV.loading = false;
  if (tab === 'live') render();
  scheduleLive();
}

function scheduleLive() {
  clearTimeout(LV.poll);
  if (!LV.auto || window.vehaApi.isStatic) return;   // снимок не меняется: опрашивать нечего
  LV.poll = setTimeout(loadLive, 60000);
}

async function setMr(iid, status) {
  try {
    LV.mrs = await (await fetch('/api/live/mr', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ iid: Number(iid), status, generation: LV.generation }),
    })).json();
  } catch (e) { /* ошибку покажет следующий опрос */ }
  render();
}

async function loadContainerLog(cid) {
  LV.logOf = cid;
  if (window.vehaApi.isStatic) {
    LV.logs = { lines: [], note: `лог контейнера в реальном времени — ${window.vehaApi.OFFLINE}` };
    render();
    return;
  }
  LV.logs = { lines: [], note: 'читаю…' };
  render();
  try {
    LV.logs = await window.vehaApi.liveContainerLog(cid, LV.generation);
  } catch (e) { LV.logs = { lines: [], note: 'не прочитать: ' + e }; }
  render();
}

/* ---------------------------------------------------------------- раннер */
/* Запуск наборов прямо из атласа. Прогресс читается из вывода pytest, поэтому
 * визуал может отставать на секунду — тесты от этого не страдают. */
const RN = { suites: [], history: [], trend: [], trendSeries: [], run: null,
             historyState: null, historyWrite: null, chain: null,
             queue: [], expanded: new Set(), groupOpen: new Set(['Основные наборы']),
             busy: false, loaded: false, poll: 0, note: '' };

const REPORT_LABELS = { not_run: 'не запущен', running: 'собирается', no_results: 'нет результатов',
                        published: 'опубликован', failed: 'ошибка', rotation_failed: 'ошибка ротации',
                        missing: 'снимок удалён' };
function allureUrl(report, suite) {
  if (!report || report.status !== 'published' || !report.snapshot || !suite) return '';
  return `/allure/${encodeURIComponent(suite)}/${encodeURIComponent(report.snapshot)}/index.html`;
}
function reportChip(report, suite) {
  if (!report || !report.status) return '';
  const bad = report.status === 'failed' || report.status === 'rotation_failed'
    || report.status === 'missing';
  const ok = report.status === 'published';
  const url = allureUrl(report, suite);
  const label = `Allure: ${REPORT_LABELS[report.status] || report.status}`;
  return url
    ? `<a class="chip ${ok ? 'ok' : ''}" href="${esc(url)}" target="_blank" rel="noopener" title="Открыть опубликованный отчёт">${esc(label)}</a>`
    : `<span class="chip ${bad ? 'bad' : (ok ? 'ok' : '')}" title="${esc(report.error || 'отчёт не опубликован')}">${esc(label)}</span>`;
}

function chainBuilder() {
  const OFF = window.vehaApi.isStatic;
  const queue = RN.queue.map((key, index) => {
    const suite = RN.suites.find((item) => item.key === key) || { label: key };
    return `<div class="chain-row"><span class="chain-index">${index + 1}</span>
      <strong>${esc(suite.label)}</strong><span class="spacer"></span>
      <button class="act sm" data-chain-up="${index}" ${index === 0 ? 'disabled' : ''} title="Выше">↑</button>
      <button class="act sm" data-chain-down="${index}" ${index === RN.queue.length - 1 ? 'disabled' : ''} title="Ниже">↓</button>
      <button class="act sm" data-chain-remove="${index}" title="Убрать">×</button></div>`;
  }).join('');
  const active = RN.chain;
  const activeBlock = active ? `<section class="win chain-status"><h3>Цепочка ${esc(active.id)}
      <span class="chip ${active.status === 'done' ? 'ok' : active.status === 'running' ? '' : 'bad'}">${esc(active.status)}</span></h3>
    <div class="runbar"><span>шаг ${num(active.index) + 1} из ${num(active.total)}</span>
      ${active.note ? `<span class="warn">${esc(active.note)}</span>` : ''}
      ${active.status === 'running' ? '<button class="act sm" data-chain-stop>Остановить</button>' : ''}</div>
    <div class="chips">${(active.items || []).map((item) => `<span class="chip ${
      item.status === 'done' ? 'ok' : item.status === 'error' ? 'bad' : ''}">${esc(item.suite)} · ${esc(item.status)}</span>`).join('')}</div>
  </section>` : '';
  return `<section class="win chain-builder"><div class="chain-head"><div><h2>Конструктор прогонов</h2>
      <p class="muted">Наборы выполнятся последовательно, каждый со своим Allure и записью истории.</p></div>
      <div class="row"><button class="act sm" data-chain-clear ${RN.queue.length ? '' : 'disabled'}>Очистить</button>
      <button class="act primary sm" data-chain-start ${!RN.queue.length || RN.busy || OFF ? 'disabled' : ''}>
        Запустить цепочку</button></div></div>
    ${queue || '<div class="home-empty">Добавьте наборы из списка ниже — порядок можно менять.</div>'}
    ${activeBlock}</section>`;
}

async function startChain() {
  if (!RN.queue.length || RN.busy) return;
  const full = RN.suites.filter((item) => RN.queue.includes(item.key) && item.mapFull);
  if (full.length && !window.confirm(`В цепочке есть полные прогоны: ${
    full.map((item) => item.label).join(', ')}. Продолжить?`)) return;
  try {
    const response = await fetch('/api/runner/chain', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ suites: RN.queue }),
    });
    const data = await response.json();
    if (!response.ok) { RN.note = data.detail || 'цепочка не запущена'; render(); return; }
    RN.queue = []; RN.busy = true; RN.chain = data.chain || null; RN.note = '';
    render(); pollRunner();
  } catch (error) { RN.note = String(error); render(); }
}

function suiteGroup(sv) {
  const key = sv.key || '';
  const scope = sv.scope || sv.mapScope || 'api';
  if (scope === 'ui') return 'UI · браузерные наборы';
  if (key === 'api' || key === 'smoke') return 'Основные наборы';
  if (key.startsWith('api_shard_')) return 'API · controlled shards';
  if (key.startsWith('api_recovery')) return 'API · recovery';
  if (key === 'acceptance' || key === 'computation_optin') return 'Opt-in';
  return 'API · сервисы и слои';
}

function viewRunner() {
  if (!RN.loaded) { loadRunner(); return '<div class="pad muted">читаю наборы…</div>'; }
  const OFF = window.vehaApi.isStatic;
  const r = RN.run;
  // процент pytest (есть и под xdist), иначе своё деление; итог — 100%
  const pct = !r ? 0 : (r.complete ? 100 : (num(r.pct) || (r.total
    ? Math.round((num(r.done) / num(r.total)) * 100) || 0 : 0)));
  const live = r && r.status === 'running';

  const progress = !r ? '' : `
    <section class="win">
      <h3>${esc(r.label)}
        <span class="chip ${live ? '' : (r.failed ? 'bad' : 'ok')}">${esc(r.status)}</span>
      </h3>
      <div class="stack"><i data-css="width:${pct}%;background:${
        r.failed ? 'var(--warn)' : 'var(--ok)'}"></i></div>
      <div class="runbar" data-css="margin-top:8px">
        <span class="stat">${num(r.done)}/${num(r.total) || '?'}</span>
        <span class="stat ok">passed <b>${num(r.passed)}</b></span>
        <span class="stat ${r.failed ? 'bad' : ''}">failed <b>${num(r.failed)}</b></span>
        ${r.broken ? `<span class="stat bad">broken <b>${num(r.broken)}</b></span>` : ''}
        ${r.skipped ? `<span class="stat">skipped <b>${num(r.skipped)}</b></span>` : ''}
        <span class="stat">${ms(r.wallMs)}</span>
        ${reportChip(r.report, r.suite)}
      </div>
      ${r.current ? `<div class="nodeid">сейчас: ${esc(r.current)}</div>` : ''}
      ${(r.failures || []).length ? `<div class="chips pad-b">${
        r.failures.slice(-8).map((f) => `<button class="chip bad" data-failnode="${esc(f)}"
          title="${esc(f)}">${esc(f.split('::').pop())}</button>`).join('')}</div>` : ''}
      ${live ? '<button class="act sm" data-run-stop>Остановить</button>' : ''}
      <pre class="logview" data-css="max-height:150px;margin-top:8px">${
        (r.tail || []).slice(-14).map(esc).join('\n')}</pre>
    </section>`;

  const suiteQ = (RN.q || '').toLowerCase();
  const suiteScope = RN.mapScope || '';
  const suiteRows = RN.suites.filter((sv) => {
    const scope = sv.scope || sv.mapScope || 'api';
    return (!suiteScope || scope === suiteScope)
      && (!suiteQ || `${sv.key} ${sv.label} ${sv.note || ''}`.toLowerCase().includes(suiteQ));
  });
  const card = (sv) => {
    const scope = sv.scope || sv.mapScope || 'api';
    const expanded = RN.expanded.has(sv.key);
    return `<div class="suite ${expanded ? 'expanded' : ''}">
      <div class="suite-main"><div class="sn">${esc(sv.label)}</div>
        <div><span class="chip">${scope === 'ui' ? 'UI' : 'API'}</span>${sv.mapFull
          ? ' <span class="chip warn" title="Полный прогон заменяет накопленную карту своей области">полный для карты</span>'
          : ''}</div>
        <div class="muted">${esc(sv.note || sv.args.join(' '))}</div></div>
      <div class="suite-actions">
        <button class="act sm" data-chain-add="${esc(sv.key)}" ${OFF || RN.busy ? 'disabled' : ''}>+ в цепочку</button>
        <button class="act sm" data-suite-toggle="${esc(sv.key)}" aria-expanded="${expanded}">${expanded ? 'Скрыть' : 'Подробнее'}</button>
        ${OFF ? window.vehaApi.offline('Запустить')
          : `<button class="act sm" data-run="${esc(sv.key)}" ${RN.busy ? 'disabled' : ''}>
          Запустить</button>`}
      </div>
      ${expanded ? `<div class="suite-detail"><div><b>Ключ:</b> <code>${esc(sv.key)}</code></div>
        <div><b>Аргументы:</b> <code>${esc(sv.args.join(' '))}</code></div>
        <div><b>Область карты:</b> ${esc(scope)}${sv.mapFull ? ' · полная замена области' : ' · частичное обновление'}</div>
        <div><b>Назначение:</b> ${esc(sv.note || 'не задано')}</div></div>` : ''}
    </div>`;
  };
  const groups = {};
  suiteRows.forEach((sv) => (groups[suiteGroup(sv)] ||= []).push(card(sv)));
  const searching = Boolean(suiteQ || suiteScope);
  const cards = Object.entries(groups).map(([name, items]) => {
    const open = searching || RN.groupOpen.has(name);
    return `<details class="suite-group" data-suite-group="${esc(name)}" ${open ? 'open' : ''}>
      <summary>${esc(name)} <span class="chip">${items.length}</span></summary>
      <div class="suites">${items.join('')}</div></details>`;
  }).join('');

  const hist = RN.history.slice().reverse().map((h) => {
    const cov = h.coverage || {};
    const cn = h.containers || {};
    return `<tr>
      <td>${esc(new Date(h.startedAt * 1000).toLocaleString('ru-RU'))}</td>
      <td>${esc(h.label || h.suite)}${h.mr && h.mr.iid
        ? ` <a class="chip" href="${esc(safeUrl(h.mr.url))}" target="_blank"
             rel="noopener" title="${esc(h.mr.title || '')}">!${num(h.mr.iid)}</a>` : ''}</td>
      <td><span class="chip ${h.failed ? 'bad' : 'ok'}">${num(h.passed)}/${num(h.total)}</span></td>
      <td class="num">${num(h.failed) || ''}</td>
      <td class="num">${ms(h.wallMs)}</td>
      <td>${reportChip(h.report, h.suite) || '<span class="muted">—</span>'}</td>
      <td class="num">${cov.partialRun
        ? `<span class="chip" title="${esc((cov.partialReasons || []).join(', '))
          || 'в тренд среднего не входит'}">частичный: ${
          esc((cov.partialReasons || ['?'])[0])}</span>`
        : cov.endpoints === 0
          ? `<span class="chip" title="отчёт ничего не посчитал (endpoints: 0) — в тренд среднего не входит">не посчитано</span>`
          : cov.avg != null
            ? `${num(cov.avg)}%${cov.ruleMark ? ` <span class="chip" title="${
              esc('среднее посчитано не по правилу текущей серии тренда — с ней не сравнивается')
              }">${esc(cov.ruleMark)}</span>` : ''}`
            // partest 2.7.0: `null` при эндпоинтах — все строки exception, вне среднего
            : (num(cov.endpoints) > 0 ? '<span class="chip">не измерено: только exception</span>'
              : '—')}${
        (cov.optinText || []).length ? ` <span class="chip" title="${
          esc('opt-in: ' + cov.optinText.map(String).join('; '))}">opt-in</span>` : ''}</td>
      <td>${cn.down ? `<span class="chip bad" title="${esc((cn.bad || []).join(', '))}">
        ${num(cn.down)} лежит</span>` : '<span class="muted">стенд цел</span>'}</td>
    </tr>`;
  }).join('');

  return chainBuilder() + `<div class="filters">
      ${OFF ? `<div class="warn">Запуск наборов, остановка и очистка отчётов —
        ${window.vehaApi.OFFLINE}: им нужен сервер veha. История прогонов и тренд — из
        снимка.</div>` : `<button class="act" data-run-reload>Обновить</button>
      <button class="act" data-run-clean ${RN.busy ? 'disabled' : ''}
        title="Удалить allure-results — иначе прогоны копятся в одной папке">
        Очистить отчёты</button>`}
      ${RN.note ? `<span class="muted">${esc(RN.note)}</span>` : ''}
    </div>
    ${progress}
    <section class="win"><h3>Наборы <span class="chip">${suiteRows.length} из ${RN.suites.length}</span></h3>
      <div class="filters">
        <input type="search" data-suite-q value="${esc(RN.q || '')}" placeholder="набор, сервис или слой…">
        ${[['', 'все'], ['api', 'API'], ['ui', 'UI']].map(([value, label]) =>
          `<button class="chip ${suiteScope === value ? 'on' : ''}" data-suite-scope="${value}">${label}</button>`).join('')}
      </div>
      <div class="suites">${cards || '<div class="muted pad">под фильтр ничего не подошло</div>'}</div>
    </section>
    <section class="win">
      <h3>История прогонов <span class="chip">${RN.history.length}</span></h3>
      ${historyLine()}
      ${trendLine()}
      ${RN.history.length ? `<div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>Когда</th><th>Набор и МР</th><th>Итог</th><th>Упало</th>
          <th title="Запуск, cleanup и публикация отчёта">Полный цикл</th><th>Allure</th><th>Покрытие</th><th>Стенд</th></tr></thead>
        <tbody>${hist}</tbody></table></div>`
        : '<div class="muted">прогонов ещё не было</div>'}
    </section>`;
}

/* Одна строка о записи истории, если с ней что-то не так. Файл истории не понят
 * (`historyState` — newer, broken, invalid) — прогоны в него не пишутся, файл не тронут.
 * Иначе — чем кончилась последняя запись (`historyWrite`): пропуск или сбой, с
 * причиной. Записалось — молчим. */
function historyLine() {
  const st = RN.historyState, w = RN.historyWrite;
  if (st && st !== 'ok' && st !== 'missing') {
    return `<div class="warn">Файл истории не прочитан (${esc(st)}) — прогоны в него не `
      + 'пишутся, файл не тронут; причина — в шапке карты.</div>';
  }
  if (w && w.state && w.state !== 'written') {
    const when = num(w.at) ? ` (${esc(new Date(num(w.at) * 1000).toLocaleTimeString('ru-RU'))})` : '';
    return `<div class="warn">Последний прогон${when} в историю не записан: `
      + `${esc(w.reason || w.state)}${w.note ? '; ' + esc(w.note) : ''}</div>`;
  }
  // записан, но предел истории в atlas.yaml не годится — взят по умолчанию
  if (w && w.note) return `<div class="warn">${esc(w.note)}</div>`;
  return '';
}

/* Тренд среднего покрытия — строкой, только по полным прогонам: процент частичного
 * посчитан по части набора и с полным несравним. Нет полного набора — так и сказано.
 * Серии (`trendSeries`) делятся по правилу среднего (`avgRule`: partest 2.7.0 вынес
 * строки exception из среднего) и по состоянию opt-in-наборов (другой состав тестов):
 * одна линия нарисовала бы скачок, которого не было. Первой идёт серия последнего
 * полного прогона. */
function trendLine() {
  const full = RN.suites.some((s) => s.full);
  if (!full) {
    return '<div class="muted">Тренда покрытия не будет: в <code>runner.suites</code> '
      + 'нет набора с <code>full: true</code>.</div>';
  }
  const series = RN.trendSeries.length ? RN.trendSeries
    : (RN.trend.length ? [{ current: true, label: '', points: RN.trend }] : []);
  if (!series.length) {
    return '<div class="muted">Тренд покрытия (только полные прогоны): полных прогонов '
      + 'ещё не было.</div>';
  }
  // Серия без записи правила — не тренд: её точки могли быть посчитаны по разным
  // правилам, и стрелки нарисовали бы падение, которого не было. Только значения.
  const pts = (s) => (s.points || []).slice(-12).map((x) => pct(x.avg))
    .join(s.isTrend === false ? ', ' : ' → ');
  const notTrend = (s) => (s.isTrend === false ? ' (не тренд: правило среднего не записано)' : '');
  const many = series.length > 1;
  const WHY = {
    avgRule: {
      differs: 'правило среднего другое (exception в среднем или вне его) — с текущей серией несравнимо',
      unknown: 'у одной из серий правило среднего не записано — сопоставимость не подтверждена',
    },
    optin: {
      differs: 'opt-in-наборы решены иначе — другой состав тестов, с текущей серией несравнимо',
      unknown: 'у одной из серий нет записи opt-in — сопоставимость не подтверждена',
    },
  };
  const why = (s) => Object.entries(s.relationBy || { optin: s.relation })
    .map(([k, v]) => (WHY[k] || {})[v]).filter(Boolean).join('; ');
  const anyOptin = series.some((s) => s.label);
  // Смена правила видна строкой, а не только подсказкой: иначе разрыв тренда после
  // обновления partest выглядит как потеря истории.
  // Текст — по случаю: правило сменилось (записано у обеих и разное) или в прежних
  // записях его нет. Хвост про следующий прогон — только пока у текущей серии одна точка.
  const byRule = (v) => series.some((s) => s.relationBy && s.relationBy.avgRule === v);
  const cur = series.find((s) => s.current) || series[0];
  const oneNow = (cur.points || []).length < 2;
  const ruleText = cur.avgRule === null && (byRule('differs') || byRule('unknown'))
    ? 'У последнего прогона правило среднего не записано — прежние прогоны отдельной серией'
    : byRule('differs')
    ? 'Правило среднего сменилось (exception в среднем или вне его) — прежние прогоны отдельной серией'
    : byRule('unknown')
      ? 'В записях прежних прогонов правило среднего не записано — они отдельной серией' : '';
  const ruleBreak = ruleText ? `<div class="warn">${ruleText}${
    oneNow ? '; тренд — со следующего полного прогона' : ''}.</div>` : '';
  return ruleBreak + series.map((s) => {
    const label = [s.ruleLabel || '',
      s.label ? `opt-in: ${s.label}` : (many && anyOptin ? 'без записи opt-in' : '')]
      .filter(Boolean).join(', ');
    if (s.current) {
      const one = (s.points || []).length < 2;
      // одна точка — ещё не тренд: так начинается каждая новая серия
      return `<div class="muted" title="только полные прогоны">${one
        ? 'Покрытие последнего полного прогона' : 'Тренд покрытия'} `
        + `(только полные прогоны${label ? ', ' + esc(label) : ''}): <b>${pts(s)}</b>${
          one ? (ruleBreak ? '' : ' — тренд со следующего полного прогона')
            : esc(notTrend(s))}</div>`;
    }
    return `<div class="muted" title="${esc(why(s))}">отдельная серия — `
      + `${esc(label)}: <b>${pts(s)}</b>${esc(notTrend(s))}</div>`;
  }).join('');
}

async function loadRunner() {
  RN.loaded = true;
  try {
    const d = await window.vehaApi.runner();
    RN.suites = d.suites || []; RN.history = d.history || []; RN.trend = d.trend || [];
    RN.trendSeries = d.trendSeries || [];
    RN.historyState = d.historyState || null; RN.historyWrite = d.historyWrite || null;
    RN.busy = !!d.busy; RN.run = d.run || null; RN.chain = d.chain || null;
  } catch (e) { RN.note = 'не прочитать: ' + e; }
  // «Live» тоже показывает наборы и историю: там кнопка «прогнать» у МР
  if (tab === 'runner' || tab === 'live') render();
  pollRunner();
}

function pollRunner() {
  clearTimeout(RN.poll);
  if (!RN.busy) return;
  RN.poll = setTimeout(async () => {
    try {
      const d = await (await fetch('/api/runner/status')).json();
      RN.busy = !!d.busy; RN.run = d.run || RN.run; RN.chain = d.chain || RN.chain;
      // подсветка на карте идёт отдельно от кадра: анимация не должна
      // ни тормозить тесты, ни держать перерисовку сцены
      if (AT().setRunHighlight && RN.run) {
        AT().setRunHighlight(RN.run.touchedEndpoints || [],
                             RN.run.failedEndpoints || [],
                             (num(RN.run.failed) || 0) + (num(RN.run.broken) || 0));
      }
      if (!RN.busy) { await loadRunner(); return; }   // дописать историю
    } catch (e) { /* сеть моргнула — попробуем на следующем тике */ }
    if (tab === 'runner') render();
    pollRunner();
  }, 1200);
}

async function startRun(suite, mr) {
  const config = RN.suites.find((item) => item.key === suite);
  if (config && config.mapFull && !mr) {
    const warning = config.note ? `\n\n${config.note}` : '';
    if (!window.confirm(`Запустить полный прогон «${config.label}»?${warning}`)) return;
  }
  try {
    const r = await fetch('/api/runner/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mr ? { suite, mr: Number(mr) } : { suite }),
    });
    const d = await r.json();
    if (!r.ok) { RN.note = d.detail || 'не запустилось'; render(); return; }
    RN.busy = !!d.busy; RN.run = d.run; RN.note = '';
    render(); pollRunner();
  } catch (e) { RN.note = String(e); render(); }
}

/* -------------------------------------------------------------- плагины */
const PL = { loaded: false, plugins: [], pending: [], readonly: true, note: '', running: '' };

function viewPlugins() {
  if (!PL.loaded) { loadPlugins(); return '<div class="pad muted">читаю плагины…</div>'; }
  const pending = PL.pending.length ? `<div class="notes pad">Есть незавершённый прогон:
    ${PL.pending.map((p) => `<span class="chip bad">${esc(p.run_id || 'неизвестно')} · ${esc(p.state)}</span>`).join(' ')}
    Следующий запуск сначала выполнит проверенный recovery.</div>` : '';
  const cards = PL.plugins.map((p) => {
    const locked = PL.readonly || !p.editable;
    const schema = p.settingsSchema || {};
    const fields = Object.entries(schema).map(([key, s]) => {
      const value = (p.settings || {})[key];
      const common = `data-plugin-field="${esc(p.id)}" data-setting="${esc(key)}" data-kind="${esc(s.type)}"`;
      const input = s.type === 'boolean'
        ? `<input type="checkbox" ${common} ${value ? 'checked' : ''} ${locked ? 'disabled' : ''}>`
        : `<input type="${s.type === 'string' ? 'text' : 'number'}" ${common}
             value="${esc(value ?? '')}" ${s.type === 'integer' ? 'step="1"' : ''}
             ${locked ? 'disabled' : ''}>`;
      return `<label class="lbl">${esc(key)} ${input}</label>`;
    }).join('');
    const last = p.last || null;
    return `<section class="win">
      <h3>${esc(p.label)} <span class="chip ${p.required ? 'warn' : ''}">${p.required ? 'обязательный' : 'опциональный'}</span></h3>
      <div class="muted">${esc(p.id)} · ${(p.stages || []).map(esc).join(', ')} · timeout ${num(p.timeout)} с</div>
      <div class="runbar" data-css="margin-top:10px">
        <label class="lbl"><input type="checkbox" data-plugin-enabled="${esc(p.id)}"
          ${p.enabled ? 'checked' : ''} ${locked || p.required ? 'disabled' : ''}> включён</label>
        ${fields}
        ${locked ? '<span class="muted">только чтение</span>'
          : `<button class="btn sm" data-plugin-save="${esc(p.id)}">Сохранить для будущих прогонов</button>`}
        ${!PL.readonly && (p.stages || []).includes('recovery')
          ? `<button class="act sm" data-plugin-run="${esc(p.id)}" ${PL.running ? 'disabled' : ''}>
              ${PL.running === p.id ? 'Запускаю…' : 'Запустить сейчас'}</button>` : ''}
      </div>
      ${last ? `<div class="runbar" data-css="margin-top:10px"><span class="chip ${last.status === 'passed' ? 'ok' : 'bad'}">${esc(last.stage)} · ${esc(last.status)}</span>
        <span class="muted">${num(last.durationMs)} мс · ${last.finishedAt
          ? esc(new Date(last.finishedAt * 1000).toLocaleString('ru-RU')) : 'время не записано'}</span></div>
        <div>${esc(last.summary || '')}</div>
        ${last.output ? `<details><summary>Диагностика</summary><pre class="out">${esc(last.output)}</pre></details>` : ''}`
        : '<div class="muted" data-css="margin-top:8px">Ещё не выполнялся</div>'}
    </section>`;
  }).join('');
  return `${pending}${PL.note ? `<div class="notes pad">${esc(PL.note)}</div>` : ''}
    ${cards || '<div class="pad muted">В atlas.yaml нет раздела lifecycle_plugins.</div>'}`;
}

async function loadPlugins() {
  PL.loaded = true;
  try {
    const d = await window.vehaApi.plugins();
    PL.plugins = d.plugins || []; PL.pending = d.pending || []; PL.readonly = !!d.readonly;
  } catch (e) { PL.note = 'не прочитать: ' + e; }
  if (tab === 'plugins') render();
}

async function runPlugin(key) {
  if (PL.running) return;
  const plugin = PL.plugins.find((item) => item.id === key);
  if (!plugin || !window.confirm(`Запустить «${plugin.label}» сейчас?`)) return;
  PL.running = key; PL.note = '';
  render();
  try {
    const response = await fetch('/api/plugins/' + encodeURIComponent(key) + '/run', { method: 'POST' });
    const data = await response.json();
    PL.note = response.ok ? 'Операция завершена; результат обновлён.'
      : (data.detail || 'Операция не выполнена');
    if (response.ok) {
      PL.plugins = data.plugins || PL.plugins;
      PL.pending = data.pending || [];
    }
  } catch (error) { PL.note = String(error); }
  finally { PL.running = ''; render(); }
}

async function savePlugin(key) {
  const enabled = dockBody.querySelector('[data-plugin-enabled="' + key + '"]');
  const settings = {};
  dockBody.querySelectorAll('[data-plugin-field]').forEach((el) => {
    if (el.dataset.pluginField !== key) return;
    if (el.dataset.kind === 'boolean') settings[el.dataset.setting] = el.checked;
    else if (el.dataset.kind === 'string') settings[el.dataset.setting] = el.value;
    else settings[el.dataset.setting] = el.value === '' ? null : Number(el.value);
  });
  try {
    const r = await fetch('/api/plugins/' + encodeURIComponent(key) + '/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !!(enabled && enabled.checked), settings }),
    });
    const d = await r.json();
    PL.note = r.ok ? 'Сохранено; текущий прогон не изменён.' : (d.detail || 'Не сохранено');
    if (r.ok) { PL.plugins = d.plugins || []; PL.pending = d.pending || []; }
  } catch (e) { PL.note = String(e); }
  render();
}

/* ---------------------------------------------------------------- сервисы */
let serviceOpen = '';
function serviceDetail(s) {
  const label = String(s.label || s.key || '');
  const rows = endpoints().filter((n) => {
    const service = String(n.meta.service || '—');
    return service === label || service.toLowerCase() === label.toLowerCase();
  });
  return `<tr class="endpoint-detail"><td colspan="9"><div class="endpoint-detail-grid">
    <section><h3>${esc(label)}</h3>
      <p class="muted">${num(s.totalEndpoints)} эндпоинтов · среднее ${pct(s.avgCoverage)}</p>
      <div class="badges"><span class="chip ok">full ${num(s.full)}</span>
        <span class="chip">partial ${num(s.partial)}</span><span class="chip">empty ${num(s.empty)}</span></div>
      <div class="row"><button class="act sm" data-service-endpoints="${esc(label)}">Открыть эндпоинты сервиса</button>
        <button class="act sm" data-export-service="${esc(label)}">Экспорт JSON</button></div></section>
    <section><h4>Что внутри</h4>
      <p class="muted">Раскрывайте эндпоинты для проверок, тестов, требований и перехода в Атлас.</p></section>
  </div>
  <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Метод</th><th>Путь</th><th>Сервис</th>
    <th>Подтип</th><th>Покрытие</th><th>Нет TC</th><th>Вызовов</th><th>p95</th><th>Падений</th></tr></thead>
    <tbody>${rows.slice(0, 12).map(rowHtml).join('')}</tbody></table>
    ${rows.length > 12 ? `<div class="muted pad">показаны первые 12 из ${rows.length}</div>` : ''}</div></td></tr>`;
}

function viewServices() {
  // Тот же источник, что у эндпоинтов и Обзора: не selected coverage.services,
  // а фактические узлы текущего графа. Иначе Regions расходился с самим собой.
  const svc = window.vehaDashboard.serviceCoverage(g)
    .map((item) => ({ ...item, key: item.service, label: item.service }))
    .sort((a, b) => a.service.localeCompare(b.service, 'ru'));
  if (!svc.length) return '<div class="muted pad">нет coverage.json</div>';
  const runBySvc = {};
  endpoints().forEach((n) => {
    const k = n.meta.service || '—';
    (runBySvc[k] ||= { fail: 0, total: 0 });
    runBySvc[k].fail += n.meta.runFailed || 0;
    runBySvc[k].total += n.meta.runTotal || 0;
  });
  return `<div class="tbl-wrap"><table class="tbl">
    <thead><tr><th>Сервис</th><th>Эндпоинтов</th><th>Покрытие</th><th></th>
      <th>full</th><th>partial</th><th>empty</th><th>Вызовов</th><th>Падений</th></tr></thead>
    <tbody>${svc.map((s) => {
      const rr = runBySvc[s.label] || runBySvc[s.key] || { fail: 0 };
      return `<tr class="click" data-service="${esc(s.label)}">
        <td>${esc(s.label)}</td><td class="num">${num(s.totalEndpoints)}</td>
        ${s.avgCoverage == null || num(s.avgCoverage) === ''
          // partest 2.7.0: у сервиса из одних exception среднего нет — не ноль
          ? `<td class="num muted" title="${esc(`exception: ${num(s.exception) || 0}`)}">не измерено</td><td></td>`
          : `<td class="num">${pct(s.avgCoverage)}</td>
        <td class="barcell"><i data-css="width:${num(s.avgCoverage) || 0}%;background:${
          s.avgCoverage >= 99 ? 'var(--ok)' : s.avgCoverage > 0 ? 'var(--part)' : 'var(--line-2)'
        }"></i></td>`}
        <td class="num">${num(s.full)}</td><td class="num">${num(s.partial)}</td>
        <td class="num">${num(s.empty) || 0}</td><td class="num">${num(s.calls)}</td>
        <td class="num">${rr.fail ? `<span class="chip bad">${num(rr.fail)}</span>` : ''}</td>
      </tr>${serviceOpen === s.label ? serviceDetail(s) : ''}`;
    }).join('')}</tbody></table></div>`;
}

/* Кнопки шапки: «назад» по следу переходов и снятие выделения.
 * Обе появляются только тогда, когда есть что делать. */
function renderDockNav() {
  const back = document.getElementById('dock-back');
  if (back) {
    back.disabled = !trail.length;
    back.title = trail.length
      ? `Вернуться: ${(TABS.find(([k]) => k === trail[trail.length - 1]) || [])[1] || ''}`
      : '';
  }
}

/* Адрес раздела — часть состояния: ссылка, refresh и Back/Forward сохраняют контекст. */
function hashTab() {
  let value = location.hash.replace(/^#\/?/, '');
  try { value = decodeURIComponent(value); } catch (e) { return ''; }
  return value === 'map' || TABS.some(([key]) => key === value) ? value : '';
}
function writeHash(next) {
  const target = '#/' + next;
  if (location.hash !== target) history.pushState({ vehaTab: next }, '', target);
}
function applyHash() {
  const next = hashTab();
  if (!next) return false;
  if (next === 'map') { showSection('map', false); return true; }
  if (trail[trail.length - 1] === next) trail.pop();
  tab = next;
  section = sectionOf(tab);
  lastTab[section] = tab;
  showSection(section, false, true);
  return true;
}
window.addEventListener('hashchange', applyHash);

/* Переход на другую вкладку с запоминанием, откуда пришли. */
function go(next) {
  if (next !== tab) {
    trail.push(tab);
    if (trail.length > 20) trail.shift();
    tab = next;
  }
  section = sectionOf(tab);
  lastTab[section] = tab;
  writeHash(tab);
  // раздел мог смениться (из требования — в «Прогон»): шапка идёт за ним
  document.querySelectorAll('#sections [data-section]').forEach((b) => {
    if (b.dataset.section === section) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
}

/* ------------------------------------------------------------------ рендер */
function render() {
  // счётчик и снятие фильтров эндпоинтов — только в разделе, где фильтр живёт
  dockNote.hidden = section !== 'cov';
  const af = document.getElementById('active-filters');
  if (af) af.hidden = section !== 'cov';
  const tabs = (SECTIONS.find(([k]) => k === section) || SECTIONS[0])[2];
  const subbar = document.querySelector('.subbar');
  if (subbar) subbar.hidden = section === 'home';
  const fails = (num((g.run || {}).failed) || 0) + (num((g.run || {}).broken) || 0);
  document.getElementById('dock-tabs').innerHTML = tabs.map(([k, l]) => {
    const badge = k === 'run' && fails ? `<b>${fails}</b>` : '';
    return `<button data-tab="${k}"${tab === k ? ' aria-current="page"' : ''}>${l}${badge}</button>`;
  }).join('');
  if (section === 'map' && tab === 'map') {
    renderDockNav();
    dockBody.innerHTML = '';
    return;
  }
  renderDockNav();
  dockBody.innerHTML = ({ home: viewHome, overview: viewOverview, endpoints: viewEndpoints,
    requirementsCoverage: viewRequirementsCoverage, loadCoverage: viewLoadCoverage,
    matrix: viewMethod, links: viewLinks, specs: viewSpecs, sources: viewSources,
    atlasEndpoints: viewAtlasEndpoints,
    contract: viewContract, schema: viewSchema,
    runner: viewRunner, live: viewLive, log: viewLog, run: viewRun, cases: viewCases,
    services: viewServices, plugins: viewPlugins }[tab])();
  wire();
}

function wire() {
  if (tab === 'home') renderDashboard();
  dockBody.querySelectorAll('[data-covbasis]').forEach((el) =>
    el.addEventListener('click', () => { coverageBasis = el.dataset.covbasis; render(); }));
  dockBody.querySelectorAll('[data-coverage-tab]').forEach((el) =>
    el.addEventListener('click', () => openTab(el.dataset.coverageTab)));
  dockBody.querySelectorAll('[data-load-mode]').forEach((el) =>
    el.addEventListener('click', () => { loadMode = el.dataset.loadMode; loadOpen = ''; render(); }));
  dockBody.querySelectorAll('[data-load-open]').forEach((el) =>
    el.addEventListener('click', () => {
      loadOpen = loadOpen === el.dataset.loadOpen ? '' : el.dataset.loadOpen; render();
    }));
  dockBody.querySelectorAll('[data-export-load]').forEach((el) =>
    el.addEventListener('click', () => {
      const row = (((g.dimensions || {}).load || {}).history || [])
        .find((item) => (item.run || {}).id === el.dataset.exportLoad);
      if (row) downloadJson(`veha-load-${el.dataset.exportLoad.replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`, 'load', row);
    }));
  dockBody.querySelectorAll('[data-plugin-save]').forEach((el) =>
    el.addEventListener('click', () => savePlugin(el.dataset.pluginSave)));
  dockBody.querySelectorAll('[data-plugin-run]').forEach((el) =>
    el.addEventListener('click', () => runPlugin(el.dataset.pluginRun)));
  dockBody.querySelectorAll('[data-rmode]').forEach((el) =>
    el.addEventListener('click', () => { RS.mode = el.dataset.rmode; render(); }));
  dockBody.querySelectorAll('[data-mxmode]').forEach((el) =>
    el.addEventListener('click', () => { mxMode = el.dataset.mxmode; render(); }));
  // Строка ведёт на карту: узел выбран, его цепочка видна. Фильтр таблицы
  // остаётся на карте подсветкой — снять его можно там же.
  dockBody.querySelectorAll('[data-node]').forEach((el) => {
    if (el.dataset.node === selNode) el.classList.add('sel');
    el.addEventListener('click', () => {
      showSection('map');
      AT().select(el.dataset.node);
    });
  });
  dockBody.querySelectorAll('[data-contract-kind]').forEach((el) =>
    el.addEventListener('click', () => { contractKind = el.dataset.contractKind; render(); }));
  const contractSearch = dockBody.querySelector('[data-contract-q]');
  if (contractSearch) contractSearch.addEventListener('input', () => {
    contractQ = contractSearch.value; render();
    const again = dockBody.querySelector('[data-contract-q]');
    if (again) { again.focus(); again.setSelectionRange(9999, 9999); }
  });
  dockBody.querySelectorAll('[data-contract]').forEach((el) =>
    el.addEventListener('click', () => {
      contractOpen = contractOpen === el.dataset.contract ? '' : el.dataset.contract;
      render();
    }));
  dockBody.querySelectorAll('[data-source-open]').forEach((el) =>
    el.addEventListener('click', () => {
      const key = el.dataset.sourceOpen;
      const item = window.vehaDashboard.sources(g).find((row) => row.kind === key);
      if (item && item.problems.length) {
        sourceOpen = sourceOpen === key ? '' : key; render();
      } else {
        go(window.vehaDashboard.sourceTarget(key));
      }
    }));
  dockBody.querySelectorAll('[data-service]').forEach((el) =>
    el.addEventListener('click', () => {
      serviceOpen = serviceOpen === el.dataset.service ? '' : el.dataset.service;
      render();
    }));
  dockBody.querySelectorAll('[data-service-endpoints]').forEach((el) =>
    el.addEventListener('click', () => {
      F.service = el.dataset.serviceEndpoints;
      go('endpoints'); applyFilter();
    }));
  dockBody.querySelectorAll('[data-export-service]').forEach((el) =>
    el.addEventListener('click', () => {
      const label = el.dataset.exportService;
      const rows = endpoints().filter((n) => String(n.meta.service || '').toLowerCase() === label.toLowerCase());
      downloadJson(`veha-service-${label.replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`, 'service',
        { service: label, endpoints: rows });
    }));
  dockBody.querySelectorAll('[data-endpoint]').forEach((el) =>
    el.addEventListener('click', () => {
      const detail = el.nextElementSibling;
      if (!detail || !detail.classList.contains('endpoint-detail')) return;
      detail.hidden = !detail.hidden;
      el.setAttribute('aria-expanded', String(!detail.hidden));
    }));
  dockBody.querySelectorAll('[data-atlas-node]').forEach((el) =>
    el.addEventListener('click', () => { showSection('map'); AT().select(el.dataset.atlasNode); }));
  dockBody.querySelectorAll('[data-export-node]').forEach((el) =>
    el.addEventListener('click', () => {
      const node = g.nodes.find((item) => item.id === el.dataset.exportNode);
      if (node) downloadJson(`veha-${node.id.replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`, 'node', node);
    }));
  dockBody.querySelectorAll('[data-run-q]').forEach((el) =>
    el.addEventListener('click', () => {
      RS.q = el.dataset.runQ; RS.mode = 'tests'; RS.loaded = false; go('run');
    }));
  dockBody.querySelectorAll('[data-req-open]').forEach((el) =>
    el.addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('atlas:openreq', { detail: el.dataset.reqOpen }));
    }));
  dockBody.querySelectorAll('[data-lset]').forEach((el) =>
    el.addEventListener('click', () => { linkSet = el.dataset.lset; render(); }));
  const lqEl = dockBody.querySelector('[data-lq]');
  if (lqEl) lqEl.addEventListener('input', () => {
    linkQ = lqEl.value; render();
    const again = dockBody.querySelector('[data-lq]');
    if (again) { again.focus(); again.setSelectionRange(9999, 9999); }
  });
  // фильтры вкладки «Требования»: свой набор, чтобы не мешать фильтру эндпоинтов
  dockBody.querySelectorAll('[data-sp]').forEach((el) => {
    if (el.dataset.val !== undefined) {
      el.addEventListener('click', () => { SP[el.dataset.sp] = el.dataset.val; render(); });
      return;
    }
    const ev = el.tagName === 'SELECT' ? 'change' : 'input';
    el.addEventListener(ev, () => {
      SP[el.dataset.sp] = el.value;
      const focus = el.dataset.sp;
      render();
      const again = dockBody.querySelector(`[data-sp="${focus}"]`);
      if (again && ev === 'input') { again.focus(); again.setSelectionRange(9999, 9999); }
    });
  });
  // тест из требования открываем во вкладке «Отчёт»: там дерево шагов и вложения
  dockBody.querySelectorAll('[data-req-test]').forEach((el) =>
    el.addEventListener('click', () => {
      if (!el.dataset.reqTest) return;
      go('run'); RS.mode = 'tests';
      openTest(el.dataset.reqTest, true);
    }));
  dockBody.querySelectorAll('[data-sp-open]').forEach((el) =>
    el.addEventListener('click', () => {
      const list = dockBody.querySelector('.spec-list');
      const scrollTop = list ? list.scrollTop : 0;
      SP.open = el.dataset.spOpen;
      render();
      const again = dockBody.querySelector('.spec-list');
      if (again) again.scrollTop = scrollTop;
      const selected = [...dockBody.querySelectorAll('[data-sp-open]')]
        .find((item) => item.dataset.spOpen === SP.open);
      if (selected) selected.focus({ preventScroll: true });
    }));
  dockBody.querySelectorAll('[data-export-req]').forEach((el) =>
    el.addEventListener('click', () => {
      const requirement = ((g.specs || {}).requirements || []).find((r) => r.id === el.dataset.exportReq);
      if (requirement) downloadJson(`veha-${requirement.id.replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`,
        'requirement', requirement);
    }));
  dockBody.querySelectorAll('[data-set]').forEach((el) => el.addEventListener('click', () => {
    F[el.dataset.set] = el.dataset.val;
    // фильтр виден там, где он действует: в «Эндпоинтах», откуда бы ни нажали
    if (tab !== 'endpoints') go('endpoints');
    applyFilter();
  }));
  dockBody.querySelectorAll('[data-f]').forEach((el) => {
    const ev = el.tagName === 'SELECT' ? 'change' : 'input';
    el.addEventListener(ev, () => {
      F[el.dataset.f] = el.value;
      const focus = el.dataset.f;
      applyFilter();
      const again = dockBody.querySelector(`[data-f="${focus}"]`);
      if (again && ev === 'input') { again.focus(); again.setSelectionRange(9999, 9999); }
    });
  });
  const clear = document.getElementById('f-clear');
  if (clear) clear.addEventListener('click', () => {
    Object.keys(F).forEach((k) => (F[k] = ''));
    applyFilter();
  });
  const savedRun = dockBody.querySelector('[data-run-select]');
  if (savedRun) savedRun.addEventListener('change', () => selectRun(savedRun.value));
  dockBody.querySelectorAll('[data-suite-scope]').forEach((el) =>
    el.addEventListener('click', () => { RN.mapScope = el.dataset.suiteScope; render(); }));
  const suiteQ = dockBody.querySelector('[data-suite-q]');
  if (suiteQ) suiteQ.addEventListener('input', () => {
    RN.q = suiteQ.value; render();
    const again = dockBody.querySelector('[data-suite-q]');
    if (again) { again.focus(); again.setSelectionRange(9999, 9999); }
  });
  dockBody.querySelectorAll('[data-chain-add]').forEach((el) =>
    el.addEventListener('click', () => {
      const key = el.dataset.chainAdd;
      if (!RN.queue.includes(key)) RN.queue.push(key);
      render();
    }));
  dockBody.querySelectorAll('[data-chain-remove]').forEach((el) =>
    el.addEventListener('click', () => { RN.queue.splice(Number(el.dataset.chainRemove), 1); render(); }));
  dockBody.querySelectorAll('[data-chain-up]').forEach((el) =>
    el.addEventListener('click', () => {
      const index = Number(el.dataset.chainUp);
      if (index > 0) [RN.queue[index - 1], RN.queue[index]] = [RN.queue[index], RN.queue[index - 1]];
      render();
    }));
  dockBody.querySelectorAll('[data-chain-down]').forEach((el) =>
    el.addEventListener('click', () => {
      const index = Number(el.dataset.chainDown);
      if (index < RN.queue.length - 1) {
        [RN.queue[index + 1], RN.queue[index]] = [RN.queue[index], RN.queue[index + 1]];
      }
      render();
    }));
  const chainClear = dockBody.querySelector('[data-chain-clear]');
  if (chainClear) chainClear.addEventListener('click', () => { RN.queue = []; render(); });
  const chainStart = dockBody.querySelector('[data-chain-start]');
  if (chainStart) chainStart.addEventListener('click', startChain);
  const chainStop = dockBody.querySelector('[data-chain-stop]');
  if (chainStop) chainStop.addEventListener('click', async () => {
    await fetch('/api/runner/chain/stop', { method: 'POST' });
    loadRunner();
  });
  dockBody.querySelectorAll('[data-suite-toggle]').forEach((el) =>
    el.addEventListener('click', () => {
      const key = el.dataset.suiteToggle;
      if (RN.expanded.has(key)) RN.expanded.delete(key); else RN.expanded.add(key);
      render();
    }));
  dockBody.querySelectorAll('[data-suite-group]').forEach((el) =>
    el.addEventListener('click', (event) => {
      if (!event.target.closest('summary')) return;
      const key = el.dataset.suiteGroup;
      if (RN.groupOpen.has(key)) RN.groupOpen.delete(key); else RN.groupOpen.add(key);
    }));
  dockBody.querySelectorAll('[data-run]').forEach((el) =>
    el.addEventListener('click', () => startRun(el.dataset.run)));
  const rs = dockBody.querySelector('[data-run-stop]');
  if (rs) rs.addEventListener('click', async () => {
    await fetch('/api/runner/stop', { method: 'POST' });
    loadRunner();
  });
  const rr = dockBody.querySelector('[data-run-reload]');
  if (rr) rr.addEventListener('click', () => { RN.loaded = false; render(); });
  const rc = dockBody.querySelector('[data-run-clean]');
  if (rc) rc.addEventListener('click', async () => {
    const r = await fetch('/api/runner/clean', { method: 'POST' });
    const d = await r.json();
    RN.note = r.ok ? `удалено файлов: ${d.removed}` : (d.detail || 'не вышло');
    render();
  });
  dockBody.querySelectorAll('[data-failnode]').forEach((el) =>
    el.addEventListener('click', () => {
      go('run'); RS.mode = 'tests'; RS.q = el.dataset.failnode.split('::').pop();
      RS.loaded = false; render();
    }));
  dockBody.querySelectorAll('[data-clog]').forEach((el) =>
    el.addEventListener('click', () => loadContainerLog(el.dataset.clog)));
  dockBody.querySelectorAll('[data-mrrun]').forEach((el) =>
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      LV.runFor = el.dataset.mrrun;
      render();
    }));
  dockBody.querySelectorAll('[data-mrsuite]').forEach((el) =>
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const iid = LV.runFor;
      LV.runFor = '';
      await startRun(el.dataset.mrsuite, iid);
      go('runner');
      render();
    }));
  const mrc = dockBody.querySelector('[data-mrcancel]');
  if (mrc) mrc.addEventListener('click', () => { LV.runFor = ''; render(); });
  dockBody.querySelectorAll('[data-mrset]').forEach((el) =>
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      setMr(el.dataset.iid, el.dataset.mrset);
    }));
  const lrl = dockBody.querySelector('[data-live-reload]');
  if (lrl) lrl.addEventListener('click', loadLive);
  const lau = dockBody.querySelector('[data-live-auto]');
  if (lau) lau.addEventListener('change', () => { LV.auto = lau.checked; scheduleLive(); });
  dockBody.querySelectorAll('[data-case-status]').forEach((el) =>
    el.addEventListener('click', () => {
      CS.status = el.dataset.caseStatus; CS.offset = 0; CS.loaded = false; loadTestCases();
    }));
  const caseSuite = dockBody.querySelector('[data-case-suite]');
  if (caseSuite) caseSuite.addEventListener('change', () => {
    CS.suite = caseSuite.value; CS.offset = 0; CS.loaded = false; loadTestCases();
  });
  const caseQuery = dockBody.querySelector('[data-case-q]');
  if (caseQuery) caseQuery.addEventListener('input', () => {
    CS.q = caseQuery.value; CS.offset = 0;
    clearTimeout(caseSearchTimer);
    caseSearchTimer = setTimeout(() => { CS.loaded = false; loadTestCases(); }, 250);
  });
  dockBody.querySelectorAll('[data-case-page]').forEach((el) =>
    el.addEventListener('click', () => {
      CS.offset = Math.max(0, CS.offset + Number(el.dataset.casePage) * CS.limit);
      CS.loaded = false; loadTestCases();
    }));
  dockBody.querySelectorAll('[data-case-open]').forEach((el) => {
    el.addEventListener('click', () => openCase(el.dataset.caseOpen, el.dataset.caseRun));
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault(); openCase(el.dataset.caseOpen, el.dataset.caseRun);
      }
    });
  });
  dockBody.querySelectorAll('[data-test]').forEach((el) => {
    el.addEventListener('click', () => openTest(el.dataset.test));
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault(); openTest(el.dataset.test);
      }
    });
  });
  dockBody.querySelectorAll('[data-export-test]').forEach((el) =>
    el.addEventListener('click', () => {
      const state = tab === 'cases' ? CS : RS;
      if (state.detail) downloadJson(`veha-test-${(state.open || 'case').replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`,
        'test-case', state.detail);
    }));
  dockBody.querySelectorAll('[data-att]').forEach((el) =>
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (tab === 'cases') openCaseAttachment(el.dataset.att, el.dataset.attn);
      else openAttachment(el.dataset.att, el.dataset.attn);
    }));
  dockBody.querySelectorAll('[data-rst]').forEach((el) => el.addEventListener('click', () => {
    RS.status = el.dataset.rst; RS.loaded = false; render();
  }));
  dockBody.querySelectorAll('[data-rgb]').forEach((el) => el.addEventListener('click', () => {
    RS.groupBy = el.dataset.rgb; render();
  }));
  dockBody.querySelectorAll('[data-rgroup]').forEach((el) => el.addEventListener('click', () => {
    const key = el.dataset.rgroup;
    const groups = RS.expanded || RS.collapsed;
    if (groups.has(key)) groups.delete(key); else groups.add(key);
    render();
  }));
  const slow = dockBody.querySelector('[data-slowms]');
  if (slow) slow.addEventListener('change', () => { RS.slowMs = Number(slow.value) || 0; render(); });
  const attachments = dockBody.querySelector('[data-attachments]');
  if (attachments) attachments.addEventListener('change', () => {
    RS.hasAttachments = attachments.checked; render();
  });
  const sort = dockBody.querySelector('[data-rsort]');
  if (sort) sort.addEventListener('change', () => { RS.sort = sort.value; render(); });
  const rq = dockBody.querySelector('[data-rq]');
  if (rq) rq.addEventListener('input', () => {
    RS.q = rq.value; RS.loaded = false; render();
    const again = dockBody.querySelector('[data-rq]');
    if (again) { again.focus(); again.setSelectionRange(9999, 9999); }
  });
  dockBody.querySelectorAll('[data-log]').forEach((el) => el.addEventListener('click', () => {
    logState = { ...logState, name: el.dataset.log, lines: [], fetched: false,
                 start: 0, end: 0, total: 0, hasMore: false };
    loadLog(el.dataset.log);
  }));
  const lq = dockBody.querySelector('[data-logq]');
  if (lq) lq.addEventListener('input', () => {
    logState.filter = lq.value; render();
    const again = dockBody.querySelector('[data-logq]');
    if (again) { again.focus(); again.setSelectionRange(9999, 9999); }
  });
  const lr = dockBody.querySelector('[data-log-reload]');
  if (lr) lr.addEventListener('click', () => loadLog(logState.name));
  const lm = dockBody.querySelector('[data-log-more]');
  if (lm) lm.addEventListener('click', loadMoreLog);
  dockBody.querySelectorAll('[data-grpby]').forEach((el) => el.addEventListener('click', () => {
    groupBy = el.dataset.grpby; collapsed.clear(); render();
  }));
  dockBody.querySelectorAll('[data-grp]').forEach((el) => el.addEventListener('click', () => {
    const k = el.dataset.grp;
    if (collapsed.has(k)) collapsed.delete(k); else collapsed.add(k);
    render();
  }));
  dockBody.querySelectorAll('[data-sort]').forEach((el) => el.addEventListener('click', () => {
    if (sortKey === el.dataset.sort) sortDir = -sortDir;
    else { sortKey = el.dataset.sort; sortDir = 1; }
    render();
  }));
  dockBody.querySelectorAll('[data-tbl]').forEach((el) => el.addEventListener('click', () => {
    schemaTable = el.dataset.tbl; render();
  }));
  dockBody.querySelectorAll('[data-lk]').forEach((el) => el.addEventListener('click', () => {
    linkKind = el.dataset.lk; render();
  }));
  dockBody.querySelectorAll('[data-feat]').forEach((el) => el.addEventListener('click', () => {
    runFeature = el.dataset.feat; render();
  }));
  dockBody.querySelectorAll('[data-goto-feature]').forEach((el) =>
    el.addEventListener('click', () => {
      runFeature = el.dataset.gotoFeature; go('run'); render();
    }));
  dockBody.querySelectorAll('[data-trace]').forEach((el) => el.addEventListener('click', () => {
    const pre = [...dockBody.querySelectorAll('[data-trace-for]')]
      .find((x) => x.dataset.traceFor === el.dataset.trace);
    if (pre) pre.classList.toggle('hidden');
  }));
  dockBody.querySelectorAll('[data-rerun]').forEach((el) =>
    el.addEventListener('click', () => rerunFromDock(el, el.dataset.rerun)));
}

/* «Перегнать кейс» — процесс на машине сервера; в снимке кнопка выключена. */
function rerunButton(nodeid) {
  return window.vehaApi.isStatic ? window.vehaApi.offline('Перегнать кейс')
    : `<button class="act sm" data-rerun="${esc(nodeid)}">Перегнать кейс</button>`;
}

async function rerunFromDock(btn, nodeid) {
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Гоняю…';
  const box = document.createElement('pre');
  box.className = 'out';
  box.textContent = 'pytest ' + nodeid;
  btn.parentElement.after(box);
  try {
    const r = await fetch('/api/rerun', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodeid }) });
    const d = await r.json();
    if (r.ok) {
      // Не перерисовываем экран: вывод pytest должен остаться виден. Реестр подтянет
      // новый raw при следующем показе, а не заменит результат запуска пустой загрузкой.
      CS.loaded = false; RS.loaded = false;
    }
    box.textContent = r.ok ? (d.passed ? '✓ прошёл\n\n' : '✕ упал\n\n') + d.output
                           : 'Ошибка: ' + (d.detail || r.status);
    box.style.borderColor = r.ok && d.passed ? 'var(--ok)' : 'var(--bad)';
  } catch (e) { box.textContent = 'Сервис недоступен: ' + e; }
  finally { btn.disabled = false; btn.textContent = label; }
}

/* --------------------------------------------------------------- каркас UI */
/* Переключение разделов: карта или страница. Карта при возвращении
 * перерисовывается — пока страница была открыта, могли смениться размеры. */
function showSection(next, updateUrl = true, preserveTab = false) {
  const previousSection = section, previousTab = tab;
  section = next === 'map' ? 'map' : (SECTIONS.some(([k]) => k === next) ? next : 'home');
  if (!preserveTab) tab = section === 'map' ? 'map' : lastTab[section];
  if (updateUrl && !preserveTab && previousSection !== section && previousTab) {
    trail.push(previousTab);
    if (trail.length > 20) trail.shift();
  }
  lastTab[section] = tab;
  const scene = section === 'map' && tab === 'map';
  document.getElementById('view-map').hidden = !scene;
  document.getElementById('view-page').hidden = scene;
  document.getElementById('view-page').dataset.section = section;
  document.querySelectorAll('#sections [data-section]').forEach((b) => {
    if (b.dataset.section === section) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  if (updateUrl) writeHash(tab);
  if (scene) {
    if (g) render();
    if (AT()) AT().shown();
    return;
  }
  if (g) render();
  const page = document.getElementById('view-page');
  if (page) page.scrollTop = 0;
}

/* Переход на подраздел (или на карту) — из карточки, сводки, палитры. */
function openTab(t) {
  if (!t || t === 'map') { showSection('map'); return; }
  if (!TABS.some(([k]) => k === t)) return;
  go(t);
  showSection(section, true, true);
}

document.querySelectorAll('[data-section]').forEach((b) => b.addEventListener('click', (e) => {
  e.preventDefault();
  showSection(b.dataset.section);
}));

document.getElementById('dock-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  go(b.dataset.tab);
  showSection(section, true, true);
});

document.getElementById('dock-back').addEventListener('click', () => {
  if (trail.length) history.back();
});

document.addEventListener('atlas:selection', (e) => {
  selNode = e.detail || '';
  if (g && section !== 'map') render();
});

document.addEventListener('atlas:ready', (e) => {
  g = e.detail;
  // Refresh мог сменить default run. Старый список и карточка не должны остаться
  // рядом с новой шапкой даже на время следующего запроса.
  RS.loaded = false; RS.tests = []; RS.total = 0;
  RS.open = null; RS.detail = null; RS.att = null; RS.attName = '';
  RS.expanded.clear();
  RS.testsRequest += 1; RS.detailRequest += 1; RS.attachmentRequest += 1;
  applyFilter();
});

// из карточки или сводки: подраздел, при необходимости — с фильтром таблицы
document.addEventListener('atlas:goto', (e) => {
  const d = e.detail || {};
  if (d.set === 'lq') { linkQ = d.val || ''; linkKind = ''; }
  else if (d.set && Object.prototype.hasOwnProperty.call(F, d.set)) {
    F[d.set] = d.val || '';
    applyFilter();
  }
  if (d.feature) runFeature = d.feature;
  openTab(d.tab);
});

// «снять» у подсветки на карте снимает фильтр таблицы
document.addEventListener('atlas:clearfilter', () => {
  Object.keys(F).forEach((k) => (F[k] = ''));
  applyFilter();
});

// требование из карточки узла: раскрыть его в разделе «Требования»
document.addEventListener('atlas:openreq', (e) => {
  if (!g) return;
  SP.how = ''; SP.src = ''; SP.q = ''; SP.open = e.detail;
  openTab('specs');
  // без CSS.escape: в этом файле глобальный `CSS` — палитра из atlas.js
  const card = [...dockBody.querySelectorAll('[data-sp-open]')]
    .find((el) => el.dataset.spOpen === e.detail);
  if (card) card.closest('section').scrollIntoView({ block: 'center' });
});

// Deep link применяется до загрузки графа; без него открывается самостоятельный обзор.
if (!applyHash()) showSection('home', false);
}());
