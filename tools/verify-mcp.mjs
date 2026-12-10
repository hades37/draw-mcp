import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const PROTOCOL = '2024-11-05';
const REQUEST_TIMEOUT_MS = 15_000;
// The desktop export tool can take up to 180 seconds before killing its own child.
const EXPORT_TIMEOUT_MS = 185_000;
const EXPECTED_TOOLS = [
  'drawio_documents', 'drawio_plan', 'drawio_preview', 'drawio_commit',
  'drawio_inspect', 'drawio_edit', 'drawio_generate', 'drawio_export',
  'drawio_status', 'drawio_launch',
];

function startMcp(entry, drawio, port) {
  const child = spawn(process.execPath, [entry, 'mcp'], {
    env: { ...process.env, DRAWIO_EXE: drawio, DRAWIO_CDP_PORT: port },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  let sequence = 0;
  let current;
  let failure;

  function fail(error) {
    failure ??= error;
    current?.finish(failure);
  }

  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('exit', (code, signal) => fail(new Error(`MCP 进程已退出（${code ?? signal}）`)));
  lines.on('line', line => {
    try {
      const message = JSON.parse(line);
      if (message?.jsonrpc !== '2.0') throw new Error('MCP stdout 返回了非 JSON-RPC 消息');
      if (message.id === undefined) return;
      if (current?.id !== message.id) throw new Error('MCP 返回的请求 ID 不匹配');
      if (message.error) throw new Error(`MCP 请求失败：${message.error.message ?? message.error.code}`);
      if (!Object.hasOwn(message, 'result')) throw new Error('MCP 响应缺少 result');
      current.finish(null, message.result);
    } catch (error) {
      fail(error);
    }
  });

  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n', error => {
      if (error) fail(error);
    });
  }

  return {
    notify(method) { send({ method }); },
    async request(method, params = {}, timeout = REQUEST_TIMEOUT_MS) {
      if (failure) throw failure;
      const id = ++sequence;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail(new Error(`${params.name ?? method} 验证超时`)), timeout);
        current = {
          id,
          finish(error, result) {
            clearTimeout(timer);
            current = undefined;
            if (error) reject(error);
            else resolve(result);
          },
        };
        send({ id, method, params });
      });
    },
    async stop() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      try {
        return await closed;
      } finally {
        clearTimeout(timer);
        lines.close();
      }
    },
  };
}

async function call(mcp, name, args, timeout) {
  const reply = await mcp.request('tools/call', { name, arguments: args }, timeout);
  const text = reply?.content?.find(block => block.type === 'text')?.text;
  if (reply?.isError || typeof text !== 'string') {
    throw new Error(`${name} 失败：${text ?? '未返回文本结果'}`);
  }
  return JSON.parse(text);
}

async function verify(entry, drawio, port) {
  if (!entry || !drawio || !path.isAbsolute(entry) || !path.isAbsolute(drawio) ||
      !/^\d+$/.test(port ?? '') || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('用法：node verify-mcp.mjs <cli.mjs 绝对路径> <draw.io.exe 绝对路径> <端口>');
  }
  for (const file of [entry, drawio]) {
    if (!(await stat(file)).isFile()) throw new Error(`无效的文件路径：${file}`);
  }

  const temp = await mkdtemp(path.join(tmpdir(), 'drawio-mcp-verify-'));
  const diagram = path.join(temp, 'verify.drawio');
  const output = path.join(temp, 'verify.png');
  const mcp = startMcp(entry, drawio, port);
  let dimensions;
  let exit;
  try {
    const initialized = await mcp.request('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'drawio-install-verifier', version: '1.0.0' },
    });
    if (initialized?.protocolVersion !== PROTOCOL || initialized.serverInfo?.name !== 'drawio-bridge' ||
        !initialized.capabilities?.tools) throw new Error('MCP 握手校验失败');
    mcp.notify('notifications/initialized');

    const listed = await mcp.request('tools/list');
    const names = new Set((listed?.tools ?? []).map(tool => tool.name));
    const missing = EXPECTED_TOOLS.filter(name => !names.has(name));
    if (missing.length) throw new Error(`MCP 工具清单不完整：${missing.join(', ')}`);

    const generated = await call(mcp, 'drawio_generate', {
      spec: {
        title: 'MCP 验证',
        nodes: [{ id: 'start', label: '开始' }, { id: 'done', label: '完成' }],
        edges: [{ id: 'next', from: 'start', to: 'done' }],
      },
      output: diagram,
    });
    const xml = await readFile(diagram, 'utf8');
    if (generated?.output !== diagram || !xml.includes('<mxfile') ||
        !xml.includes('source="start" target="done"') || !xml.includes('完成')) {
      throw new Error('MCP 生成的 draw.io 文件未包含预期图元');
    }

    const exported = await call(mcp, 'drawio_export', { input: diagram, output, format: 'png' }, EXPORT_TIMEOUT_MS);
    const png = await readFile(output);
    if (exported?.output !== output || Number(exported.bytes) !== png.length || png.length < 33 ||
        png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || png.toString('ascii', 12, 16) !== 'IHDR') {
      throw new Error('draw.io 未通过 MCP 导出有效的 PNG');
    }
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    if (!width || !height) throw new Error('导出的 PNG 宽高无效');
    dimensions = `${width}×${height}`;
  } finally {
    exit = await mcp.stop();
    for (const file of [diagram, output]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(temp);
  }
  if (exit.code !== 0) throw new Error(`MCP 关闭失败（${exit.code ?? exit.signal}）`);
  console.log(`MCP 握手、工具清单和 draw.io PNG 导出验证通过（${dimensions}）`);
}

try {
  await verify(...process.argv.slice(2));
} catch (error) {
  console.error(`MCP 验证失败：${error.message}`);
  process.exitCode = 1;
}
