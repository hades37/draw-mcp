import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CDP, listTargets } from './cdp.mjs';
import { DEFAULT_PORT, resolveExe } from './drawio.mjs';

const TIMEOUT_MS = 5000;

function asError(detail) {
  const error = new Error(detail.error);
  if (detail.code) error.code = detail.code;
  if (detail.details) error.details = detail.details;
  return error;
}

async function controlledTargets({ port = DEFAULT_PORT, exe } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效的 draw.io 调试端口');
  const bin = await realpath(resolveExe(exe));
  const editorUrl = pathToFileURL(path.join(
    path.dirname(bin), 'resources', 'app.asar', 'drawio', 'src', 'main', 'webapp', 'index.html',
  )).href;
  const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
  return (await listTargets(port)).filter(target => {
    if (target.type !== 'page' || !target.id || !target.webSocketDebuggerUrl) return false;
    try {
      const editor = new URL(target.url);
      editor.search = '';
      editor.hash = '';
      const socket = new URL(target.webSocketDebuggerUrl);
      return pathKey(editor.href) === pathKey(editorUrl)
        && socket.protocol === 'ws:' && socket.hostname === '127.0.0.1'
        && Number(socket.port) === port && socket.pathname === '/devtools/page/' + target.id;
    } catch {
      return false;
    }
  });
}

