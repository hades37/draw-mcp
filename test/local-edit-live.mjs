import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CDP, listTargets } from '../src/cdp.mjs';
import { DEFAULT_PORT } from '../src/drawio.mjs';
import { openPlannedDocument } from '../src/open-planned.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.resolve(process.argv[2] ?? path.join(root, 'docs', 'artifacts', 'planning', 'payment-architecture.drawio'));
const outputRoot = path.join(root, 'out', 'payment-local-edit');
await mkdir(outputRoot, { recursive: true });
const dir = await mkdtemp(path.join(outputRoot, 'run-'));
const destination = path.join(dir, `payment-architecture-test-${path.basename(dir)}.drawio`);
await copyFile(source, destination);
const originalBytes = await readFile(destination);

const open = await openPlannedDocument({ file: destination });
const file = await realpath(destination);
assert.equal(open.file, file, 'Native open did not verify the test copy');
assert.equal(open.modified, false);
const target = (await listTargets(DEFAULT_PORT)).find(item => item.id === open.targetId);
assert.ok(target?.webSocketDebuggerUrl, 'Missing test document CDP target');
const cdp = await CDP.connect(target.webSocketDebuggerUrl);

const server = spawn(process.execPath, [path.join(root, 'src', 'cli.mjs'), 'mcp'], {
  cwd: root, stdio: ['pipe', 'pipe', 'inherit'],
});
const lines = createInterface({ input: server.stdout });
let nextId = 0;

async function request(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`${params.name || method} timed out`)), 60_000);
    function finish(error, result) {
      clearTimeout(timer);
      lines.off('line', readLine);
      server.off('exit', exited);
      server.off('error', finish);
      if (error) reject(error);
      else resolve(result);
    }
    function exited(code) { finish(new Error(`MCP exited with code ${code}`)); }
    function readLine(line) {
      try {
        const reply = JSON.parse(line);
        if (reply.id !== id) return;
        finish(reply.error && new Error(JSON.stringify(reply.error)), reply.result);
      } catch (error) {
        finish(error);
      }
    }
    lines.on('line', readLine);
    server.once('exit', exited);
    server.once('error', finish);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', error => {
      if (error) finish(error);
    });
  });
}

async function tool(name, args = {}, expectError = false) {
  const reply = await request('tools/call', { name, arguments: args });
  const block = reply.content.find(item => item.type === 'text');
  assert.ok(block, `Missing text for ${name}`);
  assert.equal(Boolean(reply.isError), expectError, `${name}: ${block.text}`);
  return { result: JSON.parse(block.text), content: reply.content };
}

