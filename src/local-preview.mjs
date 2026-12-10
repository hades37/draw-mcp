import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveExe } from './drawio.mjs';

const run = promisify(execFile);

export async function renderLocalPreview(xml) {
  const exe = resolveExe();
  const temp = await mkdtemp(path.join(tmpdir(), 'drawio-refine-'));
  const input = path.join(temp, 'page.drawio');
  const output = path.join(temp, 'preview.png');
  try {
    await writeFile(input, xml);
    await run(exe, [
      '--disable-update', '-x', '-f', 'png', '--theme', 'light',
      '--size', 'diagram', '-b', '16', '-o', output, input,
    ], { windowsHide: true, timeout: 25_000, maxBuffer: 1024 * 1024 });
    const png = await readFile(output);
    if (png.length < 33 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
        png.toString('ascii', 12, 16) !== 'IHDR') throw new Error('桌面版未生成有效的 PNG 预览');
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    if (!width || !height) throw new Error('预览宽度或高度无效');
    return { png, width, height, aspectRatio: width / height };
  } finally {
    for (const file of [input, output]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(temp);
  }
}
