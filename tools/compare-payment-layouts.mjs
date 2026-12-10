import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveExe } from '../src/drawio.mjs';
import { specToDrawio } from '../src/spec.mjs';

const drawio = resolveExe();
const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const outputDir = path.join(root, 'out', 'payment-layouts');
const layout = {
  elk: [{ layout: 'elkLayered', config: { 'elk.direction': 'RIGHT' } }],
  libavoid: [{ layout: 'orthogonalEdge', config: { shapeBufferDistance: 16, idealNudgingDistance: 14 } }],
};

function attrs(text = '') {
  return Object.fromEntries([...text.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
}

// These fixtures and the uncompressed desktop export each contain a single mxGraphModel.
function readModel(xml) {
  assert.equal([...xml.matchAll(/<mxGraphModel\b/g)].length, 1);
  const vertices = new Map();
  const edges = new Map();
  for (const [, cellText, children = ''] of xml.matchAll(/<mxCell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/mxCell>)/g)) {
    const cell = attrs(cellText);
    const geo = attrs(children.match(/<mxGeometry\b([^>]*)>/)?.[1]);
    if (cell.vertex === '1') {
      const rectangle = ['x', 'y', 'width', 'height'].map(key => Number(geo[key] ?? 0));
      assert.ok(rectangle.every(Number.isFinite), 'Invalid coordinates for ' + cell.id);
      vertices.set(cell.id, { parent: cell.parent, rectangle });
    }
    if (cell.edge === '1') {
      const points = children.match(/<Array\b\s+as="points"[^>]*>([\s\S]*?)<\/Array>/)?.[1] ?? '';
      const route = [...points.matchAll(/<mxPoint\b([^>]*)\/>/g)].map(([, text]) => {
        const point = attrs(text);
        return [Number(point.x ?? 0), Number(point.y ?? 0)];
      });
      assert.ok(route.flat().every(Number.isFinite), 'Invalid route for ' + cell.id);
      const style = Object.fromEntries((cell.style ?? '').split(';').filter(token => token.includes('=')).map(token => token.split('=')));
      const routing = ['edgeStyle', 'orthogonal', 'noEdgeStyle', 'rounded', 'curved', 'entryX', 'entryY', 'entryDx', 'entryDy', 'exitX', 'exitY', 'exitDx', 'exitDy'];
      const anchors = routing.map(key => style[key] ?? null);
      edges.set(cell.id, { parent: cell.parent, source: cell.source, target: cell.target, route, anchors });
    }
  }
  return { vertices, edges };
}

function worldPosition(vertices, id) {
  const { parent, rectangle: [x, y] } = vertices.get(id);
  if (!vertices.has(parent)) return [x, y];
  const [px, py] = worldPosition(vertices, parent);
  return [x + px, y + py];
}

function measure(base, variant) {
  assert.deepEqual([...variant.vertices.keys()].sort(), [...base.vertices.keys()].sort(), 'Vertex IDs changed');
  assert.deepEqual([...variant.edges.keys()].sort(), [...base.edges.keys()].sort(), 'Edge IDs changed');
  const movedVertices = [];
  const resizedVertices = [];
  const movedBy = {};
  for (const [id, item] of variant.vertices) {
    const before = base.vertices.get(id);
    assert.equal(item.parent, before.parent, 'Vertex parent changed for ' + id);
    const [x, y] = worldPosition(variant.vertices, id);
    const [bx, by] = worldPosition(base.vertices, id);
    if (x !== bx || y !== by) {
      movedVertices.push(id);
      movedBy[id] = [x - bx, y - by];
    }
    if (item.rectangle[2] !== before.rectangle[2] || item.rectangle[3] !== before.rectangle[3]) resizedVertices.push(id);
  }
  const edgesWithWaypoints = [];
  const geometryChanged = [];
  const routingStyleChanged = [];
  for (const [id, edge] of variant.edges) {
    const before = base.edges.get(id);
    assert.equal(edge.source, before.source, 'Edge source changed for ' + id);
    assert.equal(edge.target, before.target, 'Edge target changed for ' + id);
    if (edge.route.length) edgesWithWaypoints.push(id);
    if (JSON.stringify(edge.route) !== JSON.stringify(before.route)) geometryChanged.push(id);
    if (JSON.stringify(edge.anchors) !== JSON.stringify(before.anchors)) routingStyleChanged.push(id);
  }
  return {
    movedVertices, movedBy, resizedVertices, edgesWithWaypoints, geometryChanged, routingStyleChanged,
    numberOfWaypoints: [...variant.edges.values()].reduce((count, edge) => count + edge.route.length, 0),
  };
}

function graphicalCell(svg, id) {
  const start = svg.indexOf('<g data-cell-id="' + id + '"');
  assert.notEqual(start, -1, 'Missing rendered cell ' + id);
  const next = svg.indexOf('<g data-cell-id="', start + 1);
  return svg.slice(start, next === -1 ? undefined : next);
}

// Measure the actual straight SVG segments for the deliberately obstructed edges.
// The fixture uses square corners. It excludes arrowheads and stroke widths.
function renderedCrossing(svg, edge, obstacle) {
  const graph = graphicalCell(svg, edge);
  const pathText = [...graph.matchAll(/<path\b([^>]*)\/>/g)]
    .map(([, text]) => attrs(text))
    .find(item => item['pointer-events'] === 'stroke');
  assert.ok(pathText, 'Missing rendered connector ' + edge);
  const pointTokens = [...pathText.d.matchAll(/[ML] (-?[\d.]+) (-?[\d.]+)/g)];
  assert.ok(/^M [-\d.]+ [-\d.]+(?: L [-\d.]+ [-\d.]+)+$/.test(pathText.d),
    'Expected straight SVG segments for ' + edge);
  const points = pointTokens.map(([, x, y]) => [Number(x), Number(y)]);
  const rect = attrs(graphicalCell(svg, obstacle).match(/<rect\b([^>]*)\/>/)?.[1]);
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map(key => Number(rect[key]));
  assert.ok([x, y, width, height].every(Number.isFinite), 'Missing rendered node bounds for ' + obstacle);
  const intersects = points.slice(1).some(([bx, by], index) => {
    const [ax, ay] = points[index];
    assert.ok(ax === bx || ay === by, 'Expected orthogonal SVG segment for ' + edge);
    if (ay === by) return y < ay && ay < y + height && Math.max(ax, bx) > x && Math.min(ax, bx) < x + width;
    return x < ax && ax < x + width && Math.max(ay, by) > y && Math.min(ay, by) < y + height;
  });
  return { edge, obstacle, path: pathText.d, rectangle: { x, y, width, height }, intersects };
}

async function exportWithDesktop(input, output, format, options = []) {
  const args = ['--disable-update', '-x', '-f', format, '-o', output, ...options, input];
  const { stdout } = await run(drawio, args, { windowsHide: true, timeout: 30_000, encoding: 'utf8' });
  assert.ok(stdout.includes(' -> ') && stdout.includes(output), 'Desktop export did not report requested output ' + output);
  assert.ok((await fs.stat(output)).size > 0, 'Desktop export was empty: ' + output);
}

async function compare(fixtureName) {
  const spec = JSON.parse(await fs.readFile(path.join(root, 'examples', fixtureName + '.json'), 'utf8'));
  const xml = specToDrawio(spec);
  const base = readModel(xml);
  assert.equal(base.vertices.size, spec.nodes.length + (spec.groups?.length ?? 0));
  assert.equal(base.edges.size, spec.edges.length);
  const baseline = path.join(outputDir, fixtureName + '-baseline.drawio');
  await fs.writeFile(baseline, xml);
  const results = {};
  for (const variant of ['baseline', 'elk', 'libavoid']) {
    const stem = path.join(outputDir, fixtureName + '-' + variant);
    const editable = stem + '.drawio';
    const preview = stem + '.png';
    if (variant !== 'baseline') {
      await exportWithDesktop(baseline, editable, 'xml', ['-u', '--layout', JSON.stringify(layout[variant])]);
    }
    const stats = measure(base, readModel(await fs.readFile(editable, 'utf8')));
    if (variant === 'elk') assert.ok(stats.movedVertices.length, 'ELK did not move any vertices');
    if (variant === 'libavoid') {
      assert.equal(stats.movedVertices.length, 0, 'libavoid unexpectedly moved shapes');
      assert.equal(stats.resizedVertices.length, 0, 'libavoid unexpectedly resized shapes');
      assert.ok(stats.geometryChanged.length, 'libavoid did not change any edge waypoints');
    }
    await exportWithDesktop(editable, preview, 'png', ['--theme', 'light', '-s', '1.25', '-b', '24']);
    const png = await fs.readFile(preview);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Desktop export was not PNG');
    results[variant] = {
      ...stats,
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
      pngBytes: png.length,
      pngSha256: createHash('sha256').update(png).digest('hex'),
    };
    if (fixtureName === 'payment-architecture' && variant !== 'elk') {
      const vector = stem + '.svg';
      await exportWithDesktop(editable, vector, 'svg', ['--theme', 'light']);
      const svg = await fs.readFile(vector, 'utf8');
      const crossings = [renderedCrossing(svg, 'pay-channel', 'risk'), renderedCrossing(svg, 'pay-mq', 'callback')];
      for (const crossing of crossings) {
        assert.equal(crossing.intersects, variant === 'baseline', JSON.stringify(crossing));
      }
      results[variant].renderedCrossings = crossings;
    }
    console.log(fixtureName, variant, results[variant].width + 'x' + results[variant].height,
      'moved vertices:', stats.movedVertices.length,
      'edges with changed waypoints:', stats.geometryChanged.length);
  }
  return { vertices: base.vertices.size, edges: base.edges.size, results };
}

async function probeElkPin() {
  const input = path.join(outputDir, 'elk-pin-probe-baseline.drawio');
  const output = path.join(outputDir, 'elk-pin-probe-elk.drawio');
  const xml = specToDrawio({
    nodes: [
      { id: 'free1', label: 'Free 1', x: 40, y: 40 },
      { id: 'anchor', label: 'Anchor', x: 450, y: 220, style: 'movable=0;' },
      { id: 'free2', label: 'Free 2', x: 850, y: 40 },
    ],
    edges: [
      { id: 'into-anchor', from: 'free1', to: 'anchor' },
      { id: 'out-of-anchor', from: 'anchor', to: 'free2' },
    ],
  });
  await fs.writeFile(input, xml);
  const config = [{ layout: 'elkLayered', config: { 'elk.direction': 'RIGHT', respectFixedPosition: true } }];
  await exportWithDesktop(input, output, 'xml', ['-u', '--layout', JSON.stringify(config)]);
  const position = model => worldPosition(readModel(model).vertices, 'anchor');
  const before = position(xml);
  const after = position(await fs.readFile(output, 'utf8'));
  return { config, style: 'movable=0', before, after, moved: before[0] !== after[0] || before[1] !== after[1] };
}

const paymentFixtures = ['payment-flow', 'payment-architecture'];

async function checkCompactDiagrams({ render }) {
  if (render) await fs.mkdir(outputDir, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(tmpdir(), 'drawio-aspect-'));
  const cropped = path.join(tmp, 'content.png');
  const draft = path.join(tmp, 'input.drawio');
  const minRatio = 1.15;
  const maxRatio = 1.90;
  try {
    for (const fixture of paymentFixtures) {
      const originalSpec = JSON.parse(await fs.readFile(path.join(root, 'examples', fixture + '.json'), 'utf8'));
      const stem = path.join(outputDir, fixture + '-compact');
      const editable = stem + '.drawio';
      if (render) {
        const compactSpec = JSON.parse(await fs.readFile(path.join(root, 'examples', fixture + '-compact.json'), 'utf8'));
        await fs.writeFile(draft, specToDrawio(compactSpec));
        await exportWithDesktop(draft, editable, 'xml', ['-u', '--layout', JSON.stringify(layout.libavoid)]);
        await exportWithDesktop(editable, stem + '.png', 'png', ['--theme', 'light', '-s', '1.25', '-b', '24']);
      }
      measure(readModel(specToDrawio(originalSpec)), readModel(await fs.readFile(editable, 'utf8')));
      await exportWithDesktop(editable, cropped, 'png', ['--theme', 'light', '--size', 'diagram', '-b', '0']);
      const png = await fs.readFile(cropped);
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const width = png.readUInt32BE(16);
      const height = png.readUInt32BE(20);
      const ratio = width / height;
      assert.ok(ratio >= minRatio && ratio <= maxRatio,
        fixture + ' content aspect ratio ' + ratio.toFixed(2) + ' is outside ' + minRatio + '–' + maxRatio);
      console.log(fixture, width + 'x' + height, 'content aspect:', ratio.toFixed(2), 'topology preserved');
      await fs.unlink(cropped);
    }
  } finally {
    for (const file of [cropped, draft]) {
      await fs.unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await fs.rmdir(tmp);
  }
}

const renderCompact = process.argv.includes('--render-compact');
if (renderCompact || process.argv.includes('--check-compact')) {
  await checkCompactDiagrams({ render: renderCompact });
} else {
  await fs.mkdir(outputDir, { recursive: true });
  const diagrams = {};
  for (const fixture of paymentFixtures) diagrams[fixture] = await compare(fixture);
  const elkPinProbe = await probeElkPin();
  await fs.writeFile(path.join(outputDir, 'summary.json'), JSON.stringify({ layout, diagrams, elkPinProbe }, null, 2) + '\n');
}