// Independent observer and manual actions, scoped to the verified disposable copy.
async function desktop(action = 'snapshot') {
  const objectGroup = 'local-edit-live';
  try {
    const prototype = await cdp.send('Runtime.evaluate', {
      expression: 'App.prototype', objectGroup,
    }, 3000);
    assert.ok(prototype.result.objectId, 'App prototype was not found');
    const instances = await cdp.send('Runtime.queryObjects', {
      prototypeObjectId: prototype.result.objectId, objectGroup,
    }, 3000);
    const response = await cdp.send('Runtime.callFunctionOn', {
      objectId: instances.objects.objectId,
      functionDeclaration: String(function (expectedFile, action) {
        const app = this.find(candidate => {
          const current = candidate.getCurrentFile?.();
          return current?.fileObject?.path === expectedFile && candidate.editor?.graph?.container?.isConnected;
        });
        if (!app) throw new Error('Native test copy does not match the expected file path');
        const graph = app.editor.graph;
        const model = graph.getModel();
        if (action === 'undo' || action === 'redo') {
          const nativeAction = app.actions.get(action);
          if (!nativeAction?.isEnabled()) throw new Error(`Native ${action} is disabled`);
          nativeAction.funct();
        } else if (action === 'manualMove') {
          graph.moveCells([model.getCell('risk')], 17, 13);
        } else if (action === 'manualBend') {
          const edge = model.getCell('pay-channel');
          const geometry = model.getGeometry(edge).clone();
          if ((geometry.points?.length ?? 0) < 2) throw new Error('Expected two anchor points in the test edge');
          // Move the existing horizontal segment just as a connector-handle drag would.
          for (const point of geometry.points) point.y += 12;
          model.setGeometry(edge, geometry);
        }

        const point = value => value == null ? null : { x: value.x, y: value.y };
        // Renderer recomputation can introduce sub-micropixel floating-point noise.
        const viewPoint = value => value == null ? null : {
          x: Math.round(value.x * 1e6) / 1e6, y: Math.round(value.y * 1e6) / 1e6,
        };
        const geometry = value => value == null ? null : {
          ...point(value), width: value.width, height: value.height,
          relative: Boolean(value.relative), offset: point(value.offset),
          points: value.points?.map(point) ?? null,
          sourcePoint: point(value.sourcePoint), targetPoint: point(value.targetPoint),
          alternateBounds: value.alternateBounds == null ? null : {
            ...point(value.alternateBounds), width: value.alternateBounds.width, height: value.alternateBounds.height,
          },
        };
        const cells = Object.fromEntries(Object.keys(model.cells).sort().map(id => {
          const cell = model.getCell(id);
          const state = graph.getView().getState(cell);
          return [id, {
            style: model.getStyle(cell), geometry: geometry(model.getGeometry(cell)),
            value: typeof cell.value === 'object' && cell.value ? mxUtils.getXml(cell.value) : cell.value,
            parent: cell.parent?.id ?? null, source: cell.source?.id ?? null, target: cell.target?.id ?? null,
            renderedRoute: state?.absolutePoints?.map(viewPoint) ?? null,
            renderedLabel: viewPoint(state?.text?.boundingBox),
          }];
        }));
        return { pageId: app.currentPage?.getId() ?? null, xml: mxUtils.getXml(new mxCodec().encode(model)), cells };
      }),
      arguments: [{ value: file }, { value: action }],
      returnByValue: true,
    }, 5000);
    assert.ok(!response.exceptionDetails, response.exceptionDetails?.exception?.description ?? 'Desktop observer threw');
    assert.ok(response.result.value?.cells, 'Desktop observer returned no cell state');
    return response.result.value;
  } finally {
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup }, 1000).catch(() => {});
  }
}

function compareLabelBatch(before, after, operations) {
  assert.equal(after.pageId, before.pageId, 'Active page switched after local commit');
  assert.deepEqual(Object.keys(after.cells), Object.keys(before.cells), 'Cell IDs changed');
  const byId = new Map(operations.map(op => [op.id, op]));
  for (const [id, original] of Object.entries(before.cells)) {
    const target = after.cells[id];
    const operation = byId.get(id);
    if (!operation) {
      assert.deepEqual(target, original, `Untargeted cell changed: ${id}`);
      continue;
    }
    const { renderedLabel, ...other } = target;
    const { renderedLabel: originalLabel, ...originalOther } = original;
    assert.deepEqual(other, {
      ...originalOther,
      geometry: {
        ...original.geometry,
        x: operation.position ?? original.geometry.x,
        offset: {
          x: (original.geometry.offset?.x ?? 0) + (operation.dx ?? 0),
          y: (original.geometry.offset?.y ?? 0) + (operation.dy ?? 0),
        },
      },
    }, `Label movement changed style, route, or other geometry for ${id}`);
    assert.ok(originalLabel && renderedLabel, `Missing rendered label for ${id}`);
    assert.notDeepEqual(renderedLabel, originalLabel, `Rendered label did not move for ${id}`);
  }
}

