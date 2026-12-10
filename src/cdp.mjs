// CDP 客户端：连接 draw.io 渲染进程，注入钩子拿到 EditorUi 实例。
// 零依赖，依赖 Node >= 22（内置 fetch / WebSocket）。

const RPC_TIMEOUT = 60000;

const HOOK_SOURCE = `(function () {
  if (window.__drawioBridgeHooked) return;
  window.__drawioBridgeHooked = true;
  var waited = 0;
  var timer = setInterval(function () {
    waited += 20;
    var proto = window.EditorUi && window.EditorUi.prototype;
    if (proto) {
      if (!proto.__drawioBridgeInit) {
        proto.__drawioBridgeInit = true;
        var orig = proto.init;
        proto.init = function () {
          window.__drawioUi = this;
          try { window.__drawioGraph = this.editor && this.editor.graph; } catch (e) {}
          return orig ? orig.apply(this, arguments) : undefined;
        };
      }
      clearInterval(timer);
    }
    if (waited > 30000) clearInterval(timer);
  }, 20);
})();`;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
    ws.addEventListener('message', (ev) => this.#onMessage(ev));
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP 连接已断开'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl, timeout = 10000) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接 CDP WebSocket 超时')), timeout);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('CDP WebSocket 错误: ' + (e.message || 'unknown'))); }, { once: true });
    });
    return new CDP(ws);
  }

  #onMessage(ev) {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`${p.method} 失败: ${msg.error.message} (code ${msg.error.code})`));
      else p.resolve(msg.result);
      return;
    }
  }

  send(method, params = {}, timeout = RPC_TIMEOUT) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已断开'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error('页面脚本异常: ' + (d.exception?.description || d.text || JSON.stringify(d)));
    }
    return res.result?.value;
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

export async function listTargets(port, { retries = 1, delay = 500 } = {}) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      if (i < retries - 1) await sleep(delay);
    }
  }
  throw new Error(`无法访问 http://127.0.0.1:${port}/json/list: ${lastErr?.message || 'unknown'}`);
}

function isDiagramTarget(target) {
  return target.type === 'page' && Boolean(target.webSocketDebuggerUrl) &&
    /^file:.*(?:draw\.io|drawio).*index\.html/i.test(target.url);
}

export function findDiagramTarget(targets) {
  return targets.find(isDiagramTarget) ?? null;
}

async function connectToTarget(port, target, timeout) {
  const wsUrl = new URL(target.webSocketDebuggerUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(wsUrl.hostname) || Number(wsUrl.port) !== Number(port)) throw new Error('拒绝非本机调试目标');
  return CDP.connect(target.webSocketDebuggerUrl, timeout);
}

export async function connectToApp(port = 9333) {
  const targets = (await listTargets(port)).filter(isDiagramTarget);
  if (!targets.length) throw new Error(`端口 ${port} 上没有可用的 draw.io 页面目标`);

  // Opening a planned document can put another native window first in CDP's list.
  // Keep existing live-edit tools attached to the editor that initialized the bridge.
  if (targets.length > 1) {
    for (const target of targets) {
      let cdp;
      let attached = false;
      try {
        cdp = await connectToTarget(port, target, 1000);
        const response = await cdp.send('Runtime.evaluate', {
          expression: 'Boolean(window.__drawioUi?.editor?.graph)', returnByValue: true,
        }, 1000);
        attached = response.result?.value === true;
        if (attached) return { cdp, target };
      } catch {
        // A window can disappear between listing and connecting.
      } finally {
        if (!attached) cdp?.close();
      }
    }
  }
  return { cdp: await connectToTarget(port, targets[0]), target: targets[0] };
}

/**
 * 确保页面里存在 __drawioUi。若当前页面没装钩子（例如 draw.io 是普通方式启动的），
 * 注入初始化脚本并 reload 一次以捕获实例；reload 后当前未保存的图会被清空，
 * 因此默认只在实例缺失时执行，且调用方可传 reload:false 拒绝 reload。
 */
export async function ensureEditor(cdp, { reload = false, timeout = 30000 } = {}) {
  const state = async () => {
    try { return await cdp.evaluate('typeof window.__drawioUi'); } catch { return 'error'; }
  };
  if ((await state()) === 'object') return { attached: true, reloaded: false };

  if (!reload) {
    throw new Error('当前 draw.io 进程没有可用的控制钩子，且已禁用 reload。请先执行 attach/launch，或关闭 draw.io 后用 launch 重新启动。');
  }

  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK_SOURCE });
  await cdp.send('Page.reload', { ignoreCache: false });

  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if ((await state()) === 'object') return { attached: true, reloaded: true };
    await sleep(250);
  }
  throw new Error(`等待编辑器实例超时（${timeout}ms）。确认 draw.io 窗口仍在运行且未被对话框阻塞。`);
}
