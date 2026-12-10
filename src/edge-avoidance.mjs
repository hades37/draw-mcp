const EPSILON = 0.01;
const WAYPOINT_TOLERANCE = 2;
const NODE_INSET = 2;
const GROUP_CLEARANCE = 8;
const EDGE_CLEARANCE = 7;
const MIN_PARALLEL_LENGTH = 50;
const MAX_OPERATIONS = 8;
const SHIFTS = [12, 16, 20, 24, 28, 32, 40, 48, 56, 64, 72];

function point(value) {
  return value && Number.isFinite(value.x) && Number.isFinite(value.y);
}

function rect(value) {
  return point(value) && Number.isFinite(value.width) && Number.isFinite(value.height) && value.width > 0 && value.height > 0;
}

function segment(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  return { a, b, dx, dy, length, axis: Math.abs(dy) < EPSILON ? 'x' : Math.abs(dx) < EPSILON ? 'y' : null };
}

function segments(path) {
  const result = [];
  let start = 0;
  for (let index = 1; index < path.length; index++) {
    if (!point(path[index - 1]) || !point(path[index])) continue;
    const line = segment(path[index - 1], path[index]);
    if (line.length > EPSILON) result.push({ ...line, index: index - 1, start });
    start += line.length;
  }
  return result;
}

function corners({ x, y, width, height }) {
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }, { x, y }];
}

function groupSegments(cell) {
  if (Array.isArray(cell.groupBoundary) && cell.groupBoundary.length) {
    return Array.isArray(cell.groupBoundary[0]) ? cell.groupBoundary.filter(([a, b]) => point(a) && point(b)).map(([a, b]) => segment(a, b))
      : segments(cell.groupBoundary);
  }
  return rect(cell.bounds) ? segments(corners(cell.bounds)) : [];
}

function clipBox(line, box, margin) {
  let from = 0, to = 1;
  for (const [axis, size, delta] of [['x', 'width', line.dx], ['y', 'height', line.dy]]) {
    const low = box[axis] - margin, high = box[axis] + box[size] + margin;
    if (high <= low) return null;
    if (Math.abs(delta) < EPSILON) {
      if (line.a[axis] <= low || line.a[axis] >= high) return null;
      continue;
    }
    const u = (low - line.a[axis]) / delta, v = (high - line.a[axis]) / delta;
    from = Math.max(from, Math.min(u, v));
    to = Math.min(to, Math.max(u, v));
    if (to <= from) return null;
  }
  return { from: from * line.length, to: to * line.length };
}

function parallel(line, other, clearance) {
  if (!line.axis || other.axis !== line.axis) return null;
  const axis = line.axis, normal = axis === 'x' ? 'y' : 'x';
  if (Math.abs(line.a[normal] - other.a[normal]) > clearance) return null;
  const commonStart = Math.max(Math.min(line.a[axis], line.b[axis]), Math.min(other.a[axis], other.b[axis]));
  const commonEnd = Math.min(Math.max(line.a[axis], line.b[axis]), Math.max(other.a[axis], other.b[axis]));
  if (commonEnd - commonStart < MIN_PARALLEL_LENGTH) return null;
  return { from: Math.min(Math.abs(commonStart - line.a[axis]), Math.abs(commonEnd - line.a[axis])),
    to: Math.max(Math.abs(commonStart - line.a[axis]), Math.abs(commonEnd - line.a[axis])) };
}

function hazards(edge, scene, path = scene.paths.get(edge.id)) {
  const hits = [];
  const nonterminal = scene.nodes.filter(node => node.id !== edge.source && node.id !== edge.target);
  for (const line of path) {
    function add(kind, obstacleId, interval) {
      if (interval) hits.push({ kind, obstacleId, line, ...interval });
    }
    for (const node of nonterminal) add('node_crossing', node.id, clipBox(line, node.bounds, -NODE_INSET));
    for (const boundary of scene.boundaries) add('group_boundary', boundary.id, parallel(line, boundary.line, GROUP_CLEARANCE));
    for (const [id, otherPath] of scene.paths) {
      if (id === edge.id) continue;
      for (const other of otherPath) add('edge_overlap', id, parallel(line, other, EDGE_CLEARANCE));
    }
  }
  return hits;
}

