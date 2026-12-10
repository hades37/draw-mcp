#!/usr/bin/env node
// drawio-bridge CLI
import fs from 'node:fs';
import path from 'node:path';
import { specToDrawio } from './spec.mjs';
import {
  DEFAULT_EXE, DEFAULT_PORT, exportFile, launchApp, applyXml, pullXml, screenshot, status, attach,
} from './drawio.mjs';

const USAGE = `drawio-bridge — 接入本地 draw.io (E:\\draw.io)

用法:
  node src/cli.mjs gen     --spec <spec.json|-> [--out <file.drawio>]
  node src/cli.mjs export  --input <in.drawio> [--output <out>] [--format png|svg|pdf]
                           [--scale 2] [--border 10] [--all-pages] [--page-index 0]
                           [--crop] [--transparent] [--exe <draw.io.exe>]
  node src/cli.mjs launch  [--port 9333] [--file <x.drawio>] [--profile <dir>] [--exe <exe>]
  node src/cli.mjs attach  [--port 9333] [--no-reload]
  node src/cli.mjs status  [--port 9333]
  node src/cli.mjs apply   (--spec <spec.json> | --xml <file.drawio> | --input <file.drawio>)
                           [--shot <out.png>] [--save <out.drawio>] [--port 9333]
  node src/cli.mjs pull    [--output <file.drawio>] [--port 9333]
  node src/cli.mjs shot    --output <out.png> [--port 9333]
  node src/cli.mjs open    --file <x.drawio> [--shot <out.png>] [--port 9333]
  node src/cli.mjs mcp
  node src/cli.mjs help

说明:
  - launch 以 --remote-debugging-port 启动 draw.io，之后所有在线命令都走 CDP。
  - launch 初始化独立窗口时刷新一次；attach 与画布操作不会刷新现有窗口。
  - 默认可执行文件: ${DEFAULT_EXE}，可用 --exe 或环境变量 DRAWIO_EXE 覆盖。
`;

function parse(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (key.startsWith('no-')) { flags[key.slice(3)] = false; continue; }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++; }
      else flags[key] = true;
    } else pos.push(a);
  }
  return { cmd: pos[0], pos: pos.slice(1), flags };
}

function req(flags, name, fallback) {
  const v = flags[name] ?? fallback;
  if (v === undefined || v === true || v === '') throw new Error(`缺少参数 --${name}`);
  return v;
}

function readJson(file) {
  if (file === '-') return JSON.parse(fs.readFileSync(0, 'utf8'));
  return JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
}

function loadSpec(flags) {
  if (flags.spec) return readJson(String(flags.spec));
  if (flags.input && /\.json$/i.test(String(flags.input))) return readJson(String(flags.input));
  throw new Error('需要 --spec <spec.json>（或用 --input 指向 .json）');
}

function loadXml(flags) {
  let spec = null;
  if (flags.spec) spec = readJson(String(flags.spec));
  const xmlFile = flags.xml || flags.input;
  if (spec) return specToDrawio(spec);
  if (!xmlFile) throw new Error('需要 --spec / --xml / --input 之一');
  const abs = path.resolve(String(xmlFile));
  if (!fs.existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
  const text = fs.readFileSync(abs, 'utf8');
  if (text.includes('<mxfile')) return text;
  try { return specToDrawio(JSON.parse(text)); } catch {
    throw new Error(`${abs} 既不是 mxfile XML 也不是 JSON spec`);
  }
}

const portOf = (flags) => Number(flags.port || DEFAULT_PORT);

async function main() {
  const { cmd, flags } = parse(process.argv.slice(2));
  if (!cmd || cmd === 'help' || flags.help) { console.log(USAGE); return; }

  switch (cmd) {
    case 'gen': {
      const spec = loadSpec(flags);
      const xml = specToDrawio(spec);
      const out = flags.out ? path.resolve(String(flags.out)) : null;
      if (out) {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, xml, 'utf8');
        console.log(JSON.stringify({ ok: true, output: out, bytes: Buffer.byteLength(xml) }, null, 2));
      } else {
        process.stdout.write(xml);
      }
      return;
    }

    case 'export': {
      const input = req(flags, 'input');
      const r = await exportFile({
        exe: flags.exe,
        input: String(input),
        output: flags.output ? String(flags.output) : undefined,
        format: (flags.format || 'png').toString(),
        scale: flags.scale,
        border: flags.border,
        allPages: Boolean(flags['all-pages']),
        pageIndex: flags['page-index'],
        crop: Boolean(flags.crop),
        transparent: Boolean(flags.transparent),
      });
      console.log(JSON.stringify({ ok: true, ...r }, null, 2));
      return;
    }

    case 'launch': {
      const r = await launchApp({ exe: flags.exe, port: portOf(flags), file: flags.file, profile: flags.profile });
      const st = await attach({ port: r.port, reload: true });
      st.cdp.close();
      console.log(JSON.stringify({ ok: true, port: r.port, pid: r.pid, reloaded: st.reloaded, url: r.targets.find((t) => t.type === 'page')?.url }, null, 2));
      return;
    }

    case 'attach': {
      const st = await attach({ port: portOf(flags), reload: false });
      st.cdp.close();
      console.log(JSON.stringify({ ok: true, port: st.port, reloaded: st.reloaded, url: st.target.url }, null, 2));
      return;
    }

    case 'status': {
      console.log(JSON.stringify({ ok: true, ...(await status({ port: portOf(flags) })) }, null, 2));
      return;
    }

    case 'apply':
    case 'open': {
      if (cmd === 'open' && !flags.file && !flags.input) throw new Error('open 需要 --file <x.drawio>');
      const xml = loadXml(flags.file ? { xml: flags.file } : flags);
      const port = portOf(flags);
      const applied = await applyXml({ port, xml });
      const result = { ok: true, port, applied: applied.applied, bytes: Buffer.byteLength(xml) };
      if (flags.save) {
        const saveAbs = path.resolve(String(flags.save));
        fs.mkdirSync(path.dirname(saveAbs), { recursive: true });
        fs.writeFileSync(saveAbs, xml, 'utf8');
        result.saved = saveAbs;
      }
      if (flags.shot) result.screenshot = await screenshot({ port, output: String(flags.shot) });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    case 'pull': {
      const xml = await pullXml({ port: portOf(flags) });
      if (flags.output) {
        const out = path.resolve(String(flags.output));
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, xml, 'utf8');
        console.log(JSON.stringify({ ok: true, output: out, bytes: Buffer.byteLength(xml) }, null, 2));
      } else {
        process.stdout.write(xml);
      }
      return;
    }

    case 'shot': {
      const r = await screenshot({ port: portOf(flags), output: req(flags, 'output') });
      console.log(JSON.stringify({ ok: true, ...r }, null, 2));
      return;
    }

    case 'mcp': {
      const mod = await import('./mcp.mjs');
      await mod.startMcpServer();
      return;
    }

    default:
      throw new Error(`未知命令: ${cmd}\n\n${USAGE}`);
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ ok: false, error: e?.message || String(e) }, null, 2));
  process.exitCode = 1;
});
