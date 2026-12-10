import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CDP, listTargets, sleep } from './cdp.mjs';
import { DEFAULT_PORT, launchApp, resolveExe } from './drawio.mjs';

const OPEN_TIMEOUT_MS = 12_000;
const REQUEST_TIMEOUT_MS = 2_000;
const opening = new Map();

function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function nativeTargets(targets, exe, port) {
  const editorUrl = pathToFileURL(path.join(
    path.dirname(exe), 'resources', 'app.asar', 'drawio', 'src', 'main', 'webapp', 'index.html',
  )).href;
  return targets.filter(target => {
    if (target.type !== 'page' || !target.webSocketDebuggerUrl || !target.url || !target.id) return false;
    try {
      const editor = new URL(target.url);
      editor.search = '';
      editor.hash = '';
      const socket = new URL(target.webSocketDebuggerUrl);
      return pathKey(editor.href) === pathKey(editorUrl)
        && socket.protocol === 'ws:'
        && socket.hostname === '127.0.0.1'
        && Number(socket.port) === port
        && socket.pathname === '/devtools/page/' + target.id;
    } catch {
      return false;
    }
  });
}

async function readNativeFile(target) {
  let cdp;
  try {
    cdp = await CDP.connect(target.webSocketDebuggerUrl, REQUEST_TIMEOUT_MS);
    const prototype = await cdp.send('Runtime.evaluate', {
      expression: 'typeof App === "function" ? App.prototype : null',
      objectGroup: 'verify-open',
    }, REQUEST_TIMEOUT_MS);
    if (!prototype.result?.objectId) return null;

    // Native windows are already loaded at this point. Find the live App without
    // installing the legacy hook or reloading any renderer.
    const instances = await cdp.send('Runtime.queryObjects', {
      prototypeObjectId: prototype.result.objectId,
      objectGroup: 'verify-open',
    }, REQUEST_TIMEOUT_MS);
    const file = await cdp.send('Runtime.callFunctionOn', {
      objectId: instances.objects.objectId,
      functionDeclaration: `function() {
        const app = this.find(item => item.editor?.graph?.container?.isConnected && item.getCurrentFile);
        const current = app?.getCurrentFile();
        if (!current?.opened || !current.fileObject?.path) return null;
        return {path: current.fileObject.path, title: current.getTitle(), modified: current.isModified()};
      }`,
      returnByValue: true,
    }, REQUEST_TIMEOUT_MS);
    return file.result?.value ?? null;
  } catch {
    // A new renderer can be between navigation and loading its document.
    return null;
  } finally {
    if (cdp) {
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'verify-open' }, REQUEST_TIMEOUT_MS).catch(() => {});
      cdp.close();
    }
  }
}

async function findOpenFile(targets, exe, port, file) {
  const filename = pathKey(path.basename(file));
  const matches = nativeTargets(targets, exe, port).filter(
    target => pathKey(target.title ?? '').includes(filename),
  );
  const states = await Promise.all(matches.map(readNativeFile));
  for (const [index, state] of states.entries()) {
    if (state?.path && pathKey(path.normalize(state.path)) === pathKey(file)) {
      return { targetId: matches[index].id, title: state.title, modified: state.modified };
    }
  }
  return null;
}

function sendNativeOpen(exe, profile, port, file) {
  // The Electron app's normal second-instance handler opens a new native window.
  const child = spawn(exe, [
    '--user-data-dir=' + profile,
    '--remote-debugging-port=' + port,
    '--remote-debugging-address=127.0.0.1',
    file,
  ], { detached: true, stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function openAndVerify({ exe, port, file, profile }) {
  const existing = await listTargets(port).catch(() => null);
  if (existing) {
    if (!nativeTargets(existing, exe, port).length) {
      throw new Error(`端口 ${port} 上没有此 draw.io 安装的桌面窗口。请检查受控窗口配置后重试。`);
    }
    const found = await findOpenFile(existing, exe, port, file);
    if (found) return { opened: true, verified: true, file, reused: true, ...found };
    await sendNativeOpen(exe, profile, port, file);
  } else {
    await launchApp({ exe, port, file, profile, waitMs: OPEN_TIMEOUT_MS });
  }

  const deadline = Date.now() + OPEN_TIMEOUT_MS;
  do {
    const targets = await listTargets(port).catch(() => []);
    const found = await findOpenFile(targets, exe, port, file);
    if (found) return { opened: true, verified: true, file, reused: false, ...found };
    await sleep(200);
  } while (Date.now() < deadline);
  throw new Error(`未能确认 draw.io 已打开 ${file}。若桌面有打开或保存对话框，请处理后重试。`);
}

/** Open a named .drawio file through the native CLI and verify its full path. */
export async function openPlannedDocument({
  file, exe, port = DEFAULT_PORT,
  profile = path.join(process.env.LOCALAPPDATA || '.', 'drawio-mcp-bridge'),
} = {}) {
  if (typeof file !== 'string' || path.extname(file).toLowerCase() !== '.drawio') {
    throw new Error('需要已存在的 .drawio 文件路径');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效的调试端口');
  const absoluteFile = await realpath(file);
  if (!(await stat(absoluteFile)).isFile()) throw new Error('需要已存在的 .drawio 文件路径');
  const absoluteExe = await realpath(resolveExe(exe));
  const absoluteProfile = path.resolve(profile);
  const key = `${port}:${pathKey(absoluteProfile)}:${pathKey(absoluteFile)}`;
  let task = opening.get(key);
  if (!task) {
    task = openAndVerify({ exe: absoluteExe, port, file: absoluteFile, profile: absoluteProfile })
      .finally(() => opening.delete(key));
    opening.set(key, task);
  }
  return await task;
}