/** Runs synchronously in the selected native renderer. */
function runEditor(action, request) {
  function fail(error, code, details) {
    return { ok: false, error, code, details };
  }

  const app = this.find(item => item.editor?.graph?.container?.isConnected && item.getCurrentFile?.());
  const requiresBaseline = action === 'commit' || request.expectedToken !== undefined;
  if (!app) return fail('目标窗口尚未载入可编辑文档', requiresBaseline ? 'DRAWIO_CONFLICT' : 'DRAWIO_DOCUMENT_NOT_FOUND');
  const file = app.getCurrentFile();
  const page = app.currentPage;
  const graph = app.editor.graph;
  const model = graph.getModel();
  const filePath = file.fileObject?.path ?? null;
  const title = file.getTitle?.() ?? null;
  const snapshot = {
    targetId: request.targetId,
    file: filePath,
    title,
    pageId: page?.getId() ?? null,
    pageName: page?.getName() ?? null,
    modified: Boolean(file.isModified?.()),
    editable: Boolean(file.isEditable?.()),
  };

  const point = value => value ? { x: value.x, y: value.y } : null;
  function geometry(value) {
    if (!value) return null;
    return {
      x: value.x, y: value.y, width: value.width, height: value.height,
      relative: Boolean(value.relative),
      offset: point(value.offset),
      points: value.points?.map(point) ?? [],
      sourcePoint: point(value.sourcePoint), targetPoint: point(value.targetPoint),
    };
  }

  if (action === 'describe') return { ok: true, value: snapshot };
  if (action === 'read') return { ok: true, value: app.getFileData(true) };

  function inspectCells() {
    const view = graph.getView();
    const scale = view.scale;
    const toPage = p => p ? { x: p.x / scale - view.translate.x, y: p.y / scale - view.translate.y } : null;
    const rectToPage = rect => rect ? { ...toPage(rect), width: rect.width / scale, height: rect.height / scale } : null;
    function getHeaderBounds(cell, state) {
      if (!state || !graph.isSwimlane(cell)) return null;
      const { x: left, y: top, width: right, height: bottom } = graph.getActualStartSize(cell);
      const thickness = Math.max(left, top, right, bottom);
      if (!Number.isFinite(thickness) || thickness <= 0) return null;
      const width = left > 0 || right > 0 ? Math.min(state.width, thickness * scale) : state.width;
      const height = top > 0 || bottom > 0 ? Math.min(state.height, thickness * scale) : state.height;
      const rect = new mxRectangle(state.x + (right > 0 ? state.width - width : 0),
        state.y + (bottom > 0 ? state.height - height : 0), width, height);
      const rotation = Number(state.style.rotation ?? 0);
      const rendered = rotation ? mxUtils.getBoundingBox(rect, rotation,
        new mxPoint(state.x + state.width / 2, state.y + state.height / 2)) : rect;
      return rectToPage(rendered);
    }
    return Object.values(model.cells ?? {}).filter(cell => model.isVertex(cell) || model.isEdge(cell)).map(cell => {
      const state = view.getState(cell);
      const isVertex = model.isVertex(cell);
      const isContainer = isVertex && (graph.isSwimlane(cell) || graph.isContainer(cell)
        || cell.children?.some(child => model.isVertex(child) && !child.geometry?.relative));
      return {
        id: cell.id,
        kind: isVertex ? 'node' : 'edge',
        label: graph.convertValueToString(cell),
        style: cell.style ?? '',
        parent: cell.parent?.id ?? null,
        source: cell.source?.id ?? null,
        target: cell.target?.id ?? null,
        geometry: geometry(cell.geometry),
        // The native view adds this origin to stored waypoints before applying zoom and translation.
        parentOrigin: !isVertex && state ? point(state.origin) : null,
        bounds: isVertex ? rectToPage(state?.shape?.boundingBox ?? state) : null,
        isContainer: Boolean(isContainer),
        headerBounds: getHeaderBounds(cell, state),
        locked: Boolean(graph.isCellLocked(cell)),
        renderedPath: state?.absolutePoints?.map(toPage) ?? [],
        labelBounds: rectToPage(state?.text?.boundingBox),
      };
    });
  }

  if (action === 'inspect') return { ok: true, value: { snapshot, cells: inspectCells() } };

  const conflictCode = requiresBaseline ? 'DRAWIO_CONFLICT' : undefined;
  if (action !== 'capture' && (!snapshot.editable || !graph.isEnabled())) {
    return fail('当前画布处于只读状态或正在进行其他交互，请返回可编辑页面后重新规划', conflictCode, { snapshot });
  }
  if (graph.isEditing()) return fail('当前有正在输入的文字，请先结束编辑再重新规划', conflictCode, { snapshot });
  if (!page || !snapshot.pageId) return fail('当前文档没有可定位的 draw.io 页面', conflictCode, { snapshot });

  const key = '__drawioLocalEditsV1';
  if (!app[key]) Object.defineProperty(app, key, { value: { baselines: new Map(), models: new WeakMap() } });
  const { baselines, models } = app[key];
  let observed = models.get(model);
  if (!observed) {
    observed = { revision: 0 };
    model.addListener(mxEvent.CHANGE, () => { observed.revision += 1; });
    models.set(model, observed);
  }

  function capture() {
    const xml = app.editor.getGraphXml();
    // dx/dy reflect viewport size, rather than diagram content.
    const comparable = xml.cloneNode(true);
    comparable.removeAttribute('dx');
    comparable.removeAttribute('dy');
    const fingerprint = [app.fileNode, page.node]
      .map(node => node ? mxUtils.getXml(node.cloneNode(false)) : '');
    fingerprint.push(mxUtils.getXml(comparable));
    return { xml, fingerprint: JSON.stringify(fingerprint) };
  }

  function normalize(value) {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map(name => [name, normalize(value[name])]));
    }
    return value;
  }

  function labelText(value) {
    if (!value || typeof value !== 'object') return String(value ?? '');
    const language = Graph.translateDiagram && Graph.diagramLanguage ? 'label_' + Graph.diagramLanguage : null;
    return (language && value.hasAttribute(language) ? value.getAttribute(language) : value.getAttribute('label')) ?? '';
  }

  function setText(cell, previous, label) {
    const cleaned = Graph.zapGremlins(label);
    if (!previous || typeof previous !== 'object') return cleaned;
    if (graph.isReplacePlaceholders?.(cell) && previous.hasAttribute('placeholder')) {
      throw new Error('图元 ' + cell.id + ' 的标签由占位变量生成，请直接编辑变量');
    }
    const copy = previous.cloneNode(true);
    const language = Graph.translateDiagram && Graph.diagramLanguage ? 'label_' + Graph.diagramLanguage : null;
    copy.setAttribute(language && copy.hasAttribute(language) ? language : 'label', cleaned);
    return copy;
  }

  function patchStyle(previous, patch) {
    const entries = Object.entries(patch);
    const names = new Set(entries.map(([name]) => name));
    const tokens = (previous ?? '').split(';').filter(token => token && !names.has(token.split('=', 1)[0]));
    for (const [name, value] of entries) if (value !== null) tokens.push(name + '=' + value);
    return tokens.length ? tokens.join(';') + ';' : null;
  }

  function insertWaypoints(cell, geometry, insertions) {
    if (!model.isEdge(cell)) throw new Error('insert_edge_waypoints 需要连线 ID：' + cell.id);
    const existing = geometry.points ?? [];
    const groups = new Map();
    for (const { index, points } of insertions) {
      if (index > existing.length) throw new Error('折点插入位置超出原折点范围：' + cell.id);
      groups.set(index, points.map(({ x, y }) => new mxPoint(x, y)));
    }
    const result = [];
    for (let index = 0; index <= existing.length; index += 1) {
      if (groups.has(index)) result.push(...groups.get(index));
      if (index < existing.length) result.push(existing[index]);
    }
    return result;
  }

  function prepare(operations) {
    const staged = new Map();
    const changes = [];
    for (const op of operations) {
      const cell = model.getCell(op.id);
      if (!cell || (!model.isVertex(cell) && !model.isEdge(cell))) {
        throw new Error('页面中没有可编辑的图元：' + op.id);
      }
      if (graph.isCellLocked(cell)) throw new Error('图元已锁定：' + op.id);
      let item = staged.get(op.id);
      if (!item) {
        item = { cell, current: {} };
        staged.set(op.id, item);
      }
      const has = field => Object.hasOwn(item.current, field);
      const old = field => has(field) ? item.current[field] : cell[field];
      let previous, next;
      if (op.type === 'set_label') {
        previous = labelText(old('value'));
        item.current.value = setText(cell, old('value'), op.label);
        next = labelText(item.current.value);
      } else if (op.type === 'set_style') {
        previous = old('style') ?? '';
        item.current.style = patchStyle(previous, op.style);
        next = item.current.style ?? '';
      } else {
        const oldGeometry = old('geometry');
        if (!oldGeometry) throw new Error('图元没有 mxGeometry：' + op.id);
        const copy = oldGeometry.clone();
        if (op.type === 'move_node') {
          if (!model.isVertex(cell) || copy.relative) throw new Error('move_node 需要有绝对父容器坐标的节点：' + op.id);
          previous = { x: copy.x, y: copy.y };
          if (op.x !== undefined) copy.x = op.x;
          if (op.y !== undefined) copy.y = op.y;
          next = { x: copy.x, y: copy.y };
        } else if (op.type === 'insert_edge_waypoints') {
          previous = { points: (copy.points ?? []).map(point) };
          copy.points = insertWaypoints(cell, copy, op.insertions);
          next = { points: copy.points.map(point) };
        } else {
          if (!model.isEdge(cell)) throw new Error('move_edge_label 需要连线 ID：' + op.id);
          const dx = op.dx ?? 0, dy = op.dy ?? 0;
          const x = (copy.offset?.x ?? 0) + dx, y = (copy.offset?.y ?? 0) + dy;
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('连线标签偏移超出范围：' + op.id);
          if (op.position !== undefined && !copy.relative) throw new Error('该连线未使用归一化标签位置：' + op.id);
          previous = { offset: point(copy.offset), position: copy.relative ? copy.x : null };
          if (dx || dy) copy.offset = new mxPoint(x, y);
          if (op.position !== undefined) copy.x = op.position;
          next = { offset: point(copy.offset), position: copy.relative ? copy.x : null };
        }
        item.current.geometry = copy;
      }
      changes.push({ type: op.type, id: op.id, before: previous, after: next });
    }
    return { staged, changes };
  }

  function pagePreview(xml, staged = new Map()) {
    const doc = mxUtils.createXmlDocument();
    const mxfile = app.fileNode?.tagName === 'mxfile' ? doc.importNode(app.fileNode, false) : doc.createElement('mxfile');
    mxfile.setAttribute('pages', '1');
    const pageCopy = doc.importNode(page.node, false);
    const copy = doc.importNode(xml, true);
    const cells = new Map();
    for (const node of copy.getElementsByTagName('mxCell')) {
      if (node.parentNode === copy.firstElementChild) cells.set(node.getAttribute('id'), node);
      else if (node.parentNode.parentNode === copy.firstElementChild) cells.set(node.parentNode.getAttribute('id'), node);
    }
    for (const [id, item] of staged) {
      const cell = cells.get(id);
      if (!cell) throw new Error('预览页找不到图元：' + id);
      const next = item.current;
      if (Object.hasOwn(next, 'value')) {
        if (typeof next.value === 'object') {
          const wrapper = cell.parentNode;
          for (const attribute of next.value.attributes) wrapper.setAttribute(attribute.name, attribute.value);
        } else {
          cell.setAttribute('value', next.value);
        }
      }
      if (Object.hasOwn(next, 'style')) {
        if (next.style === null) cell.removeAttribute('style');
        else cell.setAttribute('style', next.style);
      }
      if (Object.hasOwn(next, 'geometry')) {
        const before = [...cell.children].find(node => node.tagName === 'mxGeometry');
        const after = new mxCodec(doc).encode(next.geometry);
        after.setAttribute('as', 'geometry');
        if (before) cell.replaceChild(after, before);
        else cell.appendChild(after);
      }
    }
    pageCopy.appendChild(copy);
    mxfile.appendChild(pageCopy);
    doc.appendChild(mxfile);
    return mxUtils.getXml(mxfile);
  }

  const current = capture();
  function remember(kind, input) {
    baselines.set(request.token, {
      kind, file, page, model, filePath, title, pageId: snapshot.pageId, pageName: snapshot.pageName,
      fingerprint: current.fingerprint, revision: observed.revision, input,
    });
    if (baselines.size > 32) baselines.delete(baselines.keys().next().value);
    return { targetId: request.targetId, token: request.token };
  }
  function validateBaseline(base) {
    if (!base || base.file !== file || base.filePath !== filePath || base.title !== title) {
      return fail('原计划对应的文档会话已变化，请读取当前文档后重新规划', 'DRAWIO_CONFLICT', { snapshot });
    }
    if (base.page !== page || base.pageId !== snapshot.pageId || base.pageName !== snapshot.pageName) {
      return fail('当前页和规划时不同，请在目标页重新规划', 'DRAWIO_CONFLICT', { snapshot });
    }
    if (base.model !== model || base.revision !== observed.revision || base.fingerprint !== current.fingerprint) {
      return fail('规划后画布已修改，请重新读取、预览和规划', 'DRAWIO_CONFLICT', { snapshot });
    }
    return null;
  }

  if (action === 'capture') {
    const cells = inspectCells();
    const xml = pagePreview(current.xml);
    return { ok: true, value: { baseline: remember('capture'), snapshot, cells, xml } };
  }

  const input = JSON.stringify(normalize(request.operations));
  if (action === 'plan') {
    if (request.expectedToken !== undefined) {
      const expected = baselines.get(request.expectedToken);
      const conflict = validateBaseline(expected?.kind === 'capture' ? expected : null);
      if (conflict) return conflict;
    }
    const { staged, changes } = prepare(request.operations);
    const xml = pagePreview(current.xml, staged);
    return { ok: true, value: { baseline: remember('plan', input), snapshot, changes, xml } };
  }

  const base = baselines.get(request.token);
  const conflict = validateBaseline(base);
  if (conflict) return conflict;
  if (base.input !== input) return fail('提交操作与已预览计划不同，请重新规划', 'DRAWIO_PLAN_MISMATCH');

  const { staged, changes } = prepare(request.operations);
  model.beginUpdate();
  try {
    for (const { cell, current: next } of staged.values()) {
      if (Object.hasOwn(next, 'value') && labelText(cell.value) !== labelText(next.value)) model.setValue(cell, next.value);
      if (Object.hasOwn(next, 'style') && (cell.style || null) !== next.style) model.setStyle(cell, next.style);
      if (Object.hasOwn(next, 'geometry') && !cell.geometry.equals(next.geometry)) model.setGeometry(cell, next.geometry);
    }
  } finally {
    model.endUpdate();
  }
  baselines.delete(request.token);
  return { ok: true, value: { applied: true, count: changes.length, snapshot: { ...snapshot, modified: Boolean(file.isModified?.()) }, changes } };
}

