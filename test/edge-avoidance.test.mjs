import assert from 'node:assert/strict';
import { test } from 'node:test';
import { suggestEdgeAvoidance } from '../src/edge-avoidance.mjs';

const point = (x, y) => ({ x, y });
const edge = (id, path, points = [], extra = {}) => ({
  id, kind: 'edge', source: id + '-source', target: id + '-target',
  parentOrigin: point(0, 0), geometry: { points }, renderedPath: path, ...extra,
});
const node = (id, x, y, width, height, extra = {}) => ({
  id, kind: 'node', bounds: { x, y, width, height }, ...extra,
});

test('bypasses a crossed nonterminal box and leaves a terminal box alone', () => {
  const path = [point(20, 50), point(240, 50)];
  const cells = [edge('direct', path, [], { source: 'start' }),
    node('start', 0, 35, 30, 30), node('middle', 100, 30, 50, 40)];
  const original = structuredClone(cells);
  const result = suggestEdgeAvoidance(cells);
  assert.deepEqual(cells, original);
  assert.deepEqual(result.issuesBefore.map(issue => [issue.kind, issue.obstacleId]), [['node_crossing', 'middle']]);
  assert.deepEqual(result.issuesAfter, []);
  const [operation] = result.operations;
  assert.equal(operation.type, 'insert_edge_waypoints');
  assert.equal(operation.id, 'direct');
  assert.equal(operation.insertions[0].index, 0);
  assert.ok(operation.insertions[0].points.length >= 2);
});

test('bypasses the long band seam with an insertion between existing parent-local waypoints', () => {
  const cells = [
    node('services', 36, 236, 970, 286, { isContainer: true }),
    node('deps', 36, 560, 970, 162, { isContainer: true }),
    edge('in', [point(150, 500), point(150, 610)]),
    edge('channel', [point(562.8, 371), point(562.8, 560), point(792.2, 560), point(792.2, 625)],
      [point(543, 550), point(772, 550)], { parentOrigin: point(20, 10) }),
  ];
  const result = suggestEdgeAvoidance(cells);
  assert.deepEqual(result.issuesBefore.map(issue => [issue.id, issue.kind, issue.obstacleId]), [['channel', 'group_boundary', 'deps']]);
  assert.equal(result.operations.length, 1);
  const [{ index, points }] = result.operations[0].insertions;
  assert.equal(index, 1);
  assert.ok(points.every(({ x, y }) => x > 543 && x < 772 && y <= 550 && y > 512));
  assert.deepEqual(result.issuesAfter, []);
});

test('only suggests a selected overlapping edge and leaves short shared stems in place', () => {
  const cells = [edge('a', [point(20, 75), point(260, 75)]),
    edge('b', [point(20, 79), point(260, 79)]),
    edge('stem', [point(20, 75), point(39, 75), point(39, 130)])];
  const result = suggestEdgeAvoidance(cells, { edgeIds: ['b'] });
  assert.deepEqual(result.issuesBefore.map(issue => [issue.id, issue.kind, issue.obstacleId]), [['b', 'edge_overlap', 'a']]);
  assert.deepEqual(result.operations.map(operation => operation.id), ['b']);
  assert.deepEqual(result.issuesAfter, []);
});

test('reports locked and unmappable paths as unresolved without rewriting bends', () => {
  const cells = [edge('locked', [point(20, 40), point(250, 40)], [], { locked: true }),
    edge('missing', [point(20, 56), point(250, 56)], [point(100, 100)]),
    node('block', 100, 28, 60, 40)];
  const result = suggestEdgeAvoidance(cells);
  assert.deepEqual(result.operations, []);
  assert.equal(result.issuesBefore.length, 2);
  assert.deepEqual(result.issuesAfter, result.issuesBefore);
});

test('suggests a compensating offset to preserve the visible label of a detoured edge', () => {
  const cells = [
    node('deps', 36, 560, 970, 162, { isContainer: true }),
    edge('channel', [point(563, 371), point(563, 560), point(792, 560), point(792, 625)],
      [point(563, 560), point(792, 560)], {
        labelBounds: { x: 590, y: 534, width: 52, height: 16 },
        geometry: { relative: true, x: 0, y: 0, offset: point(0, -18), points: [point(563, 560), point(792, 560)] },
      }),
  ];
  const result = suggestEdgeAvoidance(cells);
  assert.equal(result.operations.length, 1);
  assert.deepEqual(result.labelCompensations, [{ type: 'move_edge_label', id: 'channel', dx: 0, dy: 12 }]);
});
