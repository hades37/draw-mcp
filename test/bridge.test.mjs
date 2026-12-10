import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { findDiagramTarget } from '../src/cdp.mjs';
import { launchApp } from '../src/drawio.mjs';

test('拒绝连接不是 draw.io 的调试页面', () => {
  assert.equal(findDiagramTarget([{type:'page', url:'https://example.com', title:'Other', webSocketDebuggerUrl:'ws://127.0.0.1:1'}]), null);
});

test('调试端口被占用时不能启动或连接现有程序', async () => {
  const server = createServer((req, res) => res.end('other'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(launchApp({ exe: process.execPath, port: server.address().port, waitMs: 500 }), /占用/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('MCP 公布画布读取与增量编辑工具', async () => {
  const child = spawn(process.execPath, ['src/cli.mjs', 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const response = new Promise((resolve, reject) => {
    let data = '';
    child.stdout.on('data', chunk => { data += chunk; if (data.includes('\n')) resolve(JSON.parse(data.split('\n')[0])); });
    child.on('error', reject);
  });
  child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/list'})+'\n');
  const list = (await response).result.tools.map(x => x.name);
  child.stdin.end();
  assert.ok(list.includes('drawio_inspect'));
  assert.ok(list.includes('drawio_edit'));
  for (const name of ['drawio_documents', 'drawio_plan', 'drawio_preview', 'drawio_commit']) {
    assert.ok(list.includes(name), name + ' is missing from the MCP tool list');
  }
});

test('a local plan must specify a target and operations, without a new drawing spec', () => {
  const operation = { type: 'move_edge_label', id: 'entry', dy: -19 };
  const args = [
    { operations: [operation] },
    { targetId: 'example', operations: [operation], spec: {} },
    { targetId: 'example', operations: [] },
  ];
  const input = args.map((arguments_, id) => JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'drawio_plan', arguments: arguments_ },
  })).join('\n') + '\n';
  const result = spawnSync(process.execPath, ['src/cli.mjs', 'mcp'], { input, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line).result);
  for (const [index, expected] of [/targetId/, /spec.*specPath/, /operations/].entries()) {
    assert.equal(replies[index].isError, true);
    assert.match(replies[index].content[0].text, expected);
  }
});

test('planning tools reject ambiguous input and preview in an unknown session plan', () => {
  const calls = [
    { name: 'drawio_plan', arguments: { spec: {}, specPath: 'use-either-input.json' } },
    { name: 'drawio_preview', arguments: { planId: 'unknown-plan' } },
    { name: 'drawio_preview', arguments: { planId: 'unknown-plan', targetId: 'other-window' } },
    { name: 'drawio_preview', arguments: { targetId: 'other-window', avoid: 'unrecognized' } },
    { name: 'drawio_preview', arguments: { targetId: 'other-window', edgeIds: ['e1'] } },
  ];
  const result = spawnSync(process.execPath, ['src/cli.mjs', 'mcp'], {
    input: calls.map((params, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params })).join('\n') + '\n',
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 5);
  assert.equal(replies[0].result?.isError, true, JSON.stringify(replies[0]));
  assert.match(replies[0].result.content[0].text, /spec.*specPath/);
  assert.equal(replies[1].result?.isError, true, JSON.stringify(replies[1]));
  assert.match(replies[1].result.content[0].text, /drawio_plan/);
  assert.equal(replies[2].result?.isError, true, JSON.stringify(replies[2]));
  assert.match(replies[2].result.content[0].text, /planId.*targetId/);
  assert.equal(replies[3].result?.isError, true, JSON.stringify(replies[3]));
  assert.match(replies[3].result.content[0].text, /avoid.*labels.*edges/);
  assert.equal(replies[4].result?.isError, true, JSON.stringify(replies[4]));
  assert.match(replies[4].result.content[0].text, /edgeIds.*edges/);
});