try {
  const init = await request('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'local-edit-live', version: '1' },
  });
  assert.equal(init.serverInfo.name, 'drawio-bridge');
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const docs = (await tool('drawio_documents')).result.documents;
  const doc = docs.find(item => item.targetId === open.targetId);
  assert.ok(doc, 'Test copy could not be targeted through MCP');
  assert.equal(doc.file, file);
  assert.ok(doc.pageId && doc.pageName, 'Target must identify the active page');

  const loaded = await desktop();
  assert.equal(loaded.pageId, doc.pageId);
  const oldRoute = loaded.cells['pay-channel'].geometry.points;
  assert.ok(oldRoute?.length >= 2, 'Expected original libavoid bends in the test copy');
  const before = await desktop('manualBend');
  assert.deepEqual(before.cells['pay-channel'].geometry.points, oldRoute.map(point => ({ ...point, y: point.y + 12 })));
  const operations = [
    { type: 'move_edge_label', id: 'gateway-order', dy: -18 },
    { type: 'move_edge_label', id: 'pay-channel', dy: -20, position: -0.1 },
    { type: 'move_edge_label', id: 'channel-callback', dx: 24, dy: -16 },
  ];
  const params = { targetId: doc.targetId, operations };
  await tool('drawio_plan', {
    ...params, operations: [operations[0], { type: 'move_edge_label', id: 'missing-edge-live-test', dy: 17 }],
  }, true);
  assert.deepEqual(await desktop(), before, 'Rejected mixed-validity batch changed the live document');
  const plan = (await tool('drawio_plan', params)).result;
  assert.ok(plan.planId && plan.baseRevision && plan.changes);
  assert.equal(plan.targetId, doc.targetId);
  const previewPath = path.join(dir, 'label-preview.png');
  const preview = await tool('drawio_preview', { planId: plan.planId, output: previewPath });
  const image = preview.content.find(item => item.type === 'image' && item.mimeType === 'image/png');
  assert.ok(image, 'Missing native image/png preview');
  const png = await readFile(previewPath);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual(png, Buffer.from(image.data, 'base64'));
  assert.deepEqual(await desktop(), before, 'Plan or preview changed the live document');

  await tool('drawio_commit', { planId: plan.planId });
  const committed = await desktop();
  compareLabelBatch(before, committed, operations);
  assert.deepEqual((await desktop('undo')).cells, before.cells, 'One native undo did not restore the full label batch');
  assert.equal((await desktop()).xml, before.xml, 'One native undo did not restore the complete model');
  assert.deepEqual((await desktop('redo')).cells, committed.cells, 'One native redo did not reapply the full label batch');

  const stale = (await tool('drawio_plan', params)).result;
  await tool('drawio_preview', { planId: stale.planId });
  const moved = await desktop('manualMove');
  assert.equal(moved.cells.risk.geometry.x, committed.cells.risk.geometry.x + 17);
  assert.equal(moved.cells.risk.geometry.y, committed.cells.risk.geometry.y + 13);
  const conflict = (await tool('drawio_commit', { planId: stale.planId }, true)).result;
  assert.equal(conflict.code, 'DRAWIO_CONFLICT');
  assert.deepEqual(await desktop(), moved, 'Stale commit modified the manually-edited document');
  assert.deepEqual((await desktop('undo')).cells, committed.cells, 'Rejected commit added an undo entry');

  const restored = await desktop();
  const staleAfterUndo = (await tool('drawio_plan', params)).result;
  await tool('drawio_preview', { planId: staleAfterUndo.planId });
  await desktop('manualMove');
  assert.deepEqual(await desktop('undo'), restored, 'Manual edit followed by undo failed to restore the page content');
  const undoConflict = (await tool('drawio_commit', { planId: staleAfterUndo.planId }, true)).result;
  assert.equal(undoConflict.code, 'DRAWIO_CONFLICT', 'An edit followed by undo must still invalidate a plan');
  assert.deepEqual(await desktop(), restored, 'Rejected edit-and-undo plan changed the page');

  assert.deepEqual(await readFile(file), originalBytes, 'In-memory local commit modified the source copy on disk');
  console.log('PASS native local label planning, preview isolation, hand-adjusted bends, exact commit, undo/redo and stale plans including edit-and-undo');
  console.log(`Native test copy and desktop preview: ${dir}`);
} finally {
  server.stdin.end();
  lines.close();
  cdp.close();
}
