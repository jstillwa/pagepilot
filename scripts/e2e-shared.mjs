import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const XVFB_BIN = '/usr/bin/Xvfb';
export const XDOTOOL_BIN = '/usr/bin/xdotool';

export function assert(condition, message) {
  if (!condition) throw new Error(`E2E assertion failed: ${message}`);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  fn,
  { timeoutMs = 15_000, intervalMs = 150, label = 'condition' } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : '';
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`,
  );
}

export function wrapFixtureHtml(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>${title}</title></head><body>${body}</body></html>`;
}

function createFixtureHtmlApp() {
  const script = `(function(){
    const input = document.getElementById('react-name');
    const echo = document.getElementById('react-echo');
    let internalValue = '';
    const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    const tracker = { getValue: () => internalValue, setValue: (v) => { internalValue = String(v); }, stopTracking: () => {} };
    input._valueTracker = tracker;
    Object.defineProperty(input, 'value', { configurable: true, get() { return d.get.call(this); }, set(v) { d.set.call(this, v); } });
    input.addEventListener('input', () => {
      const cur = d.get.call(input);
      if (tracker.getValue() !== cur) { tracker.setValue(cur); echo.textContent = cur; }
    });
    customElements.define('closed-widget', class extends HTMLElement {
      constructor() {
        super();
        const b = document.createElement('button');
        b.id = 'shadow-btn'; b.type = 'button'; b.textContent = 'Shadow Trigger';
        b.addEventListener('click', () => { document.getElementById('shadow-echo').textContent = 'shadow-clicked'; });
        this.attachShadow({ mode: 'closed' }).appendChild(b);
      }
    });
  })();`;
  return wrapFixtureHtml(
    'BYOK E2E Fixture App',
    `<main><h1>E2E Fixture App</h1><label for="react-name">Display Name</label><input id="react-name" type="text" value="" /><div id="react-echo">initial</div><closed-widget id="widget"></closed-widget><div id="shadow-echo">untouched</div><iframe id="child-frame" src="/iframe-child" width="400" height="120"></iframe></main><script>${script}</script>`,
  );
}

function btnFixture(title, pfx, text, after) {
  return wrapFixtureHtml(
    `BYOK E2E ${title}`,
    `<button id="${pfx}-btn" type="button">${text}</button><div id="${pfx}-echo">untouched</div><script>document.getElementById('${pfx}-btn').addEventListener('click',()=>{document.getElementById('${pfx}-echo').textContent='${after}';});</script>`,
  );
}

export function listenLocalHttpServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local HTTP server.'));
        return;
      }
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

export function startFixtureServer() {
  const appHtml = createFixtureHtmlApp();
  const dialogHtml = wrapFixtureHtml(
    'BYOK E2E Dialog Fixture',
    `<button id="trigger-dialog-btn" type="button">Trigger Dialogs</button><div id="dialog-status">pending</div><script>document.getElementById('trigger-dialog-btn').addEventListener('click',()=>{const c=window.confirm('Delete everything on this page?');window.alert('Blocking alert message');document.getElementById('dialog-status').textContent='confirm='+String(c);});</script>`,
  );
  const routes = new Map([
    ['/', appHtml],
    ['/app', appHtml],
    ['/dialog', dialogHtml],
    [
      '/iframe-child',
      btnFixture('Iframe Child', 'iframe', 'Iframe Action', 'iframe-clicked'),
    ],
    [
      '/hitl-delete',
      btnFixture('Delete Fixture', 'delete', 'Delete Project', 'deleted'),
    ],
    [
      '/hitl-checkout',
      btnFixture('Checkout Fixture', 'checkout', 'Pay Now $49.99', 'paid'),
    ],
  ]);
  return listenLocalHttpServer((req, res) => {
    const body = routes.get(
      new URL(req.url || '/', 'http://127.0.0.1').pathname,
    );
    res.writeHead(body ? 200 : 404, {
      'Content-Type': `${body ? 'text/html' : 'text/plain'}; charset=utf-8`,
    });
    res.end(body ?? 'Not found');
  });
}

export async function killAndWait(proc, graceMs = 1500) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  await new Promise((resolve) => {
    let settled = false;
    let forceTimer;
    let killTimer;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      clearTimeout(killTimer);
      resolve();
    };
    proc.once('exit', done);
    try {
      proc.kill('SIGTERM');
    } catch {
      done();
      return;
    }
    forceTimer = setTimeout(() => {
      try {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      } catch {}
      killTimer = setTimeout(done, 250);
    }, graceMs);
  });
}

export async function startXvfbIfNeeded(lifecycle) {
  if (process.env.DISPLAY) {
    return { display: process.env.DISPLAY, process: null };
  }
  if (!existsSync(XVFB_BIN)) {
    throw new Error('DISPLAY is unset and /usr/bin/Xvfb is not installed.');
  }
  let displayNum = 95;
  while (existsSync(`/tmp/.X11-unix/X${displayNum}`) && displayNum < 190) {
    displayNum += 1;
  }
  const display = `:${displayNum}`;
  const args = [display, '-screen', '0', '1280x900x24', '-nolisten', 'tcp'];
  const xvfb = spawn(XVFB_BIN, args, { stdio: 'ignore', shell: false });
  lifecycle.trackProc(xvfb);
  let spawnError = null;
  xvfb.on('error', (err) => {
    spawnError = err;
  });
  try {
    await waitFor(
      () => {
        if (spawnError) throw spawnError;
        if (xvfb.exitCode !== null) {
          throw new Error(`Xvfb exited prematurely with code ${xvfb.exitCode}`);
        }
        return existsSync(`/tmp/.X11-unix/X${displayNum}`);
      },
      { timeoutMs: 8000, intervalMs: 100, label: `Xvfb socket ${display}` },
    );
  } catch (err) {
    await killAndWait(xvfb);
    throw err;
  }
  return { display, process: xvfb };
}

