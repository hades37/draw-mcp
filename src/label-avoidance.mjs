const DEFAULTS = {
  maxShift: 56,
  step: 2,
  borderClearance: 8,
  headerClearance: 4,
  edgeClearance: 4,
  labelClearance: 4,
  nodeClearance: 4,
};
const MAX_OPERATIONS = 100;

function option(options, key, min, max) {
  const value = options[key] ?? DEFAULTS[key];
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`标签避让参数 ${key} 必须介于 ${min} 和 ${max}`);
  return value;
}

function validPoint(value) {
  return value != null && Number.isFinite(value.x) && Number.isFinite(value.y);
}

function validRect(value) {
  return validPoint(value) && Number.isFinite(value.width) && Number.isFinite(value.height) && value.width > 0 && value.height > 0;
}

function inflate(rect, margin) {
  return { x: rect.x - margin, y: rect.y - margin,
    width: rect.width + margin * 2, height: rect.height + margin * 2 };
}

function intersects(a, b) {
  return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;
}

function lineBounds(a, b) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

// Clip the finite segment against each axis interval of the obstacle rectangle.
function lineIntersects(a, b, rect) {
  let start = 0, end = 1;
  for (const [axis, size] of [['x', 'width'], ['y', 'height']]) {
    const delta = b[axis] - a[axis];
    const min = rect[axis], max = min + rect[size];
    if (delta === 0) {
      if (a[axis] < min || a[axis] > max) return false;
      continue;
    }
    const u = (min - a[axis]) / delta, v = (max - a[axis]) / delta;
    start = Math.max(start, Math.min(u, v));
    end = Math.min(end, Math.max(u, v));
    if (start > end) return false;
  }
  return true;
}

function segmentPairs(points = []) {
  const pairs = [];
  for (let i = 1; i < points.length; i++) {
    if (validPoint(points[i - 1]) && validPoint(points[i])) pairs.push([points[i - 1], points[i]]);
  }
  return pairs;
}

function borderPairs(cell) {
  if (Array.isArray(cell.groupBoundary) && cell.groupBoundary.length) {
    const supplied = cell.groupBoundary;
    return Array.isArray(supplied[0]) ? supplied : segmentPairs(supplied);
  }
  if (!validRect(cell.bounds)) return [];
  const { x, y, width, height } = cell.bounds;
  return segmentPairs([{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }, { x, y }]);
}

function fixedObstacles(cells, settings) {
  const obstacles = [];
  function addRegion(cell, kind, rect, clearance) {
    if (validRect(rect)) obstacles.push({ id: cell.id, kind, bounds: inflate(rect, clearance) });
  }
  function addSegments(cell, kind, segments, clearance) {
    for (const [a, b] of segments) {
      if (!validPoint(a) || !validPoint(b)) continue;
      obstacles.push({ id: cell.id, kind, bounds: inflate(lineBounds(a, b), clearance), line: [a, b], clearance });
    }
  }
  for (const cell of cells) {
    if (cell.kind === 'edge') {
      addSegments(cell, 'edge_path', segmentPairs(cell.renderedPath ?? []), settings.edgeClearance);
    } else if (cell.isContainer) {
      addSegments(cell, 'group_boundary', borderPairs(cell), settings.borderClearance);
      addRegion(cell, 'group_header', cell.headerBounds, settings.headerClearance);
    } else if (cell.kind === 'node') {
      addRegion(cell, 'node', cell.bounds, settings.nodeClearance);
    }
  }
  return obstacles;
}

function overlapsObstacle(rect, obstacle) {
  if (!intersects(rect, obstacle.bounds)) return false;
  return !obstacle.line || lineIntersects(...obstacle.line, inflate(rect, obstacle.clearance));
}

function offsets(maxShift, step) {
  const items = [];
  const count = Math.floor(maxShift / step);
  for (let ix = -count; ix <= count; ix++) {
    for (let iy = -count; iy <= count; iy++) {
      const dx = ix * step, dy = iy * step;
      const distance = Math.hypot(dx, dy);
      if (distance > 0 && distance <= maxShift) items.push({ dx, dy, distance });
    }
  }
  return items.sort((a, b) => a.distance - b.distance || Math.abs(a.dx) - Math.abs(b.dx) || a.dy - b.dy || a.dx - b.dx);
}

export function suggestLabelAvoidance(cells, options = {}) {
  if (!Array.isArray(cells)) throw new Error('标签避让需要当前页面的图元数组');
  const settings = Object.fromEntries(Object.keys(DEFAULTS).map(key => [key,
    key === 'maxShift' ? option(options, key, 0, 96) : key === 'step' ? option(options, key, 1, 16) : option(options, key, 0, 24)]));
  // Keep the automatic move order stable regardless of graph traversal order.
  const edgeLabels = cells.filter(cell => cell.kind === 'edge' && validRect(cell.labelBounds))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const labels = new Map(cells.filter(cell => validRect(cell.labelBounds)).map(cell => [cell.id, { ...cell.labelBounds }]));
  const obstacles = fixedObstacles(cells, settings);

  function nearby(id, searchArea) {
    const candidates = obstacles.filter(obstacle => obstacle.id !== id && intersects(searchArea, obstacle.bounds));
    for (const [otherId, labelBox] of labels) {
      if (id === otherId) continue;
      const bounds = inflate(labelBox, settings.labelClearance);
      if (intersects(searchArea, bounds)) candidates.push({ id: otherId, kind: 'label', bounds });
    }
    return candidates;
  }

  function issues() {
    const findings = [];
    for (const { id } of edgeLabels) {
      const rect = labels.get(id);
      const seen = new Map();
      for (const obstacle of nearby(id, rect)) {
        if (!overlapsObstacle(rect, obstacle)) continue;
        const kinds = seen.get(obstacle.id) ?? new Set();
        if (!kinds.has(obstacle.kind)) findings.push({ id, kind: obstacle.kind, obstacleId: obstacle.id });
        kinds.add(obstacle.kind);
        seen.set(obstacle.id, kinds);
      }
    }
    return findings;
  }

  const issuesBefore = issues();
  const colliding = new Set(issuesBefore.map(issue => issue.id));
  const moves = colliding.size ? offsets(settings.maxShift, settings.step) : [];
  const operations = [];
  for (const cell of edgeLabels) {
    if (operations.length === MAX_OPERATIONS) break;
    if (cell.locked || !colliding.has(cell.id)) continue;
    const original = labels.get(cell.id);
    const candidates = nearby(cell.id, inflate(original, settings.maxShift));
    if (!candidates.some(obstacle => overlapsObstacle(original, obstacle))) continue;
    for (const { dx, dy } of moves) {
      const shifted = { ...original, x: original.x + dx, y: original.y + dy };
      if (candidates.some(obstacle => overlapsObstacle(shifted, obstacle))) continue;
      labels.set(cell.id, shifted);
      operations.push({ type: 'move_edge_label', id: cell.id, dx, dy });
      break;
    }
  }

  const issuesAfter = issues();
  return { operations, issuesBefore, issuesAfter, unresolvedLabelCount: new Set(issuesAfter.map(issue => issue.id)).size };
}
