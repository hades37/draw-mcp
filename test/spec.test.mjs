import assert from 'node:assert/strict';
import test from 'node:test';
import { specToDrawio } from '../src/spec.mjs';

function position(xml, id) {
  const geometry = xml.match(new RegExp(`<mxCell id="${id}"[^>]*><mxGeometry x="([^"]+)" y="([^"]+)"`));
  assert.ok(geometry, `missing geometry for ${id}`);
  return geometry.slice(1).map(Number);
}

test('a retry cycle has finite, distinct node positions and retains its return edge', () => {
  const xml = specToDrawio({
    nodes: [{ id: 'pay' }, { id: 'retry' }],
    edges: [
      { id: 'failed', from: 'pay', to: 'retry' },
      { id: 'again', from: 'retry', to: 'pay' },
    ],
  });
  const pay = position(xml, 'pay');
  const retry = position(xml, 'retry');
  assert.ok([...pay, ...retry].every(Number.isFinite), 'cycle has non-finite coordinates');
  assert.notDeepEqual(pay, retry);
  assert.match(xml, /<mxCell id="again"[^>]*source="retry" target="pay"/);
});

test('an automatic node can coexist with a fixed position inside a group', () => {
  const xml = specToDrawio({
    layout: { mode: 'flow' },
    groups: [{ id: 'services', x: 30.5, y: 20.25, w: 650, h: 300 }],
    nodes: [
      { id: 'service', group: 'services', x: 210.5, y: 80.75 },
      { id: 'database', group: 'services' },
    ],
    edges: [{ from: 'service', to: 'database' }],
  });
  const group = position(xml, 'services');
  const service = position(xml, 'service');
  assert.deepEqual([group[0] + service[0], group[1] + service[1]], [210.5, 80.75]);
  assert.ok(position(xml, 'database').every(Number.isFinite));
});

test('automatic grid placement avoids the space already occupied by a fixed node', () => {
  const xml = specToDrawio({
    layout: { mode: 'grid', margin: 0 },
    nodes: [{ id: 'automatic' }, { id: 'fixed', x: 0, y: 0 }],
  });
  assert.deepEqual(position(xml, 'fixed'), [0, 0]);
  const [x, y] = position(xml, 'automatic');
  assert.ok(x >= 180 || y >= 60, 'automatic node overlaps the fixed node');
});

test('automatic placement uses the next free slot inside a shallow group', () => {
  const xml = specToDrawio({
    layout: { mode: 'grid' },
    groups: [{ id: 'group', x: 40, y: 40, w: 500, h: 100 }],
    nodes: [{ id: 'automatic', group: 'group' }, { id: 'fixed', group: 'group', x: 40, y: 40 }],
  });
  assert.deepEqual(position(xml, 'fixed'), [0, 0]);
  const [x, y] = position(xml, 'automatic');
  assert.ok(x >= 180 && x + 180 <= 500, 'automatic node must fit beside the fixed node');
  assert.ok(y >= 0 && y + 60 <= 100, 'automatic node must stay inside the group');
});