async function invoke(target, action, request = {}) {
  const cdp = await CDP.connect(target.webSocketDebuggerUrl, TIMEOUT_MS);
  try {
    const prototype = await cdp.send('Runtime.evaluate', {
      expression: 'typeof App === "function" ? App.prototype : null',
      objectGroup: 'drawio-local-editor',
    }, TIMEOUT_MS);
    if (!prototype.result?.objectId) throw asError({
      error: '目标窗口还未载入 draw.io',
      code: action === 'commit' || request.expectedToken !== undefined ? 'DRAWIO_CONFLICT' : 'DRAWIO_DOCUMENT_NOT_FOUND',
    });
    const instances = await cdp.send('Runtime.queryObjects', {
      prototypeObjectId: prototype.result.objectId,
      objectGroup: 'drawio-local-editor',
    }, TIMEOUT_MS);
    const response = await cdp.send('Runtime.callFunctionOn', {
      objectId: instances.objects.objectId,
      functionDeclaration: runEditor.toString(),
      arguments: [{ value: action }, { value: { ...request, targetId: target.id } }],
      returnByValue: true,
    }, TIMEOUT_MS);
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description?.split('\n', 1)[0] || 'draw.io 文档操作失败');
    }
    const payload = response.result?.value;
    if (!payload?.ok) throw asError(payload ?? { error: 'draw.io 没有返回文档操作结果' });
    return payload.value;
  } finally {
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'drawio-local-editor' }, TIMEOUT_MS).catch(() => {});
    cdp.close();
  }
}

