// MCP stdio server：把 draw.io 控制能力暴露成 MCP 工具。
import fs from 'node:fs';
import path from 'node:path';
import { specToDrawio } from './spec.mjs';
import { PLANNING_TOOLS, callPlanningTool } from './planning-tools.mjs';
import {
  DEFAULT_PORT, launchApp, exportFile, applyXml, pullXml, screenshot, status, attach, inspectCanvas, editCanvas,
} from './drawio.mjs';

const SERVER_INFO = { name: 'drawio-bridge', version: '1.0.0' };
const PROTOCOL = '2024-11-05';

const TOOLS = [
  ...PLANNING_TOOLS,
  {
    name: 'drawio_inspect', description: '读取当前页面图元和连线几何。局部精修时传入 drawio_documents 给出的 targetId。',
    inputSchema: { type: 'object', properties: { targetId: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'drawio_edit', description: '增量修改当前画布，可撤销；支持 add_node、add_edge、update、remove。每项都需 id。节点可指定 label、x、y、width、height、style；边指定 source、target。',
    inputSchema: {type:'object', properties:{operations:{type:'array',items:{type:'object',properties:{type:{type:'string',enum:['add_node','add_edge','update','remove']},id:{type:'string'},label:{type:'string'},source:{type:'string'},target:{type:'string'},x:{type:'number'},y:{type:'number'},width:{type:'number'},height:{type:'number'},style:{type:'string'}},required:['type','id'],additionalProperties:false}}},required:['operations'],additionalProperties:false},
  },
  {
    name: 'drawio_status',
    description: '查询正在运行的 draw.io 编辑器：是否已挂上控制钩子、当前图单元格数、文件名与画布尺寸。',
    inputSchema: { type: 'object', properties: { port: { type: 'number', description: 'CDP 端口，默认 9333' } }, additionalProperties: false },
  },
  {
    name: 'drawio_launch',
    description: '启动独立受控的 draw.io 桌面窗口并初始化桥接。若端口已占用则拒绝启动。',
    inputSchema: {
      type: 'object',
      properties: {
        port: { type: 'number' },
        file: { type: 'string', description: '要打开的 .drawio 绝对路径' },
        exe: { type: 'string', description: 'drawio.exe 路径' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'drawio_attach',
    description: '检查受控窗口是否已连接；不会刷新画布。请先用 drawio_launch 启动受控窗口。',
    inputSchema: {
      type: 'object',
      properties: { port: { type: 'number' } },
      additionalProperties: false,
    },
  },
  {
    name: 'drawio_generate',
    description: '把 JSON 规格（nodes/edges）生成 draw.io XML，可落盘为 .drawio。',
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'object', description: '规格对象：{title,nodes:[{id,label,shape,...}],edges:[{from,to,label}]}' },
        specPath: { type: 'string', description: '规格 JSON 文件路径（与 spec 二选一）' },
        output: { type: 'string', description: '输出 .drawio 路径；省略则直接返回 XML' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'drawio_export',
    description: '用 draw.io CLI 离线导出图片/矢量/PDF：png、svg、pdf。',
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: '.drawio 文件路径' },
        output: { type: 'string' },
        format: { type: 'string', enum: ['png', 'svg', 'pdf'], description: '默认 png' },
        scale: { type: 'number' },
        allPages: { type: 'boolean' },
      },
      required: ['input'],
      additionalProperties: false,
    },
  },
  {
    name: 'drawio_apply',
    description: '把规格或 XML 直接灌进正在运行的 draw.io 编辑器（实时改图），可选截图与另存。',
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'object' },
        specPath: { type: 'string' },
        xml: { type: 'string', description: 'mxfile XML 字符串' },
        file: { type: 'string', description: '已有 .drawio 文件' },
        screenshot: { type: 'string', description: '截图输出 PNG 路径' },
        saveAs: { type: 'string', description: '把应用后的 XML 另存到该路径' },
        overwrite: { type: 'boolean', description: '确认替换整个当前画布' },
        port: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'drawio_pull',
    description: '从打开的 draw.io 文档取出实时 mxfile XML。可用 targetId 指定窗口并另存为文件。',
    inputSchema: {
      type: 'object',
      properties: {
        output: { type: 'string', description: '保存路径；省略则直接返回 XML' },
        port: { type: 'number' },
        targetId: { type: 'string', description: 'drawio_documents 返回的窗口 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'drawio_screenshot',
    description: '截取 draw.io 窗口当前画面为 PNG。',
    inputSchema: {
      type: 'object',
      properties: { output: { type: 'string' }, port: { type: 'number' } },
      required: ['output'],
      additionalProperties: false,
    },
  },
  {
    name: 'drawio_open',
    description: '将文件内容替换到当前画布；必须明确指定 overwrite=true，不改变编辑器的文件路径。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        overwrite: { type: 'boolean' },
        screenshot: { type: 'string' },
        port: { type: 'number' },
      },
      required: ['file', 'overwrite'],
      additionalProperties: false,
    },
  },
];

function specFromArgs(args) {
  if (args.spec) return args.spec;
  if (args.specPath) return JSON.parse(fs.readFileSync(path.resolve(args.specPath), 'utf8'));
  return null;
}

function xmlFromArgs(args) {
  if (args.xml) return args.xml;
  const spec = specFromArgs(args);
  if (spec) return specToDrawio(spec);
  if (args.file) {
    const abs = path.resolve(args.file);
    if (!fs.existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
    const text = fs.readFileSync(abs, 'utf8');
    if (text.includes('<mxfile')) return text;
    return specToDrawio(JSON.parse(text));
  }
  throw new Error('需要 spec / specPath / xml / file 之一');
}

async function callTool(name, args = {}) {
  const port = Number(args.port || DEFAULT_PORT);
  switch (name) {
    case 'drawio_status':
      return await status({ port });
    case 'drawio_launch': {
      const r = await launchApp({ port, file: args.file, exe: args.exe });
      const hooked = await attach({ port, reload: true });
      hooked.cdp.close();
      return { port: r.port, pid: r.pid };
    }
    case 'drawio_attach': {
      const st = await attach({ port, reload: false });
      st.cdp.close();
      return { port, reloaded: st.reloaded, url: st.target.url };
    }
    case 'drawio_generate': {
      const xml = specToDrawio(specFromArgs(args));
      if (args.output) {
        const out = path.resolve(args.output);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, xml, 'utf8');
        return { output: out, bytes: Buffer.byteLength(xml) };
      }
      return { xml };
    }
    case 'drawio_export':
      return await exportFile({
        input: args.input, output: args.output, format: args.format || 'png',
        scale: args.scale, allPages: Boolean(args.allPages),
      });
    case 'drawio_apply': {
      if (args.overwrite !== true) throw new Error('替换整个画布需显式设置 overwrite=true；增量修改请用 drawio_edit');
      const xml = xmlFromArgs(args);
      const r = await applyXml({ port, xml });
      const out = { applied: r.applied, bytes: Buffer.byteLength(xml) };
      if (args.saveAs) {
        const saveAbs = path.resolve(args.saveAs);
        fs.mkdirSync(path.dirname(saveAbs), { recursive: true });
        fs.writeFileSync(saveAbs, xml, 'utf8');
        out.saved = saveAbs;
      }
      if (args.screenshot) out.screenshot = await screenshot({ port, output: args.screenshot });
      return out;
    }
    case 'drawio_pull': {
      const xml = args.targetId === undefined
        ? await pullXml({ port })
        : await (await import('./local-editor.mjs')).readLocalDocument({ targetId: args.targetId });
      if (args.output) {
        const out = path.resolve(args.output);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, xml, 'utf8');
        return { output: out, bytes: Buffer.byteLength(xml) };
      }
      return { xml };
    }
    case 'drawio_screenshot':
      return await screenshot({ port, output: args.output });
    case 'drawio_open': {
      if (args.overwrite !== true) throw new Error('替换画布需要 overwrite=true');
      const xml = xmlFromArgs({ file: args.file });
      const r = await applyXml({ port, xml });
      const out = { applied: r.applied, bytes: Buffer.byteLength(xml) };
      if (args.screenshot) out.screenshot = await screenshot({ port, output: args.screenshot });
      return out;
    }
    case 'drawio_inspect':
      if (args.targetId !== undefined) {
        const { inspectLocalDocument } = await import('./local-editor.mjs');
        return await inspectLocalDocument({ targetId: args.targetId });
      }
      return await inspectCanvas({port});
    case 'drawio_edit': return await editCanvas({port, operations:args.operations});
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

function send(obj) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(obj) + '\n', error => error ? reject(error) : resolve());
  });
}

