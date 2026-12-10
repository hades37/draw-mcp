import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const child = spawn(process.execPath, ['src/cli.mjs', 'mcp'], {stdio:['pipe','pipe','inherit']});
const pending = new Map();
let id = 0;
createInterface({input:child.stdout}).on('line', line => {
  const reply = JSON.parse(line), entry = pending.get(reply.id);
  if (entry) { pending.delete(reply.id); entry(reply); }
});
function request(method, params = {}) {
  const number = ++id;
  return new Promise(resolve => {
    pending.set(number, resolve);
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:number, method, params})+'\n');
  });
}
async function tool(name, args = {}, error = false) {
  const reply = await request('tools/call', {name, arguments:args});
  assert.equal(Boolean(reply.result.isError), error, JSON.stringify(reply));
  return JSON.parse(reply.result.content[0].text);
}
try {
  const init = await request('initialize', {protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'test',version:'1'}});
  assert.equal(init.result.serverInfo.name, 'drawio-bridge');
  const status = await tool('drawio_status');
  assert.equal(status.attached, true);
  const suffix = Date.now().toString();
  const a = 'test-a-'+suffix, b = 'test-b-'+suffix, e = 'test-edge-'+suffix;
  await tool('drawio_edit', {operations:[
    {type:'add_node',id:a,label:'开始',x:80,y:80},
    {type:'add_node',id:b,label:'结束',x:360,y:80},
    {type:'add_edge',id:e,source:a,target:b,label:'执行'},
    {type:'update',id:b,label:'完成',y:180}
  ]});
  let cells = await tool('drawio_inspect');
  assert.equal(cells.find(c => c.id === b).label, '完成');
  assert.equal(cells.find(c => c.id === b).geometry.y, 180);
  assert.equal(cells.find(c => c.id === e).target, b);
  await tool('drawio_edit', {operations:[{type:'add_edge',id:'bad',source:a,target:'missing'}]}, true);
  await tool('drawio_edit', {operations:[{type:'remove',id:a},{type:'update',id:e,label:'无效'}]}, true);
  cells = await tool('drawio_inspect');
  assert.ok(!cells.some(c => c.id === 'bad'));
  assert.ok(cells.some(c => c.id === a), 'invalid batch must not partially remove the node');
  assert.ok(cells.some(c => c.id === e), 'invalid batch must not partially remove the edge');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'drawio-live-test-'));
  const output = path.join(dir, 'test.drawio');
  await tool('drawio_pull', {output});
  assert.match(await readFile(output, 'utf8'), /完成/);
  const shot = await tool('drawio_screenshot', {output:path.join(dir,'test.png')});
  assert.ok(shot.bytes > 1000);
  await tool('drawio_edit', {operations:[{type:'remove',id:a},{type:'remove',id:b}]});
  console.log('PASS MCP initialize, real-window add/update/connect/inspect, reject invalid edge, save, screenshot, remove');
} finally { child.stdin.end(); }