function validateOperations(operations) {
  if (!Array.isArray(operations) || !operations.length || operations.length > 100) {
    throw new Error('operations 必须包含 1–100 个局部操作');
  }
  const waypointEdges = new Set();
  for (const op of operations) {
    if (!op || typeof op.id !== 'string' || !op.id.length) throw new Error('局部操作需要图元 ID');
    const types = {
      move_edge_label: ['dx', 'dy', 'position'], move_node: ['x', 'y'],
      set_label: ['label'], set_style: ['style'], insert_edge_waypoints: ['insertions'],
    };
    const fields = Object.hasOwn(types, op.type) ? types[op.type] : null;
    if (!fields || Object.keys(op).some(name => !['type', 'id', ...fields].includes(name))) {
      throw new Error('未知的局部操作类型或参数：' + op.type);
    }
    if (op.type === 'insert_edge_waypoints') {
      if (waypointEdges.has(op.id)) throw new Error('同一连线的折点插入需合并为一个操作：' + op.id);
      waypointEdges.add(op.id);
      validateWaypointInsertions(op);
    } else if (op.type === 'set_label') {
      if (typeof op.label !== 'string') throw new Error('label 必须是文字');
    } else if (op.type === 'set_style') {
      if (!op.style || typeof op.style !== 'object' || Array.isArray(op.style) || !Object.keys(op.style).length) {
        throw new Error('style 必须是含属性的样式对象');
      }
      for (const [name, value] of Object.entries(op.style)) {
        if (!/^[A-Za-z][\w-]*$/.test(name) || (value !== null && (typeof value !== 'string' || /[;\r\n]/.test(value)))) {
          throw new Error('样式键或属性值无效：' + name);
        }
      }
    } else if (!fields.some(name => op[name] !== undefined) || fields.some(name => op[name] !== undefined && !Number.isFinite(op[name]))) {
      throw new Error('坐标或偏移必须是有效数字：' + op.id);
    } else if (op.position !== undefined && Math.abs(op.position) > 1) {
      throw new Error('标签沿边位置 position 必须在 −1 至 1 之间');
    }
  }
}

