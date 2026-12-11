import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';

export const XVFB_BIN = '/usr/bin/Xvfb';
export const XDOTOOL_BIN = '/usr/bin/xdotool';

export function assert(condition, message) {
  if (!condition) {
    throw new Error(`E2E assertion failed: ${message}`);
  }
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

export function createFixtureHtmlApp() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>BYOK E2E Fixture App</title>
  </head>
  <body>
    <main>
      <h1>E2E Fixture App</h1>
      <label for="react-name">Display Name</label>
      <input id="react-name" type="text" value="" />
      <div id="react-echo">initial</div>

      <closed-widget id="widget"></closed-widget>
      <div id="shadow-echo">untouched</div>

      <iframe id="child-frame" src="/iframe-child" width="400" height="120"></iframe>
    </main>

    <script>
      (function () {
        // Emulate React's controlled input _valueTracker check
        const input = document.getElementById('react-name');
        const echo = document.getElementById('react-echo');
        let internalValue = '';
        const nativeDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        const tracker = {
          getValue: () => internalValue,
          setValue: (v) => { internalValue = String(v); },
          stopTracking: () => {}
        };
        input._valueTracker = tracker;
        Object.defineProperty(input, 'value', {
          configurable: true,
          get() { return nativeDesc.get.call(this); },
          set(val) {
            nativeDesc.set.call(this, val);
          }
        });
        input.addEventListener('input', () => {
          // React checks if tracker value differs from current DOM value
          const current = nativeDesc.get.call(input);
          if (tracker.getValue() !== current) {
            tracker.setValue(current);
            echo.textContent = current;
          }
        });

        class ClosedWidget extends HTMLElement {
          constructor() {
            super();
            const shadow = this.attachShadow({ mode: 'closed' });
            const btn = document.createElement('button');
            btn.id = 'shadow-btn';
            btn.type = 'button';
            btn.textContent = 'Shadow Trigger';
            btn.addEventListener('click', () => {
              document.getElementById('shadow-echo').textContent = 'shadow-clicked';
            });
            shadow.appendChild(btn);
          }
        }
        customElements.define('closed-widget', ClosedWidget);
      })();
    </script>
  </body>
</html>`;
}

export function createFixtureHtmlHitlDelete() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>BYOK E2E Delete Fixture</title>
  </head>
  <body>
    <button id="delete-btn" type="button">Delete Project</button>
    <div id="delete-echo">untouched</div>
    <script>
      document.getElementById('delete-btn').addEventListener('click', () => {
        document.getElementById('delete-echo').textContent = 'deleted';
      });
    </script>
  </body>
</html>`;
}

export function createFixtureHtmlHitlCheckout() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>BYOK E2E Checkout Fixture</title>
  </head>
  <body>
    <button id="checkout-btn" type="button">Pay Now $49.99</button>
    <div id="checkout-echo">untouched</div>
    <script>
      document.getElementById('checkout-btn').addEventListener('click', () => {
        document.getElementById('checkout-echo').textContent = 'paid';
      });
    </script>
  </body>
</html>`;
}

export function createFixtureHtmlIframe() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>BYOK E2E Iframe Child</title>
  </head>
  <body>
    <button id="iframe-btn" type="button">Iframe Action</button>
    <div id="iframe-echo">untouched</div>
    <script>
      document.getElementById('iframe-btn').addEventListener('click', () => {
        document.getElementById('iframe-echo').textContent = 'iframe-clicked';
      });
    </script>
  </body>
</html>`;
}

export function createFixtureHtmlDialog() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>BYOK E2E Dialog Fixture</title>
  </head>
  <body>
    <button id="trigger-dialog-btn" type="button">Trigger Dialogs</button>
    <div id="dialog-status">pending</div>
    <script>
      document.getElementById('trigger-dialog-btn').addEventListener('click', () => {
        const confirmed = window.confirm('Delete everything on this page?');
        window.alert('Blocking alert message');
        document.getElementById('dialog-status').textContent = 'confirm=' + String(confirmed);
      });
    </script>
  </body>
</html>`;
}

export function startFixtureServer() {
  const routes = new Map([
    ['/', createFixtureHtmlApp()],
    ['/app', createFixtureHtmlApp()],
    ['/iframe-child', createFixtureHtmlIframe()],
    ['/dialog', createFixtureHtmlDialog()],
    ['/hitl-delete', createFixtureHtmlHitlDelete()],
    ['/hitl-checkout', createFixtureHtmlHitlCheckout()],
  ]);

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const body = routes.get(reqUrl.pathname);
    if (!body) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind fixture HTTP server.'));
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

export async function killAndWait(proc, graceMs = 1500) {
  if (!proc || proc.exitCode !== null || proc.killed) {
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    let forceTimer;
    let killSettleTimer;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      clearTimeout(killSettleTimer);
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
        if (proc.exitCode === null) {
          proc.kill('SIGKILL');
        }
      } catch {
        // Ignore kill failures on already exited processes.
      }
      killSettleTimer = setTimeout(done, 250);
    }, graceMs);
  });
}

export async function startXvfbIfNeeded(resources) {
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
  const xvfb = spawn(
    XVFB_BIN,
    [display, '-screen', '0', '1280x900x24', '-nolisten', 'tcp'],
    {
      stdio: 'ignore',
      shell: false,
    },
  );
  resources.xvfbProc = xvfb;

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
      {
        timeoutMs: 8000,
        intervalMs: 100,
        label: `Xvfb socket ${display}`,
      },
    );
  } catch (err) {
    await killAndWait(xvfb);
    resources.xvfbProc = null;
    throw err;
  }

  return { display, process: xvfb };
}