function describe(edge, hits) {
  return hits.map(hit => ({ id: edge.id, kind: hit.kind, obstacleId: hit.obstacleId,
    segmentIndex: hit.line.index, length: Math.round((hit.to - hit.from) * 100) / 100 }));
}

function waypointPositions(edge, path) {
  const origin = edge.parentOrigin;
  const points = edge.geometry?.points;
  if (!point(origin) || !Array.isArray(points) || !points.every(point)) return null;
  const positions = [];
  for (const waypoint of points) {
    const x = waypoint.x + origin.x, y = waypoint.y + origin.y;
    const close = [];
    for (const line of path) {
      const projection = ((x - line.a.x) * line.dx + (y - line.a.y) * line.dy) / line.length ** 2;
      const t = Math.max(0, Math.min(1, projection));
      const distance = Math.hypot(x - line.a.x - t * line.dx, y - line.a.y - t * line.dy);
      if (distance <= WAYPOINT_TOLERANCE) close.push({ distance, position: line.start + t * line.length });
    }
    close.sort((a, b) => a.distance - b.distance || a.position - b.position);
    const nearest = close[0];
    if (!nearest || close.some(other => Math.abs(other.position - nearest.position) > WAYPOINT_TOLERANCE)) return null;
    if (nearest.position < (positions.at(-1) ?? 0) - EPSILON) return null;
    positions.push(nearest.position);
  }
  return positions;
}

function issueKey({ kind, obstacleId }) {
  return JSON.stringify([kind, obstacleId]);
}

function problemLengths(hits) {
  const totals = new Map();
  for (const hit of hits) {
    const key = issueKey(hit);
    totals.set(key, (totals.get(key) ?? 0) + hit.to - hit.from);
  }
  return totals;
}

function pointAt(line, distance) {
  return { x: line.a.x + line.dx * distance / line.length, y: line.a.y + line.dy * distance / line.length };
}

function labelAnchor(path, geometry) {
  const length = path.reduce((total, line) => total + line.length, 0);
  const along = Math.max(0, Math.min(1, ((geometry.x ?? 0) + 1) / 2));
  const distance = length * along;
  const line = path.find(item => distance <= item.start + item.length) ?? path.at(-1);
  if (!line) return null;
  const anchor = pointAt(line, distance - line.start);
  const normal = geometry.y ?? 0;
  return { x: anchor.x + normal * line.dy / line.length, y: anchor.y - normal * line.dx / line.length };
}

function compensateLabel(edge, before, after) {
  if (!rect(edge.labelBounds) || edge.geometry?.relative !== true || !before.every(line => line.axis) ||
      !after.every(line => line.axis) || /(?:^|;)curved=1(?:;|$)/.test(edge.style ?? '')) return null;
  const original = labelAnchor(before, edge.geometry);
  const updated = labelAnchor(after, edge.geometry);
  if (!point(original) || !point(updated)) return null;
  const dx = Math.round((original.x - updated.x) * 100) / 100;
  const dy = Math.round((original.y - updated.y) * 100) / 100;
  return dx || dy ? { type: 'move_edge_label', id: edge.id, dx, dy } : null;
}

function waypointIndex(positions, start, end) {
  if (positions.some(position => position >= start - EPSILON && position <= end + EPSILON)) return -1;
  return positions.filter(position => position < start).length;
}