function validateWaypointInsertions({ id, insertions }) {
  if (!Array.isArray(insertions) || !insertions.length || insertions.length > 32) {
    throw new Error('每条连线需要 1–32 组折点插入：' + id);
  }
  const indices = new Set();
  let count = 0;
  for (const item of insertions) {
    if (!item || Object.keys(item).some(key => key !== 'index' && key !== 'points')
      || !Number.isSafeInteger(item.index) || item.index < 0 || indices.has(item.index)) {
      throw new Error('折点插入位置必须是非负且互异的原始索引：' + id);
    }
    indices.add(item.index);
    if (!Array.isArray(item.points) || !item.points.length) throw new Error('每组折点至少需要一个坐标：' + id);
    count += item.points.length;
    if (count > 64) throw new Error('一次最多为每条连线插入 64 个折点：' + id);
    for (const p of item.points) {
      if (!p || Object.keys(p).some(key => key !== 'x' && key !== 'y') || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
        throw new Error('折点必须提供有效的父容器局部坐标 x 和 y：' + id);
      }
    }
  }
}

async function select({ targetId, port, exe }, conflict = false) {
  let target;
  if (typeof targetId === 'string' && targetId) {
    const targets = await controlledTargets({ port, exe }).catch(error => {
      if (conflict) throw asError({ error: '规划后受控窗口连接已断开，请重新读取文档', code: 'DRAWIO_CONFLICT' });
      throw error;
    });
    target = targets.find(item => item.id === targetId);
  }
  if (!target) throw asError({
    error: '找不到指定的受控 draw.io 窗口，请重新选择目标',
    code: conflict ? 'DRAWIO_CONFLICT' : 'DRAWIO_DOCUMENT_NOT_FOUND',
  });
  return target;
}

