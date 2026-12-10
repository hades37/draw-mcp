import assert from 'node:assert/strict';
import { test } from 'node:test';
import { suggestLabelAvoidance } from '../src/label-avoidance.mjs';

const rect = (x, y, width, height) => ({ x, y, width, height });
const point = (x, y) => ({ x, y });
const label = (id, x, y, extra = {}) => ({ id, kind: 'edge', label: id, labelBounds: rect(x, y, 40, 16), ...extra });

test('moves labels from group borders into the preceding gap without touching the title', () => {
  const cells = [
    { id: 'upper', kind: 'node', isContainer: true, bounds: rect(20, 20, 420, 178) },
    { id: 'lower', kind: 'node', isContainer: true, bounds: rect(20, 236, 420, 160), headerBounds: rect(20, 236, 420, 38) },
    label('left', 90, 228), label('right', 300, 228),
  ];
  const copy = structuredClone(cells);
  const result = suggestLabelAvoidance(cells);
  assert.deepEqual(cells, copy);
  assert.equal(result.operations.length, 2);
  assert.ok(result.operations.every(op => op.type === 'move_edge_label' && op.dx === 0 && op.dy <= -16 && op.dy >= -22));
  assert.ok(result.issuesBefore.some(issue => issue.kind === 'group_header'));
  assert.deepEqual(result.issuesAfter, []);
  assert.deepEqual(suggestLabelAvoidance(cells), result);
});

test('leaves the label on its own edge, but moves away from a different edge while avoiding node and label bounds', () => {
  const horizontal = [point(0, 58), point(200, 58)];
  const own = label('own', 60, 50, { renderedPath: horizontal });
  assert.deepEqual(suggestLabelAvoidance([own]).operations, []);
  const scene = [own,
    { id: 'other', kind: 'edge', renderedPath: horizontal },
    { id: 'node', kind: 'node', bounds: rect(56, 68, 50, 60), labelBounds: rect(58, 73, 45, 16) },
    label('neighbor', 55, 24),
  ];
  const result = suggestLabelAvoidance(scene);
  assert.equal(result.issuesBefore.filter(issue => issue.kind === 'edge_path').length, 1);
  assert.ok(result.operations.some(op => op.id === 'own' && (op.dx !== 0 || op.dy !== 0)));
  assert.ok(result.operations.every(op => op.id !== 'neighbor'));
  assert.deepEqual(result.issuesAfter, []);
});

test('reports unresolved issues for locked or bounded labels without changing them', () => {
  const obstacle = { id: 'border', kind: 'node', isContainer: true, bounds: rect(0, 100, 400, 120), headerBounds: rect(0, 100, 400, 30) };
  const labels = [label('locked', 42, 94, { locked: true }), label('limited', 142, 94), label('clear', 242, 50)];
  const { operations, issuesBefore, issuesAfter } = suggestLabelAvoidance([obstacle, ...labels], { maxShift: 8 });
  assert.deepEqual(operations, []);
  assert.deepEqual(issuesAfter, issuesBefore);
  assert.ok(issuesAfter.every(issue => issue.id === 'locked' || issue.id === 'limited'));
});

test('resolves a mutual label overlap with a single move in stable ID order', () => {
  const first = label('a', 80, 100), second = label('b', 105, 100);
  const result = suggestLabelAvoidance([second, first]);
  assert.deepEqual(result.issuesBefore, [
    { id: 'a', kind: 'label', obstacleId: 'b' },
    { id: 'b', kind: 'label', obstacleId: 'a' },
  ]);
  assert.deepEqual(result.operations.map(({ id }) => id), ['a']);
  assert.deepEqual(result.issuesAfter, []);
  assert.deepEqual(suggestLabelAvoidance([first, second]), result);
});

test('leaves issues after reaching the 100-operation adapter limit', () => {
  const labels = Array.from({ length: 101 }, (_, i) => label(String(i).padStart(3, '0'), i * 80 + 20, 92));
  const container = { id: 'wide', kind: 'node', isContainer: true, bounds: rect(0, 100, 8200, 120) };
  const result = suggestLabelAvoidance([container, ...labels]);
  assert.equal(result.operations.length, 100);
  assert.deepEqual(result.issuesAfter, [{ id: '100', kind: 'group_boundary', obstacleId: 'wide' }]);
});