function tryDetour(edge, scene, hits) {
  if (!edge.renderedPath.every(point) || /(?:^|;)curved=1(?:;|$)/.test(edge.style ?? '')) return null;
  const path = scene.paths.get(edge.id);
  const positions = waypointPositions(edge, path);
  if (!positions) return null;
  const lengths = problemLengths(hits);
  const obstacles = scene.nodes.filter(node => node.id !== edge.source && node.id !== edge.target);
  const labels = scene.labels.filter(cell => cell.id !== edge.id);
  const linesWithIssues = new Map();
  for (const hit of hits) {
    if (!hit.line.axis) continue;
    const hitAlong = linesWithIssues.get(hit.line) ?? [];
    hitAlong.push(hit);
    linesWithIssues.set(hit.line, hitAlong);
  }
  for (const [line, lineHits] of linesWithIssues) {
    const min = Math.min(...lineHits.map(hit => hit.from));
    const max = Math.max(...lineHits.map(hit => hit.to));
    // Short lead-ins preserve the original direction into each native bend or terminal.
    for (const stem of [12, 20]) {
      const from = Math.max(stem, min - 12), to = Math.min(line.length - stem, max + 12);
      if (to - from < 20) continue;
      const index = waypointIndex(positions, line.start + from, line.start + to);
      if (index < 0) continue;
      const start = pointAt(line, from), end = pointAt(line, to);
      const normal = line.axis === 'x' ? 'y' : 'x';
      for (const distance of SHIFTS) {
        for (const delta of [-distance, distance]) {
          const shifted = [start, { ...start, [normal]: start[normal] + delta },
            { ...end, [normal]: end[normal] + delta }, end];
          const added = segments(shifted);
          if (added.some(part => obstacles.some(node => clipBox(part, node.bounds, 4)) ||
            labels.some(label => clipBox(part, label.labelBounds, 3)))) continue;
          const trial = [...edge.renderedPath.slice(0, line.index + 1), ...shifted, ...edge.renderedPath.slice(line.index + 1)];
          const trialPath = segments(trial);
          const trialLengths = problemLengths(hazards(edge, scene, trialPath));
          if (trialLengths.size >= lengths.size || [...trialLengths].some(([key, size]) => size > (lengths.get(key) ?? 0) + EPSILON)) continue;
          const local = shifted.map(({ x, y }) => ({ x: Math.round((x - edge.parentOrigin.x) * 100) / 100,
            y: Math.round((y - edge.parentOrigin.y) * 100) / 100 }));
          return { insertion: { index, points: local }, trialPath };
        }
      }
    }
  }
  return null;
}

export function suggestEdgeAvoidance(cells, { edgeIds } = {}) {
  if (!Array.isArray(cells)) throw new Error('连线避让需要当前页面的图元数组');
  if (edgeIds !== undefined && (!Array.isArray(edgeIds) || edgeIds.some(id => typeof id !== 'string' || !id))) {
    throw new Error('edgeIds 必须是连线 ID 数组');
  }
  const edges = cells.filter(cell => cell.kind === 'edge').sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const selected = edgeIds === undefined ? edges : edges.filter(edge => edgeIds.includes(edge.id));
  const scene = {
    nodes: cells.filter(cell => cell.kind === 'node' && !cell.isContainer && rect(cell.bounds)),
    boundaries: cells.filter(cell => cell.isContainer).flatMap(cell => groupSegments(cell).map(line => ({ id: cell.id, line }))),
    labels: cells.filter(cell => rect(cell.labelBounds)),
    paths: new Map(edges.map(edge => [edge.id, segments(edge.renderedPath ?? [])])),
  };
  const allIssues = () => selected.flatMap(edge => describe(edge, hazards(edge, scene)));
  const issuesBefore = allIssues();
  const initiallyBad = new Set(issuesBefore.map(issue => issue.id));
  const operations = [];
  const labelCompensations = [];
  for (const edge of selected) {
    if (operations.length >= MAX_OPERATIONS) break;
    if (edge.locked || !initiallyBad.has(edge.id)) continue;
    const hits = hazards(edge, scene);
    if (!hits.length) continue;
    const result = tryDetour(edge, scene, hits);
    if (!result) continue;
    const compensation = compensateLabel(edge, scene.paths.get(edge.id), result.trialPath);
    if (compensation) labelCompensations.push(compensation);
    scene.paths.set(edge.id, result.trialPath);
    operations.push({ type: 'insert_edge_waypoints', id: edge.id, insertions: [result.insertion] });
  }
  const issuesAfter = allIssues();
  return { operations, labelCompensations, issuesBefore, issuesAfter,
    unresolvedEdgeCount: new Set(issuesAfter.map(issue => issue.id)).size };
}
