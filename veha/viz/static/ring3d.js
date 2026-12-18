/* Веха, «Кольцо» — объёмная радиальная сцена на общей 3D-камере атласа.
 * API лежит секторами на приподнятом внешнем кольце, шина и хранилища — на
 * внутреннем подиуме, экраны и контролы — по внешнему радиусу. Модуль отвечает
 * только за раскладку и подиумы; объекты, связи, picking и камера — общие с «Объёмом».
 */
'use strict';

window.Ring3D = (function () {
  const point = (r, a, y = 0) => ({ x: Math.cos(a) * r, y, z: Math.sin(a) * r });
  const groupOf = (n) => n.meta.service || n.meta.domain || '—';
  const short = (s, n) => String(s || '—').length > n
    ? String(s || '—').slice(0, n - 1) + '…' : String(s || '—');

  function layout(graph, shapeFor) {
    const api = (graph.nodes || []).filter((n) => n.layer === 'api');
    const groupsByKey = {};
    api.forEach((n) => (groupsByKey[groupOf(n)] ||= []).push(n));
    const groups = Object.entries(groupsByKey).map(([key, items]) => ({ key, items }));
    groups.sort((a, b) => b.items.length - a.items.length || a.key.localeCompare(b.key));

    const outer = Math.max(520, Math.min(980, api.length * 24 / (Math.PI * 2)));
    const inner = outer * 0.48;
    const gap = groups.length > 24 ? 0.012 : 0.032;
    const usable = Math.PI * 2 - gap * groups.length;
    let angle = -Math.PI / 2;
    const nodes = [];

    groups.forEach((group) => {
      const span = usable * group.items.length / Math.max(1, api.length);
      group.a0 = angle;
      group.a1 = angle + span;
      group.items.forEach((n, i) => {
        const a = group.a0 + span * ((i + 0.5) / group.items.length);
        nodes.push({ ...n, ...point(outer, a, -22), group: group.key,
          zone: 'ring:api', shape: shapeFor(n) });
      });
      angle = group.a1 + gap;
    });

    const storage = (graph.nodes || []).filter((n) => n.layer === 'storage');
    storage.forEach((n, i) => {
      const a = -Math.PI / 2 + (i + 0.5) / Math.max(1, storage.length) * Math.PI * 2;
      nodes.push({ ...n, ...point(inner * 0.62, a, -52), zone: 'ring:storage', shape: shapeFor(n) });
    });

    const bus = (graph.nodes || []).filter((n) => n.layer === 'bus');
    bus.forEach((n, i) => {
      const a = -Math.PI / 2 + (i + 0.5) / Math.max(1, bus.length) * Math.PI * 2;
      nodes.push({ ...n, ...point(inner * 0.92, a, -72), zone: 'ring:bus', shape: shapeFor(n) });
    });

    const screens = (graph.nodes || []).filter((n) => n.kind === 'screen' || n.kind === 'control');
    screens.forEach((n, i) => {
      const a = -Math.PI / 2 + (i + 0.5) / Math.max(1, screens.length) * Math.PI * 2;
      nodes.push({ ...n, ...point(outer * 1.3, a, 12), zone: 'ring:screens',
        shape: n.kind === 'screen' ? 'cube' : 'building' });
    });

    // Центральное ядро: сервисы и остальные узлы, для которых нет своего слоя.
    const placed = new Set(nodes.map((n) => n.id));
    const core = (graph.nodes || []).filter((n) => !placed.has(n.id));
    core.forEach((n, i) => {
      const a = -Math.PI / 2 + (i + 0.5) / Math.max(1, core.length) * Math.PI * 2;
      nodes.push({ ...n, ...point(inner * 0.2, a, -108), zone: 'ring:core', shape: shapeFor(n) });
    });
    return { nodes, groups, outer, inner, screens: screens.length,
      levels: ['core', 'storage', 'bus', 'api', 'screens'] };
  }

  function arc(radius, a0, a1, y) {
    const count = Math.max(2, Math.ceil((a1 - a0) * 18));
    return Array.from({ length: count + 1 }, (_, i) =>
      projectPoint(radius, a0 + (a1 - a0) * i / count, y));
  }
  function projectPoint(radius, angle, y) { return point(radius, angle, y); }

  function sector(ctx, project, group, outer, rgb) {
    const inside = outer - 74, outside = outer + 44;
    const topOuter = arc(outside, group.a0, group.a1, -22).map(project);
    const topInner = arc(inside, group.a1, group.a0, -22).map(project);
    const bottomOuter = arc(outside, group.a0, group.a1, 0).map(project);
    const sides = [];
    for (let i = 0; i < topOuter.length - 1; i++) {
      sides.push({ pts: [bottomOuter[i], bottomOuter[i + 1], topOuter[i + 1], topOuter[i]],
        depth: (topOuter[i].depth + topOuter[i + 1].depth) / 2 });
    }
    sides.sort((a, b) => b.depth - a.depth).forEach((side) => {
      S3.polyPath(ctx, side.pts);
      ctx.fillStyle = S3.shade(rgb, 0.58, 0.72);
      ctx.fill();
    });
    S3.polyPath(ctx, [...topOuter, ...topInner]);
    ctx.fillStyle = S3.shade(rgb, 0.95, 0.48);
    ctx.fill();
    ctx.strokeStyle = S3.shade(rgb, 1.25, 0.9);
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  function drawGround(ctx, project, scene, palette, rgb) {
    // Ярусы различаются высотой и радиусом, а не только цветом.
    S3.cylinder(ctx, project, { x: 0, y: -72, z: 0, r: scene.inner * 0.34, h: 36,
      rgb, alpha: 0.52, lod: 2, rimColor: palette['line-2'] });
    S3.cylinder(ctx, project, { x: 0, y: -36, z: 0, r: scene.inner * 0.66, h: 20,
      rgb, alpha: 0.38, lod: 2, rimColor: palette['line-2'] });
    S3.cylinder(ctx, project, { x: 0, y: -18, z: 0, r: scene.inner * 0.96, h: 18,
      rgb, alpha: 0.28, lod: 2, rimColor: palette['line-2'] });
    scene.groups.forEach((group) => sector(ctx, project, group, scene.outer, rgb));
  }

  function drawLabels(ctx, project, scene, palette, font) {
    scene.groups.forEach((group) => {
      if (group.items.length < 4 && scene.groups.length > 12) return;
      const p = project(point(scene.outer + 86, (group.a0 + group.a1) / 2, -34));
      ctx.font = '600 ' + Math.max(10, 11 * p.k) + 'px ' + font;
      ctx.fillStyle = palette['ink-3'];
      ctx.textAlign = 'center';
      ctx.fillText(short(group.key, 22) + ' · ' + group.items.length, p.sx, p.sy);
    });
    const levels = [
      ['Ядро', scene.inner * 0.2, -132],
      ['Данные', scene.inner * 0.62, -82],
      ['События', scene.inner * 0.92, -102],
      ['Экраны', scene.outer * 1.3, -8],
    ];
    levels.forEach(([label, radius, y], index) => {
      const p = project(point(radius, -Math.PI * 0.72 + index * 0.16, y));
      ctx.font = '600 ' + Math.max(9, 10 * p.k) + 'px ' + font;
      ctx.fillStyle = palette['ink-3'];
      ctx.textAlign = 'center';
      ctx.fillText(label, p.sx, p.sy);
    });
    ctx.textAlign = 'left';
  }

  function anchors(scene) {
    const r = scene.outer * 1.42;
    return [point(r, 0), point(-r, 0), point(r, Math.PI / 2), point(-r, Math.PI / 2),
      { x: 0, y: -140, z: 0 }];
  }

  return { layout, drawGround, drawLabels, anchors };
}());
