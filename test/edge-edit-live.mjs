import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CDP, listTargets } from '../src/cdp.mjs';
import { captureLabelScene, commitLocalChanges, inspectLocalDocument, planLocalChanges, readLocalDocument } from '../src/local-editor.mjs';
import { openPlannedDocument } from '../src/open-planned.mjs';

const original = `<mxfile><diagram id="test" name="Nested connector">
  <mxGraphModel><root>
    <mxCell id="0"/><mxCell id="1" parent="0"/>
    <mxCell id="outer" value="Outer" style="group" vertex="1" parent="1">
      <mxGeometry x="100" y="90" width="510" height="320" as="geometry"/>
    </mxCell>
    <mxCell id="inner" value="Inner" style="group" vertex="1" parent="outer">
      <mxGeometry x="70" y="45" width="400" height="230" as="geometry"/>
    </mxCell>
    <mxCell id="source" value="Source" vertex="1" parent="inner">
      <mxGeometry x="30" y="120" width="80" height="40" as="geometry"/>
    </mxCell>
    <mxCell id="target" value="Target" vertex="1" parent="inner">
      <mxGeometry x="290" y="120" width="80" height="40" as="geometry"/>
    </mxCell>
    <mxCell id="edge" value="Payment" edge="1" parent="inner" source="source" target="target"
      style="edgeStyle=orthogonalEdgeStyle;exitX=1;exitY=0.5;entryX=0;entryY=0.5;strokeColor=#4474B0;">
      <mxGeometry x="0.15" relative="1" as="geometry">
        <mxPoint x="4" y="-13" as="offset"/>
        <Array as="points"><mxPoint x="145" y="140"/><mxPoint x="235" y="140"/></Array>
      </mxGeometry>
    </mxCell>
  </root></mxGraphModel>
</diagram></mxfile>`;

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen({ port: 0, host: '127.0.0.1' }, resolve);
  });
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

function modelOnly(cells) {
  return cells.map(({ id, geometry, label, style, source, target, parent }) =>
    ({ id, geometry, label, style, source, target, parent }));
}

const dir = await mkdtemp(path.join(os.tmpdir(), 'drawio-edge-edit-live-'));
const file = path.join(dir, 'nested-test.drawio');
await writeFile(file, original, { flag: 'wx' });
const port = await freePort();
const { targetId } = await openPlannedDocument({ file, port, profile: path.join(dir, 'profile') });
const scope = { targetId, port };
const target = (await listTargets(port)).find(item => item.id === targetId);
const readEdge = data => data.cells.find(cell => cell.id === 'edge');
const near = (a, b) => Math.abs(a - b) < 1e-5;
const before = await captureLabelScene(scope);
const beforeXml = await readLocalDocument(scope);
const edge = readEdge(before);
assert.deepEqual(edge.parentOrigin, { x: 170, y: 135 });
assert.deepEqual(edge.geometry.points, [{ x: 145, y: 140 }, { x: 235, y: 140 }]);
assert.ok(edge.renderedPath.every(p => near(p.y, 275)), 'Original route should be straight across the nested group');

// Index groups intentionally arrive out of order. Every index refers to the original two bends.
const dogleg = [{ x: 170, y: 140 }, { x: 170, y: 103 }, { x: 215, y: 103 }, { x: 215, y: 140 }];
const operation = { type: 'insert_edge_waypoints', id: 'edge', insertions: [
  { index: 2, points: [{ x: 258, y: 140 }] },
  { index: 1, points: dogleg },
  { index: 0, points: [{ x: 129, y: 140 }] },
] };
const expected = [{ x: 129, y: 140 }, edge.geometry.points[0], ...dogleg,
  edge.geometry.points[1], { x: 258, y: 140 }];
const plan = await planLocalChanges({ ...scope, expectedBaseline: before.baseline, operations: [operation] });
assert.deepEqual(plan.changes[0].after.points, expected);
assert.equal(await readLocalDocument(scope), beforeXml, 'Staging must leave live XML unchanged');

// Open the detached preview beside the scratch original. The original is never changed by preview.
const previewFile = path.join(dir, 'nested-preview.drawio');
await writeFile(previewFile, plan.xml, { flag: 'wx' });
const preview = await openPlannedDocument({ file: previewFile, port, profile: path.join(dir, 'profile') });
assert.notEqual(preview.targetId, targetId);
const previewEdge = readEdge(await inspectLocalDocument({ port, targetId: preview.targetId }));
assert.deepEqual(previewEdge.geometry.points, expected);
assert.deepEqual(previewEdge.geometry.offset, edge.geometry.offset);
assert.equal(previewEdge.style, edge.style);
assert.ok(previewEdge.renderedPath.some(p => near(p.y, 238)), 'Native preview should render the nested detour at page y=238');

const invalid = structuredClone(operation);
invalid.insertions[0].index = 3;
await assert.rejects(planLocalChanges({ ...scope, operations: [invalid] }), /超出原折点范围/);
invalid.insertions[0].index = 1;
await assert.rejects(planLocalChanges({ ...scope, operations: [invalid] }), /互异/);
assert.equal(await readLocalDocument(scope), beforeXml);

const commit = await commitLocalChanges({ port, baseline: plan.baseline, operations: [operation] });
assert.equal(commit.applied, true);
const after = await inspectLocalDocument(scope);
const applied = readEdge(after);
assert.deepEqual(applied.geometry, { ...edge.geometry, points: expected });
assert.equal(applied.style, edge.style);
assert.ok(applied.renderedPath.some(p => near(p.y, 238)), 'Live connector should render the same nested detour');
assert.equal(await readFile(file, 'utf8'), original, 'Commit must not silently write the scratch file');
assert.deepEqual(modelOnly(after.cells.filter(cell => cell.id !== 'edge')),
  modelOnly(before.cells.filter(cell => cell.id !== 'edge')));

const cdp = await CDP.connect(target.webSocketDebuggerUrl);
try {
  const prototype = await cdp.send('Runtime.evaluate', { expression: 'App.prototype' });
  const apps = await cdp.send('Runtime.queryObjects', { prototypeObjectId: prototype.result.objectId });
  const undo = await cdp.send('Runtime.callFunctionOn', {
    objectId: apps.objects.objectId,
    functionDeclaration: String(function (expectedTitle) {
      const app = this.find(item => item.getCurrentFile?.()?.getTitle() === expectedTitle
        && item.editor?.graph?.container?.isConnected);
      if (!app) return false;
      app.editor.undoManager.undo();
      return true;
    }),
    arguments: [{ value: path.basename(file) }],
    returnByValue: true,
  });
  assert.equal(undo.result?.value, true, undo.exceptionDetails?.text);
} finally {
  cdp.close();
}
assert.deepEqual(modelOnly((await inspectLocalDocument(scope)).cells), modelOnly(before.cells));
await assert.rejects(planLocalChanges({ ...scope, expectedBaseline: before.baseline, operations: [operation] }),
  { code: 'DRAWIO_CONFLICT' });
console.log('PASS nested parent-origin projection, insertion at original 0/1/2, native preview and commit, original points and styles preserved, one Undo, stale capture rejection');
