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

  function selectedSavedRun(graph) {
    const run = graph.run || {};
    const key = run.runKey || run.key || '';
    return (graph.savedRuns || []).find((item) => item.key === key) || null;
  }

  function sources(graph) {
    return ((graph.artifacts || {}).artifacts || []).map((item) => ({
      kind: item.kind,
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
      'load.profile': 'sources',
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
      return { service, count: nodes.length,
        value: averaged.value == null ? fallback : averaged.value };
    }).sort((a, b) => (a.value == null ? 101 : a.value) - (b.value == null ? 101 : b.value)
      || b.count - a.count || a.service.localeCompare(b.service));
  }

  function attention(graph) {
    const missing = ((graph.coverage || {}).missingTop || [])[0];
    const requirements = (graph.specs || {}).requirements || [];
    const unchecked = requirements.filter((r) => !num(r.testCount)).length;
    const sourceIssues = sources(graph).filter((s) => !s.optional && s.state !== 'ok');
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
    const rows = (graph.savedRuns || []).slice(-6);
    if (!rows.length) return '<div id="home-trend-data" class="home-empty">читаю историю прогонов…</div>';
    return `<div class="home-trend" aria-label="Исходы последних прогонов">${rows.map((item) => {
      const total = num(item.total);
      const rate = total ? Math.max(2, Math.round(num(item.passed) / total * 100)) : 2;
      const bad = num(item.failed) + num(item.broken) > 0;
      const label = `${item.suiteLabel || item.label || item.suite || item.key}: ${num(item.passed)}/${total || '—'}, ${dateText(item.startedAt)}`;
      const body = `<span class="home-trend-track"><i class="${bad ? 'bad' : ''}" data-css="height:${rate}%"></i></span>
        <small>${esc(shortDate(item.startedAt))}</small>`;
      return isStatic
        ? `<div class="home-trend-item disabled" title="${esc(label)}">${body}</div>`
        : `<button class="home-trend-item" data-dashboard-run="${esc(item.key)}" title="${esc(label)}">${body}</button>`;
    }).join('')}</div>`;
  }

  function render(graph, options) {
    const opts = options || {};
    const meta = graph.meta || {};
    const run = graph.run || {};
    const saved = selectedSavedRun(graph);
    const suite = saved && (saved.suiteLabel || saved.label || saved.suite)
      || run.suiteLabel || run.suite || 'текущий прогон';
    const partial = meta.partialRun === true;
    const summary = (graph.coverage || {}).summary || {};
    const runTotal = num(run.total);
    const failed = num(run.failed) + num(run.broken);
    const nodes = num(meta.nodes) || (graph.nodes || []).length;
    const edges = num(meta.edges) || ((graph.edgeSets || {}).structure || graph.edges || []).length;
    const src = sources(graph);
    const sourceOk = src.filter((item) => item.state === 'ok').length;
    const sourceMissing = src.filter((item) => item.state === 'missing' && !item.optional).length;
    const sourceBad = src.filter((item) => !['ok', 'missing'].includes(item.state)).length;
    const optionalMissing = src.filter((item) => item.state === 'missing' && item.optional);
    const requirements = (graph.specs || {}).requirements || [];
    const reqLinked = requirements.filter((r) => num(r.testCount) > 0).length;
    const scope = ((graph.artifacts || {}).scope) || {};
    const scopeText = scope.system && scope.env ? `${scope.system}/${scope.env}` : '';
    const coverageMeta = (graph.coverage || {}).meta || {};
    const generated = coverageMeta.cumulative ? coverageMeta.updatedAt : coverageMeta.generated || '';

    const contextStatus = runTotal
      ? `<span class="ov-state ${partial ? 'part' : (failed ? 'bad' : 'ok')}">${
        partial ? 'Частичный прогон' : (failed ? 'Есть падения' : 'Прогон зелёный')}</span>`
      : '<span class="ov-state unknown">Прогон не выбран</span>';
    const context = `<div class="ov-context">
      <div class="home-title"><h1>Состояние качества</h1>
        <p>${esc(suite)}${scopeText ? ` · ${esc(scopeText)}` : ''} · начало ${esc(dateText(run.startedAt))}</p></div>
      ${contextStatus}
      <span class="spacer"></span>
      <button class="btn sm" data-dashboard-all>История прогонов</button>
      <button class="act primary sm" data-dashboard-section="runner">Запустить прогон</button>
    </div>
    ${generated ? `<div class="home-context-note">${coverageMeta.cumulative ? 'Покрытие накоплено' : 'Срез покрытия'}:
      ${esc(dateText(generated))}. Выбранный прогон — отдельный срез результатов.</div>` : ''}`;

    const cards = `<div class="ov-kpis">
      ${kpi('Выбранный прогон', `${num(run.passed)} / ${runTotal || '—'}`,
        `failed ${num(run.failed)} · broken ${num(run.broken)} · skipped ${num(run.skipped)}`,
        failed ? 'bad' : '', 'run')}
      ${kpi('Актуальное покрытие', esc(pct(summary.avg)),
        `${num(summary.endpoints)} эндпоинтов · ${num(summary.runCount)} прогонов${
          summary.fullBaseline ? ' · полный API-baseline' : ' · накопленные наблюдения'}`,
        '', 'overview')}
      ${kpi(partial ? 'Требования · этот прогон' : 'Требования',
        requirements.length ? `${reqLinked} / ${requirements.length}` : '—',
        requirements.length ? (partial ? 'связи в этом прогоне · не оценка всей базы'
          : 'связаны с тестами · остальные требуют разбора') : 'источник не подключён',
        requirements.length && reqLinked < requirements.length ? 'part' : '', 'specs')}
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
    if (trend) trend.outerHTML = runTrend({ savedRuns: items }, true);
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
    historyItems, fillHistory, dateText };
}());
