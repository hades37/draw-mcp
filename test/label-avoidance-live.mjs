import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CDP, listTargets } from '../src/cdp.mjs';
import { DEFAULT_PORT } from '../src/drawio.mjs';
import { renderLocalPreview } from '../src/local-preview.mjs';
import { openPlannedDocument } from '../src/open-planned.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'docs', 'artifacts', 'planning', 'payment-architecture.drawio');
const outputRoot = path.join(root, 'out', 'payment-label-avoidance');
const seamLabels = ['channel-callback', 'gateway-order', 'gateway-pay', 'pay-channel'];
const bentEdge = 'callback-pay';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

await mkdir(outputRoot, { recursive: true });
const dir = await mkdtemp(path.join(outputRoot, 'run-'));
const scratch = path.join(dir, `payment-architecture-test-${path.basename(dir)}.drawio`);
await copyFile(source, scratch);
const scratchBytes = await readFile(scratch);
const file = await realpath(scratch);
const open = await openPlannedDocument({ file });
assert.equal(open.file, file, 'Desktop must verify the isolated test copy');
const target = (await listTargets(DEFAULT_PORT)).find(item => item.id === open.targetId);
assert.ok(target?.webSocketDebuggerUrl);
const cdp = await CDP.connect(target.webSocketDebuggerUrl);

const server = spawn(process.execPath, [path.join(root, 'src', 'cli.mjs'), 'mcp'], {
  cwd: root, stdio: ['pipe', 'pipe', 'inherit'],
});
const lines = createInterface({ input: server.stdout });
let nextId = 0;

function request(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`${params.name || method} timed out`)), 120_000);
    function finish(error, result) {
      clearTimeout(timer);
      lines.off('line', onLine);
      server.off('exit', onExit);
      server.off('error', finish);
      if (error) reject(error);
      else resolve(result);
    }
    function onExit(code) { finish(new Error(`MCP exited with code ${code}`)); }
    function onLine(line) {
      try {
        const reply = JSON.parse(line);
        if (reply.id === id) finish(reply.error && new Error(JSON.stringify(reply.error)), reply.result);
      } catch (error) {
        finish(error);
      }
    }
    lines.on('line', onLine);
    server.once('exit', onExit);
    server.once('error', finish);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', error => {
      if (error) finish(error);
    });
  });
}

async function tool(name, args = {}) {
  const reply = await request('tools/call', { name, arguments: args });
  const block = reply.content.find(item => item.type === 'text');
  assert.ok(block, `Missing MCP text block for ${name}`);
  assert.ok(!reply.isError, `${name}: ${block.text}`);
  return { result: JSON.parse(block.text), content: reply.content };
}

async function nativeAction(action) {
  const objectGroup = 'label-avoidance-live';
  try {
    const prototype = await cdp.send('Runtime.evaluate', { expression: 'App.prototype', objectGroup }, 3000);
    const apps = await cdp.send('Runtime.queryObjects', { prototypeObjectId: prototype.result.objectId, objectGroup }, 3000);
    const actionResult = await cdp.send('Runtime.callFunctionOn', {
      objectId: apps.objects.objectId,
      functionDeclaration: String(function (file, action, edgeId) {
        const app = this.find(item => item.getCurrentFile?.()?.fileObject?.path === file && item.editor?.graph?.container?.isConnected);
        if (!app) throw new Error('Expected the isolated native test copy');
        if (action === 'undo') {
          const undo = app.actions.get('undo');
          if (!undo?.isEnabled()) throw new Error('Native Undo is disabled');
          undo.funct();
        } else {
          const model = app.editor.graph.getModel();
          const edge = model.getCell(edgeId);
          const route = model.getGeometry(edge).clone();
          if ((route.points?.length ?? 0) < 2) throw new Error('Expected manually adjustable bends');
          // Shift one existing vertical segment as a connector-handle drag would.
          for (const point of route.points) point.x += 5;
          model.setGeometry(edge, route);
        }
        return true;
      }),
      arguments: [{ value: file }, { value: action }, { value: bentEdge }],
      returnByValue: true,
    }, 5000);
    assert.equal(actionResult.result.value, true, actionResult.exceptionDetails?.exception?.description ?? 'Native action failed');
  } finally {
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup }, 1000).catch(() => {});
  }
}

const snap = async () => (await tool('drawio_inspect', { targetId: open.targetId })).result;
const modelFile = async () => (await tool('drawio_pull', { targetId: open.targetId })).result.xml;
const byId = snapshot => new Map(snapshot.cells.map(cell => [cell.id, cell]));

function normalize(cell) {
  // A rebuilt view can differ at floating-point precision. Model geometry stays exact.
  const normalized = value => value && Object.fromEntries(Object.entries(value).map(([key, number]) => [key, Math.round(number * 1e6) / 1e6]));
  return { ...cell, labelBounds: normalized(cell.labelBounds), renderedPath: cell.renderedPath.map(normalized) };
}

