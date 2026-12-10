import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const outputRoot = path.join(root, 'out', 'payment-planning');
const aspectRatio = { min: 1.2, max: 1.8 };
const fixtures = ['payment-flow', 'payment-architecture'];
const sha256 = data => createHash('sha256').update(data).digest('hex');
const withinTarget = ratio => ratio >= aspectRatio.min && ratio <= aspectRatio.max;

// Each fixture contains one page, possibly compressed by the desktop exporter.
function readCells(bytes) {
  const contents = bytes.toString('utf8');
  const page = contents.match(/<diagram\b[^>]*>([\s\S]+?)<\/diagram>/)?.[1].trim();
  assert.ok(page, 'Missing draw.io page');
  const model = page.startsWith('<mxGraphModel')
    ? page
    : decodeURIComponent(inflateRawSync(Buffer.from(page, 'base64')).toString('utf8'));
  assert.match(model, /^<mxGraphModel\b/);

  const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
  const unescape = value => value.replace(/&(#x[\dA-Fa-f]+|#\d+|amp|quot|apos|lt|gt);/g, (_match, entity) => {
    if (entity.startsWith('#x')) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(Number(entity.slice(1)));
    return entities[entity];
  });
  const cells = [...model.matchAll(/<mxCell\b([^>]*)>/g)].map(([, tag]) =>
    Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, key, value]) => [key, unescape(value)])),
  );
  return new Map(cells.map(cell => [cell.id, cell]));
}

function verifyTopology(bytes, spec) {
  const cells = readCells(bytes);
  const groups = spec.groups || [];
  const labels = label => (label || '').replace(/\r?\n/g, '<br>');
  const expectedVertices = [...groups, ...spec.nodes].map(node => node.id).sort();
  assert.deepEqual([...cells.values()].filter(cell => cell.vertex === '1').map(cell => cell.id).sort(), expectedVertices);
  assert.deepEqual([...cells.values()].filter(cell => cell.edge === '1').map(cell => cell.id).sort(), spec.edges.map(edge => edge.id).sort());
  for (const group of groups) {
    assert.equal(cells.get(group.id).value, labels(group.label), 'Group label changed: ' + group.id);
  }
  for (const node of spec.nodes) {
    const cell = cells.get(node.id);
    assert.equal(cell.parent, node.group || '1', 'Group membership changed: ' + node.id);
    assert.equal(cell.value, labels(node.label), 'Node label changed: ' + node.id);
  }
  for (const edge of spec.edges) {
    const cell = cells.get(edge.id);
    assert.equal(cell.source, edge.from, 'Source changed: ' + edge.id);
    assert.equal(cell.target, edge.to, 'Target changed: ' + edge.id);
    assert.equal(cell.value || '', labels(edge.label), 'Edge label changed: ' + edge.id);
  }
}

await mkdir(outputRoot, { recursive: true });
const outputDir = await mkdtemp(path.join(outputRoot, 'run-'));
const child = spawn(process.execPath, [path.join(root, 'src', 'cli.mjs'), 'mcp'], {
  cwd: root,
  stdio: ['pipe', 'pipe', 'inherit'],
});
const lines = createInterface({ input: child.stdout });
const pending = new Map();
let nextId = 0;

function rejectPending(error) {
  for (const { reject } of pending.values()) reject(error);
}

child.once('error', rejectPending);
child.stdin.once('error', rejectPending);
child.once('exit', (code, signal) => rejectPending(new Error(`MCP exited (${code ?? signal})`)));
lines.on('line', line => {
  try {
    const message = JSON.parse(line);
    pending.get(message.id)?.resolve(message);
  } catch (error) {
    rejectPending(error);
  }
});

