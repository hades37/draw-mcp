// 规格(JSON) -> draw.io (mxfile XML) 生成器 + 简易自动布局。

const SHAPES = {
  rounded: 'rounded=1;whiteSpace=wrap;html=1;',
  rect: 'rounded=0;whiteSpace=wrap;html=1;',
  ellipse: 'ellipse;whiteSpace=wrap;html=1;',
  circle: 'ellipse;whiteSpace=wrap;html=1;aspect=fixed;',
  diamond: 'rhombus;whiteSpace=wrap;html=1;',
  database: 'shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=15;',
  cloud: 'ellipse;shape=cloud;whiteSpace=wrap;html=1;',
  note: 'shape=note;whiteSpace=wrap;html=1;backgroundOutline=1;darkOpacity=0.05;size=18;',
  actor: 'shape=umlActor;verticalLabelPosition=bottom;verticalAlign=top;html=1;outlineConnect=0;',
  hexagon: 'shape=hexagon;perimeter=hexagonPerimeter2;whiteSpace=wrap;html=1;fixedSize=1;size=25;',
  process: 'shape=process;whiteSpace=wrap;html=1;backgroundOutline=1;',
  document: 'shape=document;whiteSpace=wrap;html=1;boundedLbl=1;',
  queue: 'shape=internalStorage;whiteSpace=wrap;html=1;backgroundOutline=1;',
  terminal: 'rounded=0;whiteSpace=wrap;html=1;arcSize=50;',
  text: 'text;strokeColor=none;fillColor=none;align=center;verticalAlign=middle;html=1;',
};

const SIZE = {
  database: [140, 80],
  cloud: [160, 100],
  note: [160, 90],
  actor: [60, 90],
  diamond: [140, 80],
  circle: [80, 80],
  document: [160, 100],
  queue: [160, 60],
};

const DEFAULTS = {
  width: 180,
  height: 60,
  fill: '#dae8fc',
  stroke: '#6c8ebf',
  fontColor: '#1a1a1a',
  fontSize: 13,
  gapX: 110,
  gapY: 80,
  margin: 40,
  columns: 4,
};

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 标签里用 <br> 换行；属性统一由 attrList 转义一次（XML 里成为 &lt;br&gt;，解析后即 HTML 换行）。
function richText(s) {
  return String(s ?? '').split(/\r?\n/).join('<br>');
}