export async function listLocalDocuments(options = {}) {
  const targets = await controlledTargets(options);
  const results = await Promise.allSettled(targets.map(target => invoke(target, 'describe')));
  return results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
}

export async function inspectLocalDocument(options = {}) {
  return await invoke(await select(options), 'inspect');
}

export async function readLocalDocument(options = {}) {
  return await invoke(await select(options), 'read');
}

export async function captureLabelScene(options = {}) {
  return await invoke(await select(options), 'capture', { token: randomUUID() });
}

export async function planLocalChanges({ operations, expectedBaseline, ...options } = {}) {
  validateOperations(operations);
  if (expectedBaseline !== undefined && (typeof expectedBaseline?.token !== 'string' || expectedBaseline.targetId !== options.targetId)) {
    throw asError({ error: '标签检查的画布版本与目标窗口不匹配，请重新读取文档', code: 'DRAWIO_CONFLICT' });
  }
  const target = await select(options, expectedBaseline !== undefined);
  return await invoke(target, 'plan', { operations, token: randomUUID(), expectedToken: expectedBaseline?.token });
}

export async function commitLocalChanges({ baseline, operations, ...options } = {}) {
  if (typeof baseline?.token !== 'string') throw asError({ error: '缺少有效的画布版本', code: 'DRAWIO_CONFLICT' });
  validateOperations(operations);
  const target = await select({ ...options, targetId: baseline.targetId }, true);
  return await invoke(target, 'commit', { operations, token: baseline.token });
}