function verifySeams(snapshot, duringCollision) {
  const cells = byId(snapshot);
  const seams = ['zone-entry', 'zone-services', 'zone-deps'].flatMap(id => {
    const group = cells.get(id);
    const { x, y, width, height } = group.geometry;
    const header = Number(group.style.match(/(?:^|;)startSize=([\d.]+)/)?.[1]);
    return [y, y + header, y + height].map(lineY => ({ x, right: x + width, y: lineY }));
  });
  for (const id of seamLabels) {
    const label = cells.get(id).labelBounds;
    assert.ok(label, `Expected native label bounds for ${id}`);
    const intersects = seams.some(line => label.x < line.right && label.x + label.width > line.x &&
      label.y < line.y && label.y + label.height > line.y);
    assert.equal(intersects, duringCollision, `${id}: unexpected rendered group seam intersection status`);
  }
}

function verifyCommit(before, after, operations) {
  assert.equal(after.snapshot.pageId, before.snapshot.pageId);
  const beforeCells = byId(before);
  const afterCells = byId(after);
  assert.deepEqual([...afterCells.keys()].sort(), [...beforeCells.keys()].sort());
  const edits = new Map(operations.map(operation => [operation.id, operation]));
  for (const [id, cell] of beforeCells) {
    const a = normalize(cell);
    const b = normalize(afterCells.get(id));
    const change = edits.get(id);
    if (!change) {
      assert.deepEqual(b, a, `Unreported change to ${id}`);
      continue;
    }
    const { labelBounds: previousLabel, ...previous } = a;
    const { labelBounds: newLabel, ...next } = b;
    const { offset, x, ...geometry } = previous.geometry;
    const expectedOffset = change.dx || change.dy ? {
      x: (offset?.x ?? 0) + (change.dx ?? 0), y: (offset?.y ?? 0) + (change.dy ?? 0),
    } : offset;
    assert.deepEqual(next, {
      ...previous,
      geometry: { ...geometry, x: change.position ?? x, offset: expectedOffset },
    }, `Unexpected change to route, style or geometry for ${id}`);
    assert.notDeepEqual(newLabel, previousLabel, `Previewed move did not move ${id} label on canvas`);
  }
}

try {
  const init = await request('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'label-avoidance-live', version: '1' },
  });
  assert.equal(init.serverInfo.name, 'drawio-bridge');
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const original = await snap();
  assert.equal(original.snapshot.file, file);
  const initialBends = byId(original).get(bentEdge).geometry.points;
  assert.ok(initialBends.length >= 2);
  await nativeAction('bend');
  const before = await snap();
  assert.deepEqual(byId(before).get(bentEdge).geometry.points, initialBends.map(point => ({ ...point, x: point.x + 5 })));
  verifySeams(before, true);
  const beforeXml = await modelFile();
  await writeFile(path.join(dir, 'before.png'), (await renderLocalPreview(beforeXml)).png);

  // Exercise the automatic API: no manually authored IDs, offsets or operations.
  const previewPath = path.join(dir, 'after.png');
  const { result: plan, content } = await tool('drawio_preview', { targetId: open.targetId, output: previewPath });
  assert.ok(plan.planId && plan.changes.length);
  assert.equal(plan.targetId, open.targetId);
  assert.deepEqual([...new Set(plan.issuesBefore.map(issue => issue.id))].sort(), seamLabels);
  assert.deepEqual(plan.issuesAfter, []);
  assert.ok(plan.operations.every(operation => operation.type === 'move_edge_label'));
  assert.deepEqual(plan.operations.map(operation => operation.id).sort(), seamLabels);
  const image = content.find(item => item.type === 'image' && item.mimeType === 'image/png');
  const previewBytes = await readFile(previewPath);
  assert.ok(image);
  assert.deepEqual(previewBytes, Buffer.from(image.data, 'base64'));
  assert.equal(previewBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  if (plan.previewSha256) assert.equal(sha256(previewBytes), plan.previewSha256);
  assert.equal(await modelFile(), beforeXml, 'Automatic preview modified the live document');
  assert.deepEqual((await snap()).cells.map(normalize), before.cells.map(normalize));

  const { result: commit } = await tool('drawio_commit', { planId: plan.planId });
  assert.equal(commit.targetId, open.targetId);
  const after = await snap();
  verifyCommit(before, after, plan.operations);
  verifySeams(after, false);
  const afterXml = await modelFile();
  assert.notEqual(afterXml, beforeXml);
  const afterFile = path.join(dir, 'after.drawio');
  await writeFile(afterFile, afterXml);
  assert.deepEqual(await readFile(file), scratchBytes, 'In-memory commit wrote over the test copy on disk');

  await nativeAction('undo');
  assert.equal(await modelFile(), beforeXml, 'One native Undo must restore the entire automatic batch');
  assert.deepEqual((await snap()).cells.map(normalize), before.cells.map(normalize));
  console.log(`PASS automatic label avoidance: ${plan.issuesBefore.length} → ${plan.issuesAfter.length}; ${plan.operations.length} label moves, original route and style preserved, one native Undo`);
  console.log(`Artifacts: ${dir}`);
} finally {
  server.stdin.end();
  lines.close();
  cdp.close();
}