async function request(method, params = {}) {
  const id = ++nextId;
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${params.name || method} timed out`)), 180_000);
      pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    assert.ok(!reply.error, `${method}: ${JSON.stringify(reply.error)}`);
    return reply.result;
  } finally {
    pending.delete(id);
  }
}

async function tool(name, args) {
  const reply = await request('tools/call', { name, arguments: args });
  const block = reply.content.find(item => item.type === 'text');
  assert.ok(block, 'Missing MCP text block for ' + name);
  assert.ok(!reply.isError, `${name}: ${block.text}`);
  return { value: JSON.parse(block.text), content: reply.content };
}

async function activeBridge() {
  const reply = await request('tools/call', { name: 'drawio_status', arguments: {} });
  if (reply.isError) return undefined;
  const status = JSON.parse(reply.content.find(item => item.type === 'text').text);
  if (!status.attached) return undefined;
  const { cells, file, target, targetId } = status;
  return { cells, file, target, targetId };
}

async function verifyPreview(plan, output) {
  const args = output ? { planId: plan.planId, output } : { planId: plan.planId };
  const { value: preview, content } = await tool('drawio_preview', args);
  assert.equal(preview.sha256, plan.sha256);
  assert.equal(preview.width, plan.width);
  assert.equal(preview.height, plan.height);
  const image = content.find(item => item.type === 'image' && item.mimeType === 'image/png');
  assert.ok(image, 'Missing image/png MCP content');
  const png = Buffer.from(image.data, 'base64');
  if (output) assert.deepEqual(png, await readFile(output), 'MCP and local PNG bytes differ');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), plan.width);
  assert.equal(png.readUInt32BE(20), plan.height);
  assert.ok(Math.abs(png.readUInt32BE(16) / png.readUInt32BE(20) - plan.aspectRatio) < 0.001);
  if (preview.previewSha256) assert.equal(sha256(png), preview.previewSha256);
}

try {
  const init = await request('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'planning-live', version: '1' },
  });
  assert.equal(init.serverInfo.name, 'drawio-bridge');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const tools = await request('tools/list');
  for (const name of ['drawio_plan', 'drawio_preview', 'drawio_commit']) {
    assert.ok(tools.tools.some(tool => tool.name === name), `Missing ${name}`);
  }

  const originalBridge = await activeBridge();
  const openedTargets = new Set();
  for (const fixture of fixtures) {
    const specPath = path.join(root, 'examples', `${fixture}.json`);
    const spec = JSON.parse(await readFile(specPath, 'utf8'));
    const input = fixture === 'payment-flow' ? { spec } : { specPath };
    const { value: plan } = await tool('drawio_plan', { ...input, aspectRatio, layoutMode: 'auto' });
    assert.ok(plan.planId);
    assert.match(plan.sha256, /^[a-f\d]{64}$/);
    assert.ok(plan.layout, 'Missing selected layout');
    assert.ok(plan.attempts.length > 1, `${fixture}: expected an actual layout retry`);
    assert.ok(Number.isFinite(plan.attempts[0].aspectRatio));
    assert.ok(!withinTarget(plan.attempts[0].aspectRatio), `${fixture}: original layout unexpectedly fit target`);
    assert.ok(withinTarget(plan.aspectRatio), `${fixture}: final rendered ratio ${plan.aspectRatio} out of target`);

    const pngPath = path.join(outputDir, `${fixture}.png`);
    await verifyPreview(plan, pngPath);

    const output = path.join(outputDir, `${fixture}.drawio`);
    const { value: commit } = await tool('drawio_commit', { planId: plan.planId, output });
    assert.equal(commit.output, output);
    assert.equal(commit.opened, true, `${fixture}: native document did not open`);
    assert.equal(commit.desktop?.verified, true, `${fixture}: missing native desktop file verification`);
    assert.equal(commit.desktop.file, await realpath(output), `${fixture}: desktop opened a different path`);
    assert.ok(commit.desktop.targetId && !openedTargets.has(commit.desktop.targetId), `${fixture}: expected a separate desktop document`);
    assert.equal(commit.desktop.modified, false, `${fixture}: committed document opened with unsaved changes`);
    if (originalBridge?.targetId) assert.notEqual(commit.desktop.targetId, originalBridge.targetId);
    openedTargets.add(commit.desktop.targetId);
    assert.equal(commit.sha256, plan.sha256);
    const editable = await readFile(output);
    assert.equal(sha256(editable), plan.sha256, `${fixture}: committed bytes differ from plan`);
    verifyTopology(editable, spec);
    if (originalBridge) assert.deepEqual(await activeBridge(), originalBridge, `${fixture}: commit changed the active bridged window`);
    console.log(`PASS ${fixture}: ${plan.attempts[0].aspectRatio.toFixed(2)} → ${plan.aspectRatio.toFixed(2)} (${plan.width}×${plan.height}), ${plan.layout}`);
  }

  const stages = ['开始', '接收请求', '验证参数', '处理任务', '保存结果', '发送通知', '完成'];
  const narrowNodes = stages.map((label, index) => ({
    id: `step-${index + 1}`, label, x: 320, y: 36 + index * 114, w: 176, h: 64,
  }));
  const narrow = {
    title: '纵向测试流程',
    nodes: narrowNodes,
    edges: narrowNodes.slice(1).map((node, index) => ({
      id: `edge-${index + 1}`, from: narrowNodes[index].id, to: node.id,
    })),
  };
  const { value: narrowPlan } = await tool('drawio_plan', { spec: narrow, aspectRatio, layoutMode: 'auto' });
  const narrowInitial = narrowPlan.attempts[0].aspectRatio;
  assert.ok(narrowInitial < aspectRatio.min, 'Synthetic input was not too narrow');
  assert.ok(withinTarget(narrowPlan.aspectRatio), 'Too-narrow input did not reflow into the target range');
  await verifyPreview(narrowPlan);
  console.log(`PASS synthetic narrow flow: ${narrowInitial.toFixed(2)} → ${narrowPlan.aspectRatio.toFixed(2)}, ${narrowPlan.layout}`);

  const fixed = await request('tools/call', {
    name: 'drawio_plan',
    arguments: { specPath: path.join(root, 'examples', 'payment-flow.json'), aspectRatio, layoutMode: 'fixed' },
  });
  const fixedText = fixed.content.find(item => item.type === 'text').text;
  assert.ok(fixed.isError, 'Fixed layout should report an infeasible size instead of moving nodes: ' + fixedText);
  assert.match(fixedText, /固定位置约束/);
  console.log('PASS fixed wide input is rejected without a reflow or opening a window');

  const { value: fixedCompact } = await tool('drawio_plan', {
    specPath: path.join(root, 'examples', 'payment-flow-compact.json'), aspectRatio, layoutMode: 'fixed',
  });
  assert.equal(fixedCompact.layout, 'fixed');
  assert.equal(fixedCompact.attempts.length, 1);
  assert.ok(withinTarget(fixedCompact.aspectRatio));
  await verifyPreview(fixedCompact);
  console.log(`PASS compact fixed plan fits on its first attempt (${fixedCompact.aspectRatio.toFixed(2)})`);

  if (originalBridge) {
    assert.deepEqual(await activeBridge(), originalBridge, 'Planning or preview changed the active bridged window');
    console.log('PASS previously attached window kept the same file, modification state and cell count');
  }
  console.log(`MCP previews and opened documents: ${outputDir}`);
} finally {
  child.stdin.end();
  lines.close();
}
