// draw.io 控制层：启动、离线导出、在线编辑与截图。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { listTargets, connectToApp, ensureEditor, sleep } from './cdp.mjs';

export const DEFAULT_EXE = process.env.DRAWIO_EXE || 'E:\\App\\draw\\draw.io\\draw.io.exe';
export const DEFAULT_PORT = Number(process.env.DRAWIO_CDP_PORT || 9333);

export function resolveExe(exe) {
  const p = exe || DEFAULT_EXE;
  if (!fs.existsSync(p)) throw new Error(`找不到 draw.io 可执行文件: ${p}（用 --exe 或 DRAWIO_EXE 指定）`);
  return p;
}

function run(exe, args, { timeout = 180000, capture = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      windowsHide: true,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`命令超时（${timeout}ms）: ${exe} ${args.join(' ')}`));
    }, timeout);
    child.stdout?.on('data', (d) => (stdout += d));
    child.stderr?.on('data', (d) => (stderr += d));
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`无法启动 draw.io: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** 启动带远程调试端口的 draw.io 实例。 */
export async function launchApp({ exe, port = DEFAULT_PORT, file, profile, waitMs = 45000 } = {}) {
  const exePath = resolveExe(exe);
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', () => reject(new Error(`调试端口 ${port} 已被占用`)));
    probe.listen(port, '127.0.0.1', () => probe.close(resolve));
  });
  const args = ['--remote-debugging-port=' + port, '--remote-debugging-address=127.0.0.1'];
  args.push('--user-data-dir=' + path.resolve(profile || path.join(process.env.LOCALAPPDATA || '.', 'drawio-mcp-bridge')));
  if (file) {
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
    args.push(abs);
  }
  const child = spawn(exePath, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();

  const deadline = Date.now() + waitMs;
  let lastErr;
  while (Date.now() < deadline) {
    await sleep(400);
    try {
      const targets = await listTargets(port);
      if (targets.some((t) => t.type === 'page')) {
        return { exe: exePath, port, pid: child.pid, targets };
      }
    } catch (e) { lastErr = e; }
  }
  throw new Error(
    `等待 CDP 端口 ${port} 超时${lastErr ? `（${lastErr.message}）` : ''}。` +
      '如果已经有 draw.io 在运行且不是用 --remote-debugging-port 启动的，先完全退出再重试。',
  );
}

/** 离线导出：调用 draw.io 自带的 CLI 导出器。 */
export async function exportFile({
  exe,
  input,
  output,
  format = 'png',
  scale,
  border,
  allPages = false,
  pageIndex,
  crop = false,
  transparent = false,
  timeout = 180000,
} = {}) {
  const exePath = resolveExe(exe);
  if (!input) throw new Error('缺少 --input');
  const inAbs = path.resolve(input);
  if (!fs.existsSync(inAbs)) throw new Error(`输入文件不存在: ${inAbs}`);
  const outAbs = path.resolve(output || inAbs.replace(/\.[^.]+$/, '') + '.' + format);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const args = ['--export', '--format', format, '--output', outAbs];
  if (scale) args.push('--scale', String(scale));
  if (border !== undefined && border !== null) args.push('--border', String(border));
  if (allPages) args.push('--all-pages');
  if (pageIndex !== undefined && pageIndex !== null) args.push('--page-index', String(pageIndex));
  if (crop) args.push('--crop');
  if (transparent) args.push('--transparent');
  args.push(inAbs);

  const { code, stdout, stderr } = await run(exePath, args, { timeout });
  if (code !== 0) {
    throw new Error(`draw.io 导出失败（exit ${code}）\n${stdout}\n${stderr}`.trim());
  }
  if (!fs.existsSync(outAbs)) {
    throw new Error(`draw.io 返回成功但未生成文件: ${outAbs}\n${stdout}\n${stderr}`.trim());
  }
  return { output: outAbs, bytes: fs.statSync(outAbs).size, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** 连接已运行实例（含控制钩子）。 */
export async function attach({ port = DEFAULT_PORT, reload = false } = {}) {
  const { cdp, target } = await connectToApp(port);
  try {
    const state = await ensureEditor(cdp, { reload });
    return { cdp, target, ...state, port };
  } catch (error) {
    cdp.close();
    throw error;
  }
}

const STATUS_EXPR = `(() => {
  try {
    const ui = window.__drawioUi;
    if (!ui) return { attached: false };
    const graph = ui.editor && ui.editor.graph;
    const root = graph && graph.getModel().getRoot();
    const layer = root && root.children && root.children[0];
    let file = null;
    try {
      const f = ui.getCurrentFile && ui.getCurrentFile();
      if (f) file = { title: f.getTitle ? f.getTitle() : null, modified: f.isModified ? f.isModified() : null };
    } catch (e) {}
    return {
      attached: true,
      cells: layer && layer.children ? layer.children.length : 0,
      file,
      pages: ui.pages ? ui.pages.length : null,
      size: graph ? { width: graph.container.clientWidth, height: graph.container.clientHeight } : null,
    };
  } catch (e) { return { attached: false, error: String(e) }; }
})()`;

export async function status({ port = DEFAULT_PORT } = {}) {
  const { cdp, target, reloaded } = await attach({ port, reload: false });
  try {
    const info = await cdp.evaluate(STATUS_EXPR);
    return { ...info, target: target.url, targetId: target.id, reloaded };
  } finally {
    cdp.close();
  }
}

export async function applyXml({ port = DEFAULT_PORT, xml }) {
  if (!xml || typeof xml !== 'string') throw new Error('applyXml 需要 XML 字符串');
  const { cdp } = await attach({ port });
  try {
    const res = await cdp.evaluate(
      `(() => { const ui = window.__drawioUi; if (!ui) throw new Error('未捕获 EditorUi');` +
        `ui.setFileData(${JSON.stringify(xml)});` +
        `try { ui.editor.graph.refresh(); } catch (e) {}` +
        `return 'ok'; })()`,
    );
    await sleep(250);
    return { applied: res === 'ok' };
  } finally {
    cdp.close();
  }
}

export async function pullXml({ port = DEFAULT_PORT } = {}) {
  const { cdp } = await attach({ port });
  try {
    const xml = await cdp.evaluate(`(() => { const ui = window.__drawioUi; if (!ui) throw new Error('未捕获 EditorUi'); return ui.getFileData(true); })()`);
    if (typeof xml !== 'string' || !xml.includes('<mxfile')) throw new Error('读取当前图失败，返回值不是 mxfile XML');
    return xml;
  } finally {
    cdp.close();
  }
}

export async function inspectCanvas({ port = DEFAULT_PORT } = {}) {
  const { cdp } = await attach({ port });
  try {
    return await cdp.evaluate(`(() => {
      const g = window.__drawioUi.editor.graph, m = g.getModel();
      return Object.values(m.cells).filter(c => m.isVertex(c) || m.isEdge(c)).map(c => ({
        id: c.id, kind: m.isEdge(c) ? 'edge' : 'node', label: String(g.convertValueToString(c) || ''),
        source: c.source?.id || null, target: c.target?.id || null,
        geometry: c.geometry ? {x:c.geometry.x,y:c.geometry.y,width:c.geometry.width,height:c.geometry.height} : null,
        style: c.style || '', parent: c.parent?.id || null
      }));
    })()`);
  } finally { cdp.close(); }
}

export async function editCanvas({ port = DEFAULT_PORT, operations } = {}) {
  if (!Array.isArray(operations) || !operations.length) throw new Error('operations 必须是非空数组');
  const { cdp } = await attach({ port });
  try {
    return await cdp.evaluate(`(${function(ops) {
      const graph = window.__drawioUi.editor.graph, model = graph.getModel(), parent = graph.getDefaultParent();
      const known = new Map(Object.values(model.cells).map(c => [c.id, { parent: c.parent?.id, source: c.source?.id, target: c.target?.id, geometry: !!c.geometry, vertex: model.isVertex(c) }]));
      for (const op of ops) {
        if (!op || !['add_node','add_edge','update','remove'].includes(op.type)) throw new Error('不支持的操作类型');
        if (typeof op.id !== 'string' || !op.id.trim()) throw new Error('每个操作都需要非空字符串 id');
        if (['add_node','add_edge'].includes(op.type)) {
          if (known.has(op.id)) throw new Error('图元 id 已存在: ' + op.id);
          if (op.type === 'add_edge' && (!known.get(op.source)?.vertex || !known.get(op.target)?.vertex)) throw new Error('连线端点不存在或不是节点');
          known.set(op.id, {parent:parent.id, source:op.source, target:op.target, geometry:true, vertex:op.type === 'add_node'});
        } else if (!known.has(op.id) || op.id === '0' || op.id === '1') throw new Error('图元不存在或不可修改: ' + op.id);
        if (op.type === 'update' && ['x','y','width','height'].some(k => op[k] !== undefined) && !known.get(op.id).geometry) throw new Error('该图元没有位置属性: ' + op.id);
        if (op.type === 'remove') {
          const removed = new Set([op.id]);
          let changed = true;
          while (changed) {
            changed = false;
            for (const [id, c] of known) if (!removed.has(id) && (removed.has(c.parent) || removed.has(c.source) || removed.has(c.target))) { removed.add(id); changed = true; }
          }
          for (const id of removed) known.delete(id);
        }
        for (const key of ['x','y','width','height']) if (op[key] !== undefined && (typeof op[key] !== 'number' || !Number.isFinite(op[key]))) throw new Error(key + ' 必须是有限数字');
      }
      model.beginUpdate();
      try {
        for (const op of ops) {
          if (op.type === 'add_node') graph.insertVertex(parent, op.id, op.label || '', op.x ?? 40, op.y ?? 40, op.width ?? 160, op.height ?? 60, op.style || 'rounded=1;whiteSpace=wrap;html=1;');
          else if (op.type === 'add_edge') graph.insertEdge(parent, op.id, op.label || '', model.getCell(op.source), model.getCell(op.target), op.style || 'edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;');
          else if (op.type === 'remove') graph.removeCells([model.getCell(op.id)], true);
          else {
            const cell = model.getCell(op.id);
            if (op.label !== undefined) model.setValue(cell, String(op.label));
            if (op.style !== undefined) model.setStyle(cell, String(op.style));
            if (['x','y','width','height'].some(k => op[k] !== undefined)) {
              if (!cell.geometry) throw new Error('该图元没有位置属性: ' + op.id);
              const geo = cell.geometry.clone();
              for (const k of ['x','y','width','height']) if (op[k] !== undefined) geo[k] = op[k];
              model.setGeometry(cell, geo);
            }
          }
        }
      } finally { model.endUpdate(); }
      return {applied: ops.length, ids: ops.map(op => op.id)};
    }.toString()})(${JSON.stringify(operations)})`);
  } finally { cdp.close(); }
}

export async function screenshot({ port = DEFAULT_PORT, output }) {
  const { cdp } = await attach({ port });
  try {
    await cdp.send('Page.enable');
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const data = shot?.data;
    if (!data) throw new Error('截图失败：没有返回图像数据');
    const outAbs = path.resolve(output || `drawio-${Date.now()}.png`);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, Buffer.from(data, 'base64'));
    return { output: outAbs, bytes: fs.statSync(outAbs).size };
  } finally {
    cdp.close();
  }
}