function reply(id, result) { return send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { return send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: params?.protocolVersion || PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      case 'notifications/initialized':
      case 'initialized':
        return;
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, { tools: TOOLS });
      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments || {};
        if (!TOOLS.some((t) => t.name === name)) return fail(id, -32602, `未知工具: ${name}`);
        if (PLANNING_TOOLS.some(tool => tool.name === name)) {
          return reply(id, await callPlanningTool(name, args));
        }
        const result = await callTool(name, args);
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false });
      }
      case 'resources/list':
        return reply(id, { resources: [] });
      case 'prompts/list':
        return reply(id, { prompts: [] });
      default:
        if (isNotification) return;
        return fail(id, -32601, `未实现的方法: ${method}`);
    }
  } catch (e) {
    if (isNotification) return;
    const detail = { ok: false, error: e?.message || String(e) };
    if (Array.isArray(e?.attempts)) detail.attempts = e.attempts;
    if (e?.code === 'DRAWIO_CONFLICT') detail.code = e.code;
    return reply(id, {
      content: [{ type: 'text', text: JSON.stringify(detail) }],
      ...((detail.attempts || detail.code) && { structuredContent: detail }),
      isError: true,
    });
  }
}

export async function startMcpServer() {
  let buffer = '';
  const inflight = new Set();

  let queue = Promise.resolve();
  const dispatch = (msg) => {
    const p = queue.then(() => handle(msg))
      .catch((e) => process.stderr.write(`MCP 处理失败: ${e?.message || e}\n`))
      .finally(() => inflight.delete(p));
    queue = p;
    inflight.add(p);
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    // MCP stdio 使用 UTF-8、每行一个 JSON-RPC 消息。
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try { dispatch(JSON.parse(line)); } catch (e) { process.stderr.write(`MCP 解析失败: ${e.message}\n`); }
    }
  });
  process.stdin.on('end', async () => {
    await Promise.allSettled([...inflight]);
    process.exit(0);
  });
  await new Promise(() => {});
}
