import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveExe } from './drawio.mjs';
import { specToDrawio } from './spec.mjs';

const run = promisify(execFile);
const ROUTING = [{ layout: 'orthogonalEdge', config: { shapeBufferDistance: 16, idealNudgingDistance: 14 } }];
const ELK_DOWN = [{ layout: 'elkLayered', config: { 'elk.direction': 'DOWN' } }, ...ROUTING];
const PNG_SIGNATURE = '89504e470d0a1a0a';
const PORT_PROPERTY = /^(?:(?:entry|exit)(?:X|Y|Dx|Dy|Perimeter)|sourcePort|targetPort)=/;
const BOX_SIZES = {
  database: [140, 80], cloud: [160, 100], note: [160, 90], actor: [60, 90],
  diamond: [140, 80], circle: [80, 80], document: [160, 100], queue: [160, 60],
};

function attrs(text = '') {
  return Object.fromEntries([...text.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
}

function readCells(xml) {
  if (!/<mxfile\b/.test(xml) || !/<mxGraphModel\b/.test(xml)) throw new Error('桌面版返回了无效的 draw.io 文件');
  const cells = new Map();
  const pattern = /<mxCell\b([^>]*?)(?:\s*\/>|>([\s\S]*?)<\/mxCell>)/g;
  for (const [, rawAttributes, content = ''] of xml.matchAll(pattern)) {
    const attributes = attrs(rawAttributes);
    const geometry = content.match(/<mxGeometry\b([^>]*)\/?\s*>/)?.[1];
    const rect = attrs(geometry);
    const position = ['x', 'y', 'width', 'height'].map(key => Number(rect[key] ?? 0));
    if (!attributes.id || cells.has(attributes.id) || !position.every(Number.isFinite)) {
      throw new Error('图元 ID 重复或位置无效：' + attributes.id);
    }
    cells.set(attributes.id, { attributes, content, position });
  }
  if (cells.size < 3) throw new Error('draw.io 文件没有可用图元');
  return cells;
}

function checkTopology(before, after, keepGeometry) {
  if (before.size !== after.size) throw new Error('桌面版布局改变了图元数量');
  for (const [id, cell] of before) {
    const result = after.get(id);
    if (!result || ['vertex', 'edge', 'source', 'target', 'parent'].some(key =>
      cell.attributes[key] !== result.attributes[key])) throw new Error('桌面版布局改变了图元或端点：' + id);
    if (keepGeometry && cell.attributes.vertex === '1' && cell.position.some((value, i) => value !== result.position[i])) {
      throw new Error('走线改变了节点或分组的坐标：' + id);
    }
  }
}

function useNativeRoutes(xml, routed, keepGeometry) {
  const before = readCells(xml);
  const after = readCells(routed);
  checkTopology(before, after, keepGeometry);
  if (!keepGeometry) return routed;
  // Keep the original page settings, node labels and styles. The exporter may change page metadata.
  return xml.replace(/<mxCell\b([^>]*?)(?:\s*\/>|>([\s\S]*?)<\/mxCell>)/g, (match, attributes) => {
    const cell = attrs(attributes);
    if (cell.edge !== '1') return match;
    const route = after.get(cell.id);
    const geometry = route.content.match(/<mxGeometry\b[^>]*?(?:\s*\/>|>[\s\S]*?<\/mxGeometry>)/)?.[0];
    if (!geometry) return match;
    const style = route.attributes.style ?? cell.style;
    return match.replace(/style="[^"]*"/, () => `style="${style}"`)
      .replace(/<mxGeometry\b[^>]*?(?:\s*\/>|>[\s\S]*?<\/mxGeometry>)/, () => geometry);
  });
}

async function desktopExport(exe, input, output, format, options, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('桌面版排版已达到本次调用的时间上限');
  const args = ['--disable-update', '-x', '-f', format, '-o', output, ...options, input];
  const { stdout } = await run(exe, args, { windowsHide: true, timeout: Math.min(20_000, remaining), maxBuffer: 1024 * 1024 });
  if (!stdout.includes(' -> ') || !stdout.includes(output)) throw new Error('桌面版未确认导出 ' + format);
  const data = await readFile(output);
  if (!data.length) throw new Error('桌面版输出为空：' + format);
  return data;
}

function readPngSize(png) {
  if (png.length < 33 || png.subarray(0, 8).toString('hex') !== PNG_SIGNATURE || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('桌面版没有生成有效的 PNG');
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (!width || !height) throw new Error('PNG 宽高无效');
  return { width, height, aspectRatio: width / height };
}

function readSpec(spec) {
  if (!spec || !Array.isArray(spec.nodes) || !spec.nodes.length) throw new Error('spec.nodes 必须包含节点');
  if (spec.nodes.length > 160 || (spec.edges?.length ?? 0) > 320 || (spec.groups?.length ?? 0) > 32) {
    throw new Error('单页排版最多支持 160 个节点、320 条边和 32 个分组');
  }
  const nodes = spec.nodes.map((node, index) => {
    const [width, height] = BOX_SIZES[node.shape] ?? [180, 60];
    const id = String(node.id ?? `n${index + 1}`);
    const w = Number(node.w ?? node.width ?? width);
    const h = Number(node.h ?? node.height ?? height);
    if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) throw new Error('节点尺寸无效：' + id);
    return { ...node, id, w, h, group: node.group == null ? undefined : String(node.group) };
  });
  const groups = (spec.groups ?? []).map((group, index) => ({ ...group, id: String(group.id ?? `g${index + 1}`) }));
  const edges = (spec.edges ?? []).map((edge, index) => ({
    ...edge, id: String(edge.id ?? `e${index + 1}`),
    from: String(edge.from ?? edge.source ?? ''), to: String(edge.to ?? edge.target ?? ''),
  }));
  const ids = new Set(['0', '1']);
  for (const { id } of [...nodes, ...groups, ...edges]) {
    if (!id || ids.has(id)) throw new Error('图元 ID 为空、重复或保留：' + id);
    ids.add(id);
  }
  return { ...spec, nodes, groups, edges };
}

function hasPosition(cell) {
  return cell.x != null && cell.y != null && Number.isFinite(Number(cell.x)) && Number.isFinite(Number(cell.y));
}

function removePorts(style) {
  if (typeof style !== 'string') return style;
  return style.split(';').filter(token => token && !PORT_PROPERTY.test(token)).join(';') + ';';
}

function reflowed(spec, nodes, groups = spec.groups) {
  const originals = new Map(spec.nodes.map(node => [node.id, node]));
  const moved = new Set(nodes.filter(node => {
    const old = originals.get(node.id);
    return Number(old.x) !== node.x || Number(old.y) !== node.y;
  }).map(node => node.id));
  const edges = spec.edges.map(edge => edge.fixed || (!moved.has(edge.from) && !moved.has(edge.to)) ? edge : ({
    ...edge, style: removePorts(edge.style), styleExtra: removePorts(edge.styleExtra),
  }));
  if (nodes.every(hasPosition)) distributePorts(nodes, edges, moved, groups);
  const page = { ...spec.page };
  delete page.width;
  delete page.height;
  return {
    ...spec, page, nodes, groups,
    defaults: { ...spec.defaults, edgeStyle: removePorts(spec.defaults?.edgeStyle) },
    edges,
  };
}

function distributePorts(nodes, edges, moved, groups) {
  const lookup = new Map(nodes.map(node => [node.id, node]));
  const zones = new Map(groups.map(group => [group.id, group]));
  const assignments = new Map();
  const ports = new Map();
  const countsByColumn = new Map();
  for (const node of nodes) {
    const x = Math.round(node.x + node.w / 2);
    countsByColumn.set(x, (countsByColumn.get(x) ?? 0) + 1);
  }
  const mainColumn = [...countsByColumn].sort((a, b) => b[1] - a[1])[0][0];
  for (const edge of edges) {
    if (edge.fixed || (!moved.has(edge.from) && !moved.has(edge.to)) || edge.from === edge.to) continue;
    const source = lookup.get(edge.from), target = lookup.get(edge.to);
    if (!source || !target) continue;
    const dx = target.x + target.w / 2 - source.x - source.w / 2;
    let dy = target.y + target.h / 2 - source.y - source.h / 2;
    const crossesBand = source.group !== target.group && zones.has(source.group) && zones.has(target.group);
    if (crossesBand) dy = zones.get(target.group).y - zones.get(source.group).y;
    const horizontal = !crossesBand && Math.abs(dx) > Math.abs(dy) * 0.95;
    let [from, to] = horizontal ? dx > 0 ? ['right', 'left'] : ['left', 'right']
      : dy > 0 ? ['bottom', 'top'] : ['top', 'bottom'];
    if (!groups.length && Math.abs(dx) > 60 && Math.abs(dy) > 80) {
      const sourceInMainColumn = Math.abs(source.x + source.w / 2 - mainColumn) < 3;
      const targetInMainColumn = Math.abs(target.x + target.w / 2 - mainColumn) < 3;
      if (!sourceInMainColumn && targetInMainColumn) {
        from = dy > 0 ? 'bottom' : 'top';
        to = dx > 0 ? 'left' : 'right';
      }
    }
    for (const [node, other, side, prefix] of [[source, target, from, 'exit'], [target, source, to, 'entry']]) {
      const key = `${node.id}:${side}`;
      const group = assignments.get(key) ?? [];
      const isSide = side === 'left' || side === 'right';
      group.push({ edge, prefix, side, other: isSide ? other.y + other.h / 2 : other.x + other.w / 2 });
      assignments.set(key, group);
    }
  }
  for (const group of assignments.values()) {
    group.sort((a, b) => a.other - b.other);
    for (const [index, { edge, prefix, side }] of group.entries()) {
      const slot = group.length === 1 ? 0.5 : 0.26 + 0.48 * index / (group.length - 1);
      const pair = ports.get(edge) ?? {};
      pair[prefix] = { slot, side, count: group.length };
      ports.set(edge, pair);
    }
  }
  for (const [edge, pair] of ports) {
    const source = lookup.get(edge.from), target = lookup.get(edge.to);
    const { exit, entry } = pair;
    const verticalPorts = [exit, entry].every(port => port.side === 'top' || port.side === 'bottom');
    if (verticalPorts && Math.abs(source.x + source.w / 2 - target.x - target.w / 2) < 20) {
      if (entry.count === 1) entry.slot = exit.slot;
      else if (exit.count === 1) exit.slot = entry.slot;
    }
    for (const [prefix, { side, slot: rawSlot }] of Object.entries(pair)) {
      const slot = Math.round(100 * rawSlot) / 100;
      const [x, y] = { left: [0, slot], right: [1, slot], top: [slot, 0], bottom: [slot, 1] }[side];
      edge.styleExtra = (edge.styleExtra ?? '') + `${prefix}X=${x};${prefix}Y=${y};`;
    }
  }
}

// A DFS drops only back edges from the placement graph. All edges remain in the source diagram.
function flowOrder(nodes, edges) {
  const outgoing = new Map(nodes.map(node => [node.id, []]));
  for (const edge of edges) if (outgoing.has(edge.from) && outgoing.has(edge.to)) outgoing.get(edge.from).push(edge);
  const active = new Set(), visited = new Set(), finished = [], next = new Map();
  function visit(id) {
    if (visited.has(id)) return;
    active.add(id);
    visited.add(id);
    const forward = [];
    for (const edge of outgoing.get(id)) {
      if (active.has(edge.to)) continue;
      visit(edge.to);
      forward.push(edge.to);
    }
    next.set(id, forward);
    active.delete(id);
    finished.push(id);
  }
  const inbound = new Set(edges.map(edge => edge.to));
  for (const node of nodes) if (!inbound.has(node.id)) visit(node.id);
  for (const node of nodes) visit(node.id);
  const cells = new Map(nodes.map(node => [node.id, node]));
  const positioned = nodes.filter(hasPosition);
  const xValues = positioned.map(node => Number(node.x));
  const yValues = positioned.map(node => Number(node.y));
  const isHorizontal = Math.max(...xValues) - Math.min(...xValues) >= Math.max(...yValues) - Math.min(...yValues);
  function weight(from, to) {
    const a = cells.get(from), b = cells.get(to);
    if (!hasPosition(a) || !hasPosition(b)) return 1;
    const offAxis = isHorizontal ? Math.abs(Number(b.y) + b.h / 2 - Number(a.y) - a.h / 2)
      : Math.abs(Number(b.x) + b.w / 2 - Number(a.x) - a.w / 2);
    return offAxis < 30 ? 2 : 1;
  }
  const longest = new Map();
  for (const id of finished) {
    let best = { score: 0, path: [] };
    for (const to of next.get(id)) {
      const nextPath = longest.get(to);
      const score = nextPath.score + weight(id, to);
      if (score > best.score) best = { score, path: nextPath.path };
    }
    longest.set(id, { score: best.score, path: [id, ...best.path] });
  }
  let spine = { score: -1, path: [] };
  for (const node of nodes) if (longest.get(node.id).score > spine.score) spine = longest.get(node.id);
  return { spine: spine.path, next, order: finished.reverse() };
}

function verticalSpine(spec, ratio) {
  const { spine, next } = flowOrder(spec.nodes, spec.edges);
  if (spine.length < 3 || spine.length === spec.nodes.length) return null;
  const cells = new Map(spec.nodes.map(node => [node.id, node]));
  const rows = spine.map(id => [cells.get(id)]);
  const positions = new Map(spine.map((id, row) => [id, { row, col: 0 }]));
  const occupied = new Set(spine.map((_, row) => `${row}:0`));
  const first = cells.get(spine[0]), last = cells.get(spine.at(-1));
  const dx = Number(last.x) - Number(first.x), dy = Number(last.y) - Number(first.y);
  const horizontal = Math.abs(dx) > Math.abs(dy);
  let side = 1;
  function place(id, parent, row, col) {
    if (positions.has(id)) return;
    const node = cells.get(id);
    if (!col) {
      const delta = horizontal ? Number(parent.y) - Number(node.y) : Number(node.x) - Number(parent.x);
      col = Math.abs(delta) > 20 ? Math.sign(delta) : side;
      side = -side;
    }
    while (occupied.has(`${row}:${col}`)) col += Math.sign(col);
    occupied.add(`${row}:${col}`);
    positions.set(id, { row, col });
    (rows[row] ??= []).push(node);
    for (const to of next.get(id)) place(to, node, row + 1, col);
  }
  for (const [row, id] of spine.entries()) for (const to of next.get(id)) place(to, cells.get(id), row, 0);
  for (const node of spec.nodes) if (!positions.has(node.id)) place(node.id, first, 0, 0);
  const cols = [...new Set([...positions.values()].map(({ col }) => col))].sort((a, b) => a - b);
  const rowGap = 46;
  const columnWidth = Math.max(...spec.nodes.map(node => node.w));
  const contentHeight = rows.reduce((total, row) => total + Math.max(...row.map(node => node.h)) + rowGap, -rowGap);
  const colGap = Math.max(66, (contentHeight * ratio - cols.length * columnWidth) / (cols.length - 1));
  if (colGap > 560) return null;
  const outputs = [];
  let y = 36;
  for (const row of rows) {
    const height = Math.max(...row.map(node => node.h));
    for (const node of row) {
      const col = cols.indexOf(positions.get(node.id).col);
      const x = 36 + col * (columnWidth + colGap) + (columnWidth - node.w) / 2;
      outputs.push({ ...node, x: Math.round(x), y: Math.round(y + (height - node.h) / 2) });
    }
    y += height + rowGap;
  }
  return reflowed(spec, outputs);
}

function grid(spec, columns, ratio, serpentine = false) {
  const { order, spine } = flowOrder(spec.nodes, spec.edges);
  const position = new Map([...new Set([...spine, ...order])].map((id, index) => [id, index]));
  const nodes = [...spec.nodes].sort((a, b) => position.get(a.id) - position.get(b.id));
  const w = Math.max(...nodes.map(node => node.w));
  const h = Math.max(...nodes.map(node => node.h));
  const rows = Math.ceil(nodes.length / columns);
  const nominalWidth = columns * w + (columns - 1) * 58;
  const yGap = rows > 1 ? Math.max(42, Math.min(160, (nominalWidth / ratio - rows * h) / (rows - 1))) : 0;
  const height = rows * h + (rows - 1) * yGap;
  const xGap = columns > 1 ? Math.max(58, Math.min(280, (height * ratio - columns * w) / (columns - 1))) : 0;
  const stagger = columns === 1 && rows > 1 ? Math.max(0, Math.min(220, height * ratio - w)) : 0;
  return reflowed(spec, nodes.map((node, index) => {
    const row = Math.floor(index / columns);
    const column = serpentine && row % 2 ? columns - 1 - index % columns : index % columns;
    return { ...node, x: Math.round(36 + column * (w + xGap) + row % 2 * stagger + (w - node.w) / 2),
      y: Math.round(36 + row * (h + yGap) + (h - node.h) / 2) };
  }));
}

function groupedBands(spec, columns, ratio) {
  const bands = spec.groups.map(group => ({ group, nodes: spec.nodes.filter(node => node.group === group.id) }));
  const ungrouped = spec.nodes.filter(node => !node.group);
  if (ungrouped.length) bands.unshift({ nodes: ungrouped });
  const nodeWidth = Math.max(...spec.nodes.map(node => node.w));
  const nodeHeight = Math.max(...spec.nodes.map(node => node.h));
  const rowHeight = nodeHeight + 50;
  const header = 38;
  const heights = bands.map(band => Math.max(1, Math.ceil(band.nodes.length / columns)) * rowHeight + (band.group ? header : 0));
  const contentHeight = heights.reduce((sum, h) => sum + h, 0) + (bands.length - 1) * 38;
  const contentWidth = Math.max(columns * (nodeWidth + 48) + 36, Math.round(contentHeight * ratio));
  const cellWidth = (contentWidth - 36) / columns;
  const outputs = [], groups = [];
  const assigned = new Map();
  let y = 36;
  for (const [index, { group, nodes }] of bands.entries()) {
    const height = heights[index];
    if (group) {
      const style = (group.style || 'swimlane;html=1;container=1;collapsible=0;fontStyle=1;fontSize=14;')
        .split(';').filter(token => token && !/^(horizontal|startSize|align|spacingLeft)=/.test(token)).join(';');
      groups.push({ ...group, x: 36, y, w: contentWidth, h: height,
        style: style + `;horizontal=1;startSize=${header};align=left;spacingLeft=16;` });
    }
    const oldX = nodes.filter(hasPosition).map(node => Number(node.x));
    const minX = Math.min(...oldX), maxX = Math.max(...oldX);
    for (let start = 0; start < nodes.length; start += columns) {
      const row = nodes.slice(start, start + columns).map((node, index) => {
        const linked = spec.edges.flatMap(edge => {
          const other = assigned.get(edge.from === node.id ? edge.to : edge.to === node.id ? edge.from : undefined);
          return other && other.group !== node.group ? [other.column] : [];
        });
        const guide = start > 0 && hasPosition(node) && maxX > minX ? (columns - 1) * (Number(node.x) - minX) / (maxX - minX) : index;
        const preferred = linked.length ? linked.reduce((sum, column) => sum + column, 0) / linked.length : guide;
        return { node, preferred };
      }).sort((a, b) => a.preferred - b.preferred);
      let next = 0;
      for (const [index, { node, preferred }] of row.entries()) {
        const column = Math.min(columns - row.length + index, Math.max(next, Math.round(preferred)));
        next = column + 1;
        assigned.set(node.id, { column, group: node.group });
        const x = 54 + column * cellWidth + (cellWidth - node.w) / 2;
        outputs.push({ ...node, x: Math.round(x), y: Math.round(y + (group ? header : 0) +
          (start / columns) * rowHeight + (rowHeight - node.h) / 2) });
      }
    }
    y += height + 38;
  }
  return reflowed(spec, outputs, groups);
}

function withoutFreePositions(spec) {
  const locked = new Set(spec.nodes.filter(node => node.fixed).map(node => node.id));
  const anchoredGroups = new Set(spec.nodes.filter(node => node.fixed && node.group).map(node => node.group));
  const nodes = spec.nodes.map(node => locked.has(node.id) ? node : { ...node, x: undefined, y: undefined });
  const groups = spec.groups.map(group => group.fixed || anchoredGroups.has(group.id) ? group :
    { ...group, x: undefined, y: undefined, w: undefined, h: undefined, width: undefined, height: undefined });
  return { ...reflowed(spec, nodes, groups), layout: { ...spec.layout, mode: 'grid', columns: Math.ceil(Math.sqrt(nodes.length)) } };
}

function candidateSpecs(spec, ratio, layoutMode) {
  const candidates = [{ name: layoutMode === 'fixed' ? 'fixed' : 'original', spec }];
  if (layoutMode === 'fixed') return candidates;
  if ([...spec.nodes, ...spec.groups].some(cell => cell.fixed)) {
    candidates.push({ name: 'pinned-grid', spec: withoutFreePositions(spec) });
    return candidates;
  }
  if (spec.groups.length) {
    const largest = Math.max(...spec.groups.map(group => spec.nodes.filter(node => node.group === group.id).length));
    const medium = Math.max(1, Math.ceil(Math.sqrt(largest)));
    for (const columns of new Set([medium + 1, medium, Math.min(medium + 2, largest)])) {
      if (columns > 0) candidates.push({ name: 'group-bands-' + columns, spec: groupedBands(spec, columns, ratio) });
    }
  } else {
    const spine = verticalSpine(spec, ratio);
    if (spine) candidates.push({ name: 'vertical-spine', spec: spine });
    const ideal = Math.min(spec.nodes.length, Math.max(1, Math.round(Math.sqrt(spec.nodes.length * ratio / 1.8))));
    for (const columns of new Set([ideal, Math.min(spec.nodes.length, ideal + 1), Math.max(1, ideal - 1)])) {
      candidates.push({ name: 'flow-shelves-' + columns, spec: grid(spec, columns, ratio, true) });
    }
  }
  candidates.push({ name: 'elk-down', spec, nativeLayout: ELK_DOWN });
  return candidates;
}

export async function buildDiagramPlan({ spec: input, aspectRatio = {}, layoutMode = 'auto' } = {}) {
  const min = aspectRatio?.min ?? 1.15;
  const max = aspectRatio?.max ?? 1.9;
  if (!(Number.isFinite(min) && Number.isFinite(max) && min > 0 && min <= max)) throw new Error('宽高比区间无效');
  if (!['auto', 'fixed'].includes(layoutMode)) throw new Error('layoutMode 必须是 auto 或 fixed');
  const spec = readSpec(input);
  for (const cell of [...spec.nodes, ...spec.groups]) {
    if ((cell.fixed || (layoutMode === 'fixed' && spec.nodes.includes(cell))) && !hasPosition(cell)) {
      throw new Error('固定图元缺少有效 x、y：' + cell.id);
    }
  }
  const exe = resolveExe();
  const dir = await mkdtemp(path.join(tmpdir(), 'drawio-planner-'));
  const attempts = [];
  const files = [];
  const deadline = Date.now() + 45_000;
  try {
    for (const [index, candidate] of candidateSpecs(spec, min + (max - min) * 0.36, layoutMode).entries()) {
      const draftPath = path.join(dir, `${index}-draft.drawio`);
      const nativePath = path.join(dir, `${index}-native.drawio`);
      const editablePath = path.join(dir, `${index}-editable.drawio`);
      const pngPath = path.join(dir, `${index}-preview.png`);
      files.push(draftPath, nativePath, editablePath, pngPath);
      try {
        const draft = specToDrawio(candidate.spec);
        await writeFile(draftPath, draft);
        const routed = await desktopExport(exe, draftPath, nativePath, 'xml',
          ['-u', '--layout', JSON.stringify(candidate.nativeLayout ?? ROUTING)], deadline);
        const xml = useNativeRoutes(draft, routed.toString('utf8'), !candidate.nativeLayout);
        await writeFile(editablePath, xml);
        const png = await desktopExport(exe, editablePath, pngPath, 'png', ['--theme', 'light', '--size', 'diagram', '-b', '0'], deadline);
        const dimensions = readPngSize(png);
        const accepted = dimensions.aspectRatio >= min && dimensions.aspectRatio <= max;
        attempts.push({ layout: candidate.name, ...dimensions, accepted });
        if (accepted) return { xml, png, ...dimensions, layout: candidate.name, attempts };
      } catch (error) {
        const message = String(error.stderr || error.message).split(/\r?\n/, 1)[0];
        attempts.push({ layout: candidate.name, accepted: false, error: message });
        if (Date.now() >= deadline) break;
      }
    }
    const details = attempts.map(attempt => `${attempt.layout}=${attempt.aspectRatio?.toFixed(2) ?? attempt.error}`).join('，');
    const reason = layoutMode === 'fixed' || [...spec.nodes, ...spec.groups].some(cell => cell.fixed) ? '固定位置约束下' : '';
    const error = new Error(`${reason}没有候选通过实际内容宽高比 ${min}–${max} 的检查（${details}）`);
    error.attempts = attempts;
    throw error;
  } finally {
    for (const file of files) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  }
}