function attrList(pairs) {
  return pairs
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}="${esc(v)}"`)
    .join(' ');
}

function nodeStyle(node, spec) {
  const base = SHAPES[node.shape] || SHAPES[spec.defaults?.shape] || SHAPES.rounded;
  const parts = [base.replace(/;$/, '')];
  const fill = node.fill ?? node.fillColor ?? spec.defaults?.fill;
  const stroke = node.stroke ?? node.strokeColor ?? spec.defaults?.stroke;
  const fontColor = node.fontColor ?? spec.defaults?.fontColor;
  const fontSize = node.fontSize ?? spec.defaults?.fontSize;
  if (fill) parts.push(`fillColor=${fill}`);
  if (stroke) parts.push(`strokeColor=${stroke}`);
  if (fontColor) parts.push(`fontColor=${fontColor}`);
  if (fontSize) parts.push(`fontSize=${fontSize}`);
  if (node.fontStyle) parts.push(`fontStyle=${node.fontStyle}`);
  if (node.dashed) parts.push('dashed=1');
  if (node.shadow) parts.push('shadow=1');
  if (node.rounded === true && !/rounded=/.test(base)) parts.push('rounded=1');
  if (node.style) parts.push(String(node.style).replace(/;$/, ''));
  return parts.filter(Boolean).join(';') + ';';
}

function edgeStyle(edge, spec) {
  const base = edge.style
    ? String(edge.style).replace(/;$/, '')
    : spec.defaults?.edgeStyle || 'edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;labelBackgroundColor=#ffffff;';
  const parts = [base];
  if (edge.dashed) parts.push('dashed=1');
  if (edge.stroke) parts.push(`strokeColor=${edge.stroke}`);
  if (edge.thickness) parts.push(`strokeWidth=${edge.thickness}`);
  if (edge.arrow === 'none') parts.push('endArrow=none');
  if (edge.arrow === 'open') parts.push('endArrow=open');
  if (edge.fontSize) parts.push(`fontSize=${edge.fontSize}`);
  if (edge.styleExtra) parts.push(String(edge.styleExtra).replace(/;$/, ''));
  return parts.join(';') + ';';
}

function groupStyle(g) {
  const startSize = g.startSize ?? 34;
  const base = g.style
    ? String(g.style).replace(/;$/, '')
    : `swimlane;horizontal=0;startSize=${startSize};html=1;container=1;collapsible=0;fontStyle=1;fontSize=14;`;
  const parts = [base];
  parts.push(`fillColor=${g.fill ?? '#f5f5f5'}`);
  parts.push(`strokeColor=${g.stroke ?? '#999999'}`);
  if (g.dashed) parts.push('dashed=1');
  if (g.styleExtra) parts.push(String(g.styleExtra).replace(/;$/, ''));
  return parts.join(';') + ';';
}

function normalizeGroups(spec) {
  return (spec.groups || []).map((g, i) => ({
    ...g,
    id: String(g.id ?? `g${i + 1}`),
    label: g.label ?? g.text ?? '',
    x: g.x === undefined ? undefined : Number(g.x),
    y: g.y === undefined ? undefined : Number(g.y),
    w: g.w === undefined && g.width === undefined ? undefined : Number(g.w ?? g.width),
    h: g.h === undefined && g.height === undefined ? undefined : Number(g.h ?? g.height),
    pad: Number(g.pad ?? 26),
  }));
}

function normalizeNodes(spec) {
  const groups = normalizeGroups(spec);
  const groupIds = new Set(groups.map((g) => g.id));
  const nodes = (spec.nodes || []).map((n, i) => {
    const id = String(n.id ?? `n${i + 1}`);
    const [dw, dh] = SIZE[n.shape] || [DEFAULTS.width, DEFAULTS.height];
    if (n.group && !groupIds.has(String(n.group))) throw new Error(`节点 ${id} 引用了不存在的分组: ${n.group}`);
    return {
      ...n,
      id,
      group: n.group ? String(n.group) : undefined,
      label: n.label ?? n.text ?? id,
      x: n.x == null ? undefined : Number(n.x),
      y: n.y == null ? undefined : Number(n.y),
      w: Number(n.w ?? n.width ?? dw),
      h: Number(n.h ?? n.height ?? dh),
    };
  });
  if (!nodes.length) throw new Error('spec.nodes 为空');
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = (spec.edges || []).map((e, i) => ({
    ...e,
    id: String(e.id ?? `e${i + 1}`),
    from: String(e.from ?? e.source ?? ''),
    to: String(e.to ?? e.target ?? ''),
  }));
  for (const e of edges) {
    if (!byId.has(e.from)) throw new Error(`边 ${e.id} 引用了不存在的起点: ${e.from}`);
    if (!byId.has(e.to)) throw new Error(`边 ${e.id} 引用了不存在的终点: ${e.to}`);
  }
  return { nodes, edges, groups };
}

// 最长路径分层：level(v) = max(level(pred)) + 1；有环返回 false，由调用方回退 grid。
function layoutFlow(nodes, edges, opts) {
  const ids = nodes.map((n) => n.id);
  const preds = new Map(ids.map((id) => [id, []]));
  for (const e of edges) {
    if (preds.has(e.to) && preds.has(e.from)) preds.get(e.to).push(e.from);
  }
  const level = new Map(ids.map((id) => [id, 0]));
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 10000) {
    changed = false;
    for (const id of ids) {
      let best = 0;
      for (const p of preds.get(id)) best = Math.max(best, (level.get(p) ?? 0) + 1);
      if (best > level.get(id)) {
        level.set(id, best);
        changed = true;
        if (best > ids.length) return false; // 有环
      }
    }
  }
  if (changed) return false;

  const maxW = Math.max(...nodes.map((n) => n.w));
  const colW = maxW + opts.gapX;
  const rowH = Math.max(...nodes.map((n) => n.h)) + opts.gapY;
  const cols = new Map();
  for (const n of nodes) {
    const l = level.get(n.id);
    if (!cols.has(l)) cols.set(l, []);
    cols.get(l).push(n);
  }
  const maxRows = Math.max(...[...cols.values()].map((c) => c.length));
  for (const [l, list] of [...cols.entries()].sort((a, b) => a[0] - b[0])) {
    list.forEach((n, r) => {
      n.x = opts.margin + l * colW + (maxW - n.w) / 2;
      n.y = opts.margin + r * rowH + ((maxRows - list.length) * rowH) / 2;
    });
  }
  return true;
}

function layoutGrid(nodes, opts) {
  const cols = Math.max(1, Number(opts.columns) || DEFAULTS.columns);
  const colW = Math.max(...nodes.map((n) => n.w)) + opts.gapX;
  const rowH = Math.max(...nodes.map((n) => n.h)) + opts.gapY;
  nodes.forEach((n, i) => {
    n.x = opts.margin + (i % cols) * colW;
    n.y = opts.margin + Math.floor(i / cols) * rowH;
  });
}

function nextFreeY(node, x, startY, occupied, gap) {
  let y = startY;
  for (const other of occupied) {
    const overlapsX = x < other.x + other.w && x + node.w > other.x;
    if (overlapsX && y < other.y + other.h && y + node.h > other.y) {
      y = Math.ceil(other.y + other.h + gap);
    }
  }
  return y;
}

function fitInGroup(node, group, occupied, gap) {
  const maxX = group.x + group.w - node.w;
  const maxY = group.y + group.h - node.h;
  const xOptions = [Math.max(group.x, Math.min(maxX, node.x)), group.x,
    ...occupied.map(other => other.x + other.w)];
  const firstY = Math.max(group.y, Math.min(maxY, node.y));

  for (const x of new Set(xOptions)) {
    if (x < group.x || x > maxX) continue;
    for (const startY of [firstY, group.y]) {
      const y = nextFreeY(node, x, startY, occupied, gap);
      if (y <= maxY) return { x, y };
    }
  }
  return null;
}

function placeNodes(nodes, edges, groups, opts, mode) {
  const fixed = new Set(nodes.filter(node => Number.isFinite(node.x) && Number.isFinite(node.y)));
  if (fixed.size === nodes.length) return;

  // Keep fixed nodes in the layout graph so their edges still influence the other nodes.
  const candidates = nodes.map(node => ({ ...node }));
  if (mode === 'grid' || !layoutFlow(candidates, edges, opts)) {
    layoutGrid(candidates, opts);
  }

  const occupied = [...fixed];
  const boundedGroups = new Map(groups
    .filter(group => [group.x, group.y, group.w, group.h].every(Number.isFinite))
    .map(group => [group.id, group]));
  const gap = Math.max(0, Number(opts.gapY) || 0);
  for (const [index, node] of nodes.entries()) {
    if (fixed.has(node)) continue;
    node.x = Math.round(candidates[index].x);
    node.y = Math.round(candidates[index].y);

    if (fixed.size > 0) {
      occupied.sort((a, b) => a.y - b.y);
      const group = boundedGroups.get(node.group);
      if (group) {
        const slot = fitInGroup(node, group, occupied, gap) || fitInGroup(node, group, occupied, 0);
        if (!slot) throw new Error(`分组 ${group.id} 无法为节点 ${node.id} 留出空间，请扩大分组或调整固定坐标`);
        Object.assign(node, slot);
      } else {
        node.y = nextFreeY(node, node.x, node.y, occupied, gap);
      }
      occupied.push(node);
    }
  }
}

function bounds(nodes, groups = []) {
  const boxes = [...nodes, ...groups];
  if (!boxes.length) return { w: 400, h: 300 };
  const maxX = Math.max(...boxes.map((b) => b.x + b.w));
  const maxY = Math.max(...boxes.map((b) => b.y + b.h));
  const minX = Math.min(...boxes.map((b) => b.x));
  const minY = Math.min(...boxes.map((b) => b.y));
  return { w: Math.ceil(maxX + 40), h: Math.ceil(maxY + 40), minX, minY };
}

/**
 * 生成 mxfile XML。
 * @param {object} spec {title, page, defaults, nodes, edges, layout}
 * @returns {string}
 */
export function specToDrawio(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('spec 必须是对象');
  const { nodes, edges, groups } = normalizeNodes(spec);

  const opts = {
    ...DEFAULTS,
    ...(spec.layout || {}),
    ...(spec.page || {}),
  };

  placeNodes(nodes, edges, groups, opts, spec.layout?.mode || (edges.length ? 'flow' : 'grid'));

  // 分组包围盒：显式坐标优先，否则按成员节点自动外扩。
  for (const g of groups) {
    const members = nodes.filter((n) => n.group === g.id);
    if (!members.length && g.x === undefined) throw new Error(`分组 ${g.id} 没有成员且未给坐标`);
    if (g.x === undefined) {
      const minX = Math.min(...members.map((n) => n.x));
      const minY = Math.min(...members.map((n) => n.y));
      const maxX = Math.max(...members.map((n) => n.x + n.w));
      const maxY = Math.max(...members.map((n) => n.y + n.h));
      g.x = minX - g.pad;
      g.y = minY - g.pad;
      g.w = g.w ?? maxX - minX + g.pad * 2;
      g.h = g.h ?? maxY - minY + g.pad * 2;
    } else {
      g.w = g.w ?? Math.max(...members.map((n) => n.x + n.w), g.x + 200) - g.x + g.pad;
      g.h = g.h ?? Math.max(...members.map((n) => n.y + n.h), g.y + 120) - g.y + g.pad;
    }
  }

  const groupById = new Map(groups.map((g) => [g.id, g]));
  const nodeGroup = new Map(nodes.map((n) => [n.id, n.group]));

  const pageSize = bounds(nodes, groups);
  const pageW = Number(spec.page?.width) || pageSize.w;
  const pageH = Number(spec.page?.height) || pageSize.h;
  const pageName = spec.page?.name || 'Page-1';

  const cells = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'];
  for (const g of groups) {
    cells.push(
      `<mxCell ${attrList([
        ['id', g.id],
        ['value', richText(g.label)],
        ['style', groupStyle(g)],
        ['vertex', '1'],
        ['connectable', '0'],
        ['parent', '1'],
      ])}>` +
        `<mxGeometry ${attrList([
          ['x', g.x],
          ['y', g.y],
          ['width', Math.round(g.w)],
          ['height', Math.round(g.h)],
          ['as', 'geometry'],
        ])}/>` +
        '</mxCell>',
    );
  }
  for (const n of nodes) {
    const g = n.group ? groupById.get(n.group) : null;
    cells.push(
      `<mxCell ${attrList([
        ['id', n.id],
        ['value', richText(n.label)],
        ['style', nodeStyle(n, spec)],
        ['vertex', '1'],
        ['parent', g ? g.id : n.parent || '1'],
      ])}>` +
        `<mxGeometry ${attrList([
          ['x', g ? n.x - g.x : n.x],
          ['y', g ? n.y - g.y : n.y],
          ['width', Math.round(n.w)],
          ['height', Math.round(n.h)],
          ['as', 'geometry'],
        ])}/>` +
        '</mxCell>',
    );
  }
  for (const e of edges) {
    const gf = nodeGroup.get(e.from);
    const gt = nodeGroup.get(e.to);
    const parent = gf && gt && gf === gt ? gf : '1';
    cells.push(
      `<mxCell ${attrList([
        ['id', e.id],
        ['value', richText(e.label || '')],
        ['style', edgeStyle(e, spec)],
        ['edge', '1'],
        ['parent', parent],
        ['source', e.from],
        ['target', e.to],
      ])}>` +
        `<mxGeometry relative="1" as="geometry"/>` +
        '</mxCell>',
    );
  }

  return (
    `<mxfile host="drawio-bridge" type="device">` +
    `<diagram id="page-1" name="${esc(pageName)}">` +
    `<mxGraphModel ${attrList([
      ['dx', pageW],
      ['dy', pageH],
      ['grid', spec.page?.grid === 0 ? '0' : '1'],
      ['gridSize', spec.page?.gridSize || 10],
      ['guides', '1'],
      ['tooltips', '1'],
      ['connect', '1'],
      ['arrows', '1'],
      ['fold', '1'],
      ['page', '1'],
      ['pageScale', '1'],
      ['pageWidth', pageW],
      ['pageHeight', pageH],
      ['math', '0'],
      ['shadow', '0'],
    ])}>` +
    `<root>${cells.join('')}</root>` +
    `</mxGraphModel></diagram></mxfile>`
  );
}
