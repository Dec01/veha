/* Обзор Вехи: менеджерская сводка качества и рабочая очередь переходов.
 *
 * Данные — уже загруженный /api/graph. Повторного тяжёлого запроса нет. Частичный
 * прогон не выдаётся за общий KPI системы; разные suite/scope не усредняются в
 * тренд. Ссылки ведут в рабочие разделы, а не в декоративные панели.
 */
'use strict';

window.vehaDashboard = (function () {
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };
  const plural = (value, forms) => {
    const n = Math.abs(num(value)) % 100;
    const d = n % 10;
    const index = d === 1 && n !== 11 ? 0 : (d >= 2 && d <= 4 && (n < 12 || n > 14) ? 1 : 2);
    return `${num(value)} ${forms[index]}`;
  };
  const pct = (value) => value == null || !Number.isFinite(Number(value))
    ? '—' : `${Number(value).toFixed(2).replace(/\.00$/, '')} %`;
  const timeMs = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n >= 1e12 ? n : n * 1000;
  };
  const dateText = (value) => {
    const ms = timeMs(value);
    return ms ? new Date(ms).toLocaleString('ru-RU') : 'время не записано';
  };
  const shortDate = (value) => {
    const ms = timeMs(value);
    return ms ? new Date(ms).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) : '—';
  };

  const SOURCE_LABELS = {
    'contract.openapi': 'OpenAPI', 'db.schema': 'Схема БД',
    'db.effects': 'Эффекты БД', 'bus.flow': 'Шина',
    'containers.logs': 'Логи контейнеров', 'specs.requirements': 'Требования',
    'ui.flow': 'UI-связи', 'load.profile': 'Нагрузка',
    'runner.history': 'История прогонов',
  };
  const STATE_LABELS = {
    ok: 'готово', missing: 'нет данных', broken: 'ошибка', newer: 'новая схема',
    invalid: 'неверные данные',
  };
  const OPTIONAL_SOURCES = new Set(['load.profile']);
  let trendDays = 7;
  let trendGraph = null;
  let trendStatic = false;

  function sources(graph) {
    return ((graph.artifacts || {}).artifacts || []).map((item) => ({
      kind: item.kind,
      file: item.file || '',
      label: SOURCE_LABELS[item.kind] || item.kind || 'Источник',
      state: item.state || 'invalid',
      stateLabel: STATE_LABELS[item.state] || item.state || 'неизвестно',
      collectedAt: item.collectedAt || '',
      problems: item.problems || [],
      optional: OPTIONAL_SOURCES.has(item.kind),
    }));
  }

  function sourceTarget(kind) {
    return {
      'specs.requirements': 'specs', 'runner.history': 'runner',
      'contract.openapi': 'contract', 'db.schema': 'schema', 'db.effects': 'schema',
      'bus.flow': 'map', 'containers.logs': 'live', 'ui.flow': 'map',
      'load.profile': 'loadCoverage',
    }[kind] || 'sources';
  }

  function kpi(label, value, note, cls, target, valueId) {
    return `<button class="ov-kpi ${cls || ''}" data-dashboard-section="${esc(target)}">
      <span class="ov-label">${esc(label)}</span>
      <span class="ov-value" ${valueId ? `id="${esc(valueId)}"` : ''}>${value}</span>
      <span class="ov-note">${note}</span>
    </button>`;
  }

  function serviceCoverage(graph) {
    const groups = {};
    (graph.nodes || []).filter((n) => n.layer === 'api').forEach((node) => {
      const service = node.meta.service || 'Без сервиса';
      (groups[service] ||= []).push(node);
    });
    return Object.entries(groups).map(([service, nodes]) => {
      const averaged = window.vehaApi && window.vehaApi.coverageAverage
        ? window.vehaApi.coverageAverage(graph, nodes)
        : { value: null };
      const values = nodes.map((n) => Number(n.meta.coverage))
        .filter((v) => Number.isFinite(v));
      const fallback = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
      const value = averaged.value == null ? fallback : averaged.value;
      return { service, count: nodes.length, value,
        totalEndpoints: nodes.length, avgCoverage: value,
        full: nodes.filter((n) => n.meta.status === 'full').length,
        partial: nodes.filter((n) => n.meta.status === 'partial').length,
        empty: nodes.filter((n) => n.meta.status === 'empty').length,
        calls: nodes.reduce((sum, n) => sum + (Number(n.meta.calls) || 0), 0) };
    }).sort((a, b) => (a.value == null ? 101 : a.value) - (b.value == null ? 101 : b.value)
      || b.count - a.count || a.service.localeCompare(b.service));
  }

  function attention(graph) {
    const missing = ((graph.coverage || {}).missingTop || [])[0];
    const requirements = (graph.specs || {}).requirements || [];
    const unchecked = requirements.filter((r) => !num(r.testCount)).length;
    const sourceIssues = sources(graph).filter((s) => !s.optional
      && (s.state !== 'ok' || s.problems.length));
    const items = [];
    if (missing) items.push({ cls: 'part', title: `Пробелы покрытия: ${missing.tc}`,
      note: `${plural(missing.count, ['эндпоинт', 'эндпоинта', 'эндпоинтов'])} требуют этой проверки`,
      target: 'matrix' });
    if (unchecked) items.push({ cls: 'part',
      title: (graph.meta || {}).partialRun
        ? `${plural(unchecked, ['требование', 'требования', 'требований'])} вне выбранного прогона`
        : `${plural(unchecked, ['требование', 'требования', 'требований'])} без связанных тестов`,
      note: (graph.meta || {}).partialRun
        ? `${plural(requirements.length, ['требование', 'требования', 'требований'])} · это не оценка всей базы`
        : plural(requirements.length, ['требование', 'требования', 'требований']),
      target: 'specs' });
    sourceIssues.slice(0, 2).forEach((source) => items.push({
      cls: source.state === 'missing' ? 'part' : 'bad',
      title: `${source.label}: ${source.stateLabel}`,
      note: source.problems[0] || 'Открыть диагностику источника', target: 'sources',
    }));
    if (!items.length) return [{ cls: 'ok', title: 'Критических проблем не обнаружено',
      note: 'Проверьте динамику и пробелы покрытия перед следующим прогоном', target: 'overview' }];
    return items.slice(0, 4);
  }

  function latestBugs(payload, isStatic) {
    const items = (payload || {}).items || [];
    if (!items.length) return `<div class="home-issue ok"><span><strong>Актуальных багов нет</strong>
      <small>По последним наблюдениям все известные кейсы зелёные или пропущены</small></span></div>`;
    return items.map((item) => `<div class="home-issue bad">
      <button class="home-case-open" data-dashboard-case="${esc(item.file)}" data-case-run="${esc(item.runKey)}">
        <span><strong>${esc(item.name)}</strong>
        <small>${esc(item.status)} · ${esc(item.suiteLabel || item.suite)} · ${esc(dateText(item.observedAt))}</small>
        <small>${esc(item.feature || item.nodeid)}</small></span><span aria-hidden="true">→</span></button>
      <button class="act sm home-case-rerun" data-dashboard-rerun="${esc(item.nodeid)}" ${isStatic ? 'disabled' : ''}>
        Перегнать кейс</button>
    </div>`).join('');
  }

  function recentRuns(graph, isStatic) {
    const run = graph.run || {};
    const selected = run.runKey || run.key || '';
    return (graph.savedRuns || []).slice().reverse().slice(0, 4).map((item) => {
      const key = item.key || '';
      const total = num(item.total);
      const content = `<strong>${esc(item.suiteLabel || item.label || item.suite || key)}</strong>
        <span>${esc(dateText(item.startedAt))}</span>
        <small>${num(item.passed)}/${total || '—'} · failed ${num(item.failed)} · broken ${num(item.broken)} · skipped ${num(item.skipped)}</small>`;
      const active = key && key === selected;
      if (isStatic) return `<div class="ov-run ${active ? 'active' : ''} disabled">${content}</div>`;
      return `<button class="ov-run ${active ? 'active' : ''}" data-dashboard-run="${esc(key)}"
        ${active ? 'aria-current="true"' : ''}>${content}</button>`;
    }).join('');
  }

  function runTrend(graph, isStatic) {
    trendGraph = graph;
    trendStatic = isStatic;
    const all = (graph.savedRuns || []).slice().sort((a, b) =>
      (timeMs(a.startedAt) || 0) - (timeMs(b.startedAt) || 0));
    if (!all.length) return '<div id="home-trend-data" class="home-empty">читаю историю прогонов…</div>';
    const cutoff = trendDays === 'all' ? 0 : Date.now() - Number(trendDays) * 86400000;
    const rows = all.filter((item) => !cutoff || (timeMs(item.startedAt) || 0) >= cutoff);
    const ranges = [[7, '7 дней'], [30, '30 дней'], ['all', 'Всё']].map(([value, label]) =>
      `<button data-trend-days="${value}" aria-pressed="${trendDays === value}">${label}</button>`).join('');
    const controls = `<div class="home-trend-toolbar"><span class="seg">${ranges}</span>
      <span class="home-trend-legend"><i class="st-passed"></i>passed <i class="st-failed"></i>failed
      <i class="st-broken"></i>broken <i class="st-skipped"></i>skipped</span></div>`;
    if (!rows.length) return `<div class="home-trend-wrap">${controls}
      <div class="home-empty">За выбранный период прогонов нет</div></div>`;
    const bars = rows.map((item) => {
      const statuses = [
        ['passed', num(item.passed)], ['failed', num(item.failed)],
        ['broken', num(item.broken)], ['skipped', num(item.skipped)],
      ];
      const known = statuses.reduce((sum, [, count]) => sum + count, 0);
      const total = Math.max(num(item.total), known);
      const unknown = Math.max(0, total - known);
      const parts = [...statuses, ['unknown', unknown]].filter(([, count]) => count > 0);
      const tracks = parts.map(([status, count]) => {
        const height = total ? Math.max(0.35, count / total * 100) : 0;
        return `<i class="st-${status}" data-css="height:${height}%" title="${status}: ${count}"></i>`;
      }).join('');
      const label = `${item.suiteLabel || item.label || item.suite || item.key}: ${dateText(item.startedAt)}; `
        + parts.map(([status, count]) => `${status} ${count}`).join(', ');
      const body = `<span class="home-trend-track">${tracks}</span><small>${esc(shortDate(item.startedAt))}</small>`;
      return isStatic
        ? `<div class="home-trend-item disabled" title="${esc(label)}">${body}</div>`
        : `<button class="home-trend-item" data-dashboard-run="${esc(item.key)}" title="${esc(label)}">${body}</button>`;
    }).join('');
    return `<div class="home-trend-wrap">${controls}<div class="home-trend-scroll">
      <div class="home-trend" aria-label="Статусы кейсов по прогонам">${bars}</div></div></div>`;
  }

  function setTrendDays(value) {
    trendDays = value === 'all' ? 'all' : Number(value) === 30 ? 30 : 7;
    const current = document.querySelector('.home-trend-wrap');
    if (current && trendGraph) current.outerHTML = runTrend(trendGraph, trendStatic);
    bindTrendDays(document);
  }

  function bindTrendDays(root) {
    root.querySelectorAll('[data-trend-days]').forEach((el) => {
      if (el.dataset.trendBound) return;
      el.dataset.trendBound = '1';
      el.addEventListener('click', () => setTrendDays(el.dataset.trendDays));
    });
  }

  function render(graph, options) {
    const opts = options || {};
    const meta = graph.meta || {};
    const partial = meta.partialRun === true;
    const summary = (graph.coverage || {}).summary || {};
    const dimensions = graph.dimensions || {};
    const functional = dimensions.functional || {};
    const requirementDimension = dimensions.requirements || {};
    const loadDimension = dimensions.load || {};
    const nodes = num(meta.nodes) || (graph.nodes || []).length;
    const edges = num(meta.edges) || ((graph.edgeSets || {}).structure || graph.edges || []).length;
    const src = sources(graph);
    const sourceOk = src.filter((item) => item.state === 'ok').length;
    const sourceMissing = src.filter((item) => item.state === 'missing' && !item.optional).length;
    const sourceBad = src.filter((item) => !['ok', 'missing'].includes(item.state)
      || item.problems.length).length;
    const optionalMissing = src.filter((item) => item.state === 'missing' && item.optional);
    const requirements = (graph.specs || {}).requirements || [];
    const reqLinked = requirements.filter((r) => num(r.testCount) > 0).length;
    const scope = ((graph.artifacts || {}).scope) || {};
    const scopeText = scope.system && scope.env ? `${scope.system}/${scope.env}` : '';
    const coverageMeta = (graph.coverage || {}).meta || {};
    const generated = coverageMeta.cumulative ? coverageMeta.updatedAt : coverageMeta.generated || '';
    const context = `<div class="ov-context">
      <div class="home-title"><h1>Общее состояние качества</h1>
        <p>Последнее состояние каждого кейса${scopeText ? ` · ${esc(scopeText)}` : ''} · выбранный прогон — отдельный срез</p></div>
      <span id="home-overall-state" class="ov-state unknown">Считаю наблюдения…</span>
      <span class="spacer"></span>
      <button class="btn sm" data-dashboard-all>История прогонов</button>
      <button class="act primary sm" data-dashboard-section="runner">Запустить прогон</button>
    </div>
    ${generated ? `<div class="home-context-note">${coverageMeta.cumulative ? 'Покрытие накоплено' : 'Срез покрытия'}:
      ${esc(dateText(generated))}. Выбранный прогон — отдельный срез результатов.</div>` : ''}`;

    const functionalValue = functional.score == null ? summary.avg : functional.score;
    const functionalLabel = functional.measured ? 'Функциональное' : 'Актуальное покрытие';
    const functionalNote = functional.measured
      ? `наблюдено ${esc(pct(functional.observedRatio))} · unknown ${num(summary.unknownOperations)}`
      : `${num(summary.endpoints)} эндпоинтов · ${summary.runCount == null
        ? 'история не размечена' : `${num(summary.runCount)} прогонов`} · накопленные наблюдения`;
    const requirementLabel = !requirementDimension.measured && partial
      ? 'Требования · этот прогон' : 'Требования';
    const requirementValue = requirementDimension.measured ? pct(requirementDimension.score)
      : requirements.length ? `${reqLinked} / ${requirements.length}` : '—';
    const requirementNote = requirementDimension.measured
      ? `direct + anchor ${num(requirementDimension.covered)}/${num(requirementDimension.total)} · любая связь ${reqLinked}`
      : requirements.length ? (partial ? 'связи в этом прогоне · не оценка всей базы'
        : 'связаны с тестами · остальные требуют разбора') : 'источник не подключён';

    const cards = `<div class="ov-kpis">
      ${kpi('Все кейсы', 'читаю…',
        '<span id="home-cases-note">последнее состояние каждого variant</span>',
        '', 'cases', 'home-cases-total')}
      ${kpi(functionalLabel, esc(pct(functionalValue)), functionalNote,
        functional.measured ? '' : 'part', 'overview')}
      ${kpi(requirementLabel, esc(requirementValue), requirementNote,
        requirementDimension.measured && requirementDimension.covered < requirementDimension.total ? 'part' : '',
        'requirementsCoverage')}
      ${kpi('Нагрузка', esc(pct(loadDimension.score)),
        loadDimension.measured
          ? `${num(loadDimension.coveredOperations)}/${num(loadDimension.totalOperations)} операций · ${plural(loadDimension.profiles, ['профиль', 'профиля', 'профилей'])}`
          : 'нет нагрузочных замеров', loadDimension.measured ? '' : 'part', 'loadCoverage')}
      ${kpi('Стенд и MR', '<span class="muted">читаю…</span>',
        'контейнеры и очередь проверки', '', 'live', 'overview-live')}
      ${kpi('Источники', src.length ? `${sourceOk} / ${src.length}` : '—',
        `нет данных ${sourceMissing} · ошибки ${sourceBad}${optionalMissing.length
          ? ` · не подключено: ${optionalMissing.map((s) => s.label).join(', ')}` : ''}`,
        sourceBad ? 'bad' : sourceMissing ? 'part' : '', 'sources')}
      ${kpi('Атлас', `${nodes} / ${edges}`,
        'узлов / структурных связей · накопленная модель', '', 'map')}
    </div>`;

    const issues = attention(graph).map((item) => `<button class="home-issue ${item.cls}"
      data-dashboard-section="${esc(item.target)}"><span><strong>${esc(item.title)}</strong>
      <small>${esc(item.note)}</small></span><span aria-hidden="true">→</span></button>`).join('');

    const allServices = serviceCoverage(graph);
    const significant = allServices.filter((item) => item.count >= 3);
    const weak = (significant.length ? significant : allServices).slice(0, 5);
    const coverage = weak.length ? weak.map((item) => `<button class="home-service"
      data-dashboard-section="services"><span><strong>${esc(item.service)}</strong>
      <small>${plural(item.count, ['эндпоинт', 'эндпоинта', 'эндпоинтов'])}</small></span><b>${esc(pct(item.value))}</b>
      <span class="home-service-track"><i data-css="width:${Math.max(0, Math.min(100, num(item.value)))}%"></i></span>
      </button>`).join('') : '<div class="home-empty">Сервисы с измеренным покрытием не найдены</div>';

    return `<div class="home-shell">${context}${cards}
      <div class="home-grid">
        <section class="home-block home-attention"><div class="home-block-head"><h2>Требует внимания</h2>
          <span>${attention(graph).length}</span></div><div class="home-issues">${issues}</div></section>
        <section class="home-block home-attention"><div class="home-block-head"><h2>Актуальные баги</h2>
          <button data-dashboard-section="cases"><span id="home-bugs-count">…</span> · все кейсы →</button></div>
          <p class="home-note">Последнее состояние каждого кейса, а не только выбранного прогона.</p>
          <div id="home-bugs" class="home-issues">читаю реестр тест-кейсов…</div></section>
        <section class="home-block"><div class="home-block-head"><h2>Динамика прогонов</h2>
          <button data-dashboard-section="runner">Все запуски →</button></div>
          ${runTrend(graph, opts.isStatic)}
          <p class="home-note">Каждый столбец — отдельный прогон; разные suite не усредняются.</p></section>
        <section class="home-block"><div class="home-block-head"><h2>Слабые места покрытия</h2>
          <button data-dashboard-section="services">Все сервисы →</button></div>
          <div class="home-services">${coverage}</div></section>
        <section class="home-block"><div class="home-block-head"><h2>Последние прогоны</h2>
          <span>${opts.isStatic ? 'Статический снимок содержит один прогон'
            : (graph.savedRuns || []).length ? 'выберите для разбора' : 'история runner'}</span></div>
          <div class="ov-run-list">${recentRuns(graph, opts.isStatic)
            || '<div id="home-runs-data" class="home-empty">читаю историю прогонов…</div>'}</div></section>
      </div>
    </div>`;
  }

  function historyItems(history) {
    return (history || []).map((item) => ({
      key: '', suite: item.suite, suiteLabel: item.label || item.suite,
      startedAt: item.startedAt, total: item.total, passed: item.passed,
      failed: item.failed, broken: item.broken, skipped: item.skipped, wallMs: item.wallMs,
    }));
  }

  function fillHistory(history) {
    const trend = document.getElementById('home-trend-data');
    const recent = document.getElementById('home-runs-data');
    if (!trend && !recent) return;
    const items = historyItems(history);
    if (trend) {
      trend.outerHTML = runTrend({ savedRuns: items }, true);
      bindTrendDays(document);
    }
    if (recent) recent.outerHTML = recentRuns({ savedRuns: items, run: {} }, true)
      || '<div class="home-empty">Сохранённых прогонов пока нет</div>';
  }

  function liveSummary(containers, mrs) {
    const c = containers || {};
    const m = mrs || {};
    const total = num(c.total) || (c.containers || []).length;
    const down = num(c.down);
    const restarting = num(c.restarting);
    const mrEnabled = m.enabled === true;
    const mrCount = Array.isArray(m.mrs) ? m.mrs.length : 0;
    return {
      text: total ? `${total - down} / ${total} доступны` : 'состояние неизвестно',
      note: `${down} down · ${restarting} restarting · MR: ${mrEnabled ? `${mrCount} в списке` : 'источник выключен'}${c.stale || m.stale ? ' · не Live' : ''}`,
      bad: down > 0,
      unknown: !total || c.error || m.error || c.stale || m.stale,
    };
  }

  return { render, liveSummary, sources, sourceTarget, serviceCoverage, attention, latestBugs,
    historyItems, fillHistory, dateText, runTrend, setTrendDays, bindTrendDays };
}());
