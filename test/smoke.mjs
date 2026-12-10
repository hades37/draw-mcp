#!/usr/bin/env node
// 冒烟测试：离线生成+导出必测；在线部分在检测到 CDP 端口时才测。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { specToDrawio } from '../src/spec.mjs';
import { exportFile, status, DEFAULT_PORT } from '../src/drawio.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'out', 'smoke');
fs.mkdirSync(outDir, { recursive: true });

let failed = 0;
const ok = (name, detail) => console.log(`PASS  ${name}${detail ? ' — ' + detail : ''}`);
const bad = (name, err) => { failed++; console.log(`FAIL  ${name} — ${err?.message || err}`); };

// 1. 规格 -> XML
let xml;
try {
  const spec = JSON.parse(fs.readFileSync(path.join(root, 'examples', 'architecture.json'), 'utf8'));
  xml = specToDrawio(spec);
  const vertices = (xml.match(/vertex="1"/g) || []).length;
  const edges = (xml.match(/edge="1"/g) || []).length;
  if (vertices !== 8 || edges !== 7) throw new Error(`节点/边数量异常: ${vertices}/${edges}`);
  fs.writeFileSync(path.join(outDir, 'smoke.drawio'), xml, 'utf8');
  ok('spec -> mxfile', `${vertices} 节点 / ${edges} 边, ${Buffer.byteLength(xml)} 字节`);
} catch (e) { bad('spec -> mxfile', e); }

// 2. 导出 PNG
if (xml) {
  try {
    const p = path.join(outDir, 'smoke.png');
    const r = await exportFile({ input: path.join(outDir, 'smoke.drawio'), output: p, format: 'png' });
    if (r.bytes < 1000) throw new Error(`PNG 太小: ${r.bytes} 字节`);
    ok('export png', `${r.bytes} 字节`);
  } catch (e) { bad('export png', e); }
}

// 3. 在线（可选）
try {
  const st = await status({ port: DEFAULT_PORT });
  if (!st.attached) throw new Error('未挂上编辑器实例');
  ok('live status', `cells=${st.cells} file=${st.file?.title}`);
} catch (e) {
  console.log(`SKIP  live status — 没有可用的 draw.io 调试实例（先 node src/cli.mjs launch）: ${e.message}`);
}

process.exit(failed ? 1 : 0);