export async function spawnAndWaitForWsUrl({
  binary,
  args,
  env,
  wsRegex,
  label,
  timeoutMs = 20_000,
  lifecycle,
}) {
  const proc = spawn(binary, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  });
  lifecycle?.trackProc(proc);
  let output = '';
  let onProcError = () => {};
  proc.on('error', (err) => onProcError(err));

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        onProcError = () => {};
        proc.stdout?.off('data', onData);
        proc.stderr?.off('data', onData);
        proc.off('exit', onExit);
        if (err) reject(err);
        else resolve(val);
      };
      onProcError = (err) =>
        finish(new Error(`Failed to spawn ${label}: ${err.message}`));
      const onData = (chunk) => {
        output += chunk.toString();
        const match = wsRegex.exec(output);
        if (match?.[1]) finish(null, match[1]);
      };
      const onExit = (code) =>
        finish(new Error(`${label} exited (${code}). output:\n${output}`));
      const timer = setTimeout(
        () =>
          finish(
            new Error(`Timed out waiting for ${label} WS. output:\n${output}`),
          ),
        timeoutMs,
      );
      proc.stdout?.on('data', onData);
      proc.stderr?.on('data', onData);
      proc.on('exit', onExit);
    });
    return { proc, wsUrl };
  } catch (err) {
    await killAndWait(proc);
    throw err;
  }
}

export function createWsRpcClient(wsUrl, { label = 'WS', parseError } = {}) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  let closed = false;
  const pending = new Map();

  const rejectAll = (reason) => {
    if (pending.size === 0) return;
    const entries = [...pending.values()];
    pending.clear();
    for (const e of entries) {
      e.reject(new Error(`${reason} during ${e.method}`));
    }
  };

  return {
    async connect() {
      await new Promise((resolve, reject) => {
        const done = (err) => {
          for (const [ev, fn] of entries) ws.removeEventListener(ev, fn);
          err ? reject(err) : resolve();
        };
        const entries = Object.entries({
          open: () => done(),
          error: (e) =>
            done(new Error(`${label} WS connect error: ${String(e)}`)),
          close: (ev) =>
            done(new Error(`${label} WS closed before open (${ev.code})`)),
        });
        for (const [ev, fn] of entries)
          ws.addEventListener(ev, fn, { once: true });
      });

      ws.addEventListener('message', (event) => {
        const msg = JSON.parse(String(event.data));
        if (!msg.id || !pending.has(msg.id)) return;
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        const errMsg = parseError?.(msg, entry.method);
        errMsg ? entry.reject(new Error(errMsg)) : entry.resolve(msg.result);
      });
      ws.addEventListener('close', (ev) => {
        closed = true;
        rejectAll(`${label} WS closed unexpectedly (code=${ev.code})`);
      });
      ws.addEventListener('error', () => {
        closed = true;
        rejectAll(`${label} WS error`);
      });
    },

    send(method, params = {}, extra = undefined) {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(
          new Error(`${label} WS closed (cannot send ${method})`),
        );
      }
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject, method });
        try {
          ws.send(JSON.stringify({ id, method, params, ...(extra ?? {}) }));
        } catch (err) {
          pending.delete(id);
          reject(err);
        }
      });
    },

    close() {
      closed = true;
      rejectAll(`${label} client closed`);
      try {
        ws.close();
      } catch {}
    },
  };
}

export async function withE2ELifecycle(
  { label, tmpPrefix, timeoutMs = 120_000 },
  runFn,
) {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  const closables = [];
  const procs = [];
  const servers = [];
  let cleanupPromise = null;

  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      for (const c of closables) {
        try {
          c.close();
        } catch {}
      }
      for (const p of [...procs].reverse()) await killAndWait(p);
      for (const s of servers) {
        await new Promise((r) => s.close(() => r())).catch(() => {});
      }
      rmSync(tmpDir, { recursive: true, force: true });
    })();
    return cleanupPromise;
  };

  const onSignal = (signal) => {
    console.error(`[${label}] Received ${signal}; cleaning up...`);
    void cleanup().finally(() => process.exit(1));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let globalTimer;
  const deadlinePromise = new Promise((_, reject) => {
    globalTimer = setTimeout(
      () =>
        reject(new Error(`${label} E2E exceeded ${timeoutMs}ms hard limit`)),
      timeoutMs,
    );
  });

  const track = (list) => (item) => {
    list.push(item);
    return item;
  };
  const lifecycle = {
    tmpDir,
    trackClosable: track(closables),
    trackProc: track(procs),
    trackServer: track(servers),
  };

  try {
    await Promise.race([runFn(lifecycle), deadlinePromise]);
  } finally {
    clearTimeout(globalTimer);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}
