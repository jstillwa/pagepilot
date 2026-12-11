import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const EXT_DIR = path.join(ROOT, '.output', 'chrome-mv3');
const CHROME_BIN = '/usr/bin/google-chrome';
const XVFB_BIN = '/usr/bin/Xvfb';
const XDOTOOL_BIN = '/usr/bin/xdotool';
const E2E_TIMEOUT_MS = 120_000;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`E2E assertion failed: ${message}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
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

function createFixtureHtmlApp() {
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

function createFixtureHtmlHitlDelete() {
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

function createFixtureHtmlHitlCheckout() {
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

function createFixtureHtmlIframe() {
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

function createFixtureHtmlDialog() {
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

function startFixtureServer() {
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
    server.on('error', reject);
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

async function startXvfbIfNeeded(resources) {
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

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener(
        'error',
        (err) => reject(new Error(String(err))),
        { once: true },
      );
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    });
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }),
      );
    });
  }

  async attachTarget(targetId) {
    const res = await this.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    await this.send('Runtime.enable', {}, res.sessionId);
    return res.sessionId;
  }

  async eval(
    sessionId,
    expression,
    { userGesture = false, awaitPromise = true } = {},
  ) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        userGesture,
        awaitPromise,
        returnByValue: true,
      },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`,
      );
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore close errors.
    }
  }
}

async function killAndWait(proc, graceMs = 1500) {
  if (!proc || proc.exitCode !== null || proc.killed) {
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };
    proc.once('exit', done);
    try {
      proc.kill('SIGTERM');
    } catch {
      done();
      return;
    }
    const forceTimer = setTimeout(() => {
      try {
        if (proc.exitCode === null) {
          proc.kill('SIGKILL');
        }
      } catch {
        // Ignore kill failures on already exited processes.
      }
      setTimeout(done, 250);
    }, graceMs);
  });
}

async function launchChrome(display, userDataDir, initialUrl, resources) {
  const env = { ...process.env, DISPLAY: display };
  const chrome = spawn(
    CHROME_BIN,
    [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      '--enable-unsafe-extension-debugging',
      `--user-data-dir=${userDataDir}`,
      initialUrl,
    ],
    {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    },
  );
  resources.chromeProc = chrome;

  let stderr = '';
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Error(
            `Timed out waiting for Chrome DevTools WS. stderr:\n${stderr}`,
          ),
        );
      }, 20_000);

      chrome.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Failed to spawn Chrome: ${err.message}`));
      });

      chrome.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (match?.[1] && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      chrome.on('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(
            `Chrome exited prematurely with code ${code}. stderr:\n${stderr}`,
          ),
        );
      });
    });

    return { chrome, wsUrl };
  } catch (err) {
    await killAndWait(chrome);
    resources.chromeProc = null;
    throw err;
  }
}

async function main() {
  assert(
    existsSync(EXT_DIR),
    `Missing built extension at ${EXT_DIR}. Run pnpm build:chrome first.`,
  );
  assert(existsSync(CHROME_BIN), `Missing Chrome binary at ${CHROME_BIN}.`);

  const resources = {
    userDataDir: mkdtempSync(path.join(os.tmpdir(), 'byok-e2e-chrome-')),
    server: null,
    xvfbProc: null,
    chromeProc: null,
    cdp: null,
    cleanupPromise: null,
  };

  const cleanup = () => {
    if (resources.cleanupPromise) {
      return resources.cleanupPromise;
    }
    resources.cleanupPromise = (async () => {
      resources.cdp?.close();
      await killAndWait(resources.chromeProc);
      await killAndWait(resources.xvfbProc);
      if (resources.server) {
        await new Promise((resolve) => {
          resources.server.close(() => resolve());
        }).catch(() => {});
      }
      if (resources.userDataDir) {
        rmSync(resources.userDataDir, { recursive: true, force: true });
      }
    })();
    return resources.cleanupPromise;
  };

  const onSignal = (signal) => {
    console.error(`Received ${signal}; cleaning up E2E resources...`);
    void cleanup().finally(() => process.exit(1));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let globalTimer;
  const deadlinePromise = new Promise((_, reject) => {
    globalTimer = setTimeout(() => {
      reject(
        new Error(`E2E exceeded ${E2E_TIMEOUT_MS}ms hard limit; aborting.`),
      );
    }, E2E_TIMEOUT_MS);
  });

  const runSuite = async () => {
    const fixture = await startFixtureServer();
    resources.server = fixture.server;
    const baseUrl = fixture.baseUrl;
    console.log(`Fixture HTTP server listening on ${baseUrl}`);

    const xvfbHandle = await startXvfbIfNeeded(resources);
    const displayEnv = { ...process.env, DISPLAY: xvfbHandle.display };

    const launched = await launchChrome(
      xvfbHandle.display,
      resources.userDataDir,
      `${baseUrl}/app`,
      resources,
    );

    const cdp = new CdpClient(launched.wsUrl);
    resources.cdp = cdp;
    await cdp.connect();

    const loadRes = await cdp.send('Extensions.loadUnpacked', {
      path: EXT_DIR,
    });
    const extId = loadRes.id;
    assert(
      typeof extId === 'string' && extId.length > 0,
      'Extensions.loadUnpacked did not return extension ID',
    );
    console.log(`Loaded extension ID: ${extId}`);

    const devToolsHost = new URL(launched.wsUrl).host;
    const swTarget = await waitFor(
      async () => {
        const targets = await (
          await fetch(`http://${devToolsHost}/json/list`)
        ).json();
        return targets.find(
          (t) => t.type === 'service_worker' && t.url.includes(extId),
        );
      },
      { label: 'extension service worker' },
    );
    assert(swTarget, 'Extension background service worker target missing');

    // Open sidepanel.html briefly in a tab to invoke chrome.sidePanel.open() with userGesture: true,
    // then close that helper tab so we attach to the genuine Chrome Side Panel target.
    const helperTab = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${extId}/sidepanel.html`,
    });
    const helperSid = await cdp.attachTarget(helperTab.targetId);
    await waitFor(
      () => cdp.eval(helperSid, 'Boolean(chrome?.sidePanel?.open)'),
      { label: 'helper sidepanel ready' },
    );
    await cdp.eval(
      helperSid,
      `(async () => {
        const win = await chrome.windows.getCurrent();
        await chrome.sidePanel.open({ windowId: win.id });
        return true;
      })()`,
      { userGesture: true },
    );
    await cdp.send('Target.closeTarget', { targetId: helperTab.targetId });

    const sidepanelTarget = await waitFor(
      async () => {
        const targets = await (
          await fetch(`http://${devToolsHost}/json/list`)
        ).json();
        return targets.find(
          (t) =>
            t.type === 'page' &&
            t.url === `chrome-extension://${extId}/sidepanel.html`,
        );
      },
      { label: 'native Chrome Side Panel target' },
    );

    const spSid = await cdp.attachTarget(sidepanelTarget.id);
    await waitFor(
      () =>
        cdp.eval(
          spSid,
          'Boolean(document.querySelector("[data-testid=\\"prominent-disclosure\\"]"))',
        ),
      { label: 'Prominent Disclosure UI' },
    );

    // 1. Accept first-run Prominent Disclosure
    await cdp.eval(
      spSid,
      'document.querySelector("[data-testid=\\"accept-disclosure-btn\\"]").click()',
      {
        userGesture: true,
      },
    );
    await waitFor(
      () =>
        cdp.eval(
          spSid,
          'Boolean(document.querySelector("[data-testid=\\"mode-toggle\\"]"))',
        ),
      { label: 'main sidepanel workspace after disclosure' },
    );

    // Verify Read mode default (INV-003) and active tab pill
    const readPressed = await cdp.eval(
      spSid,
      'document.querySelector("[data-testid=\\"mode-read-btn\\"]").getAttribute("aria-pressed")',
    );
    assert(
      readPressed === 'true',
      `Expected Read mode default, got ${readPressed}`,
    );

    const pillText = await waitFor(
      async () => {
        const text = await cdp.eval(
          spSid,
          'document.querySelector("[data-testid=\\"active-tab-pill\\"]")?.textContent',
        );
        return text?.includes('127.0.0.1') ? text : null;
      },
      { label: 'active tab pill (127.0.0.1)' },
    );
    assert(
      pillText.includes('127.0.0.1'),
      `Expected active tab pill to show 127.0.0.1, got "${pillText}"`,
    );

    // 2. Grant site access for 127.0.0.1/* via the real UI button + xdotool prompt confirmation
    await waitFor(
      () =>
        cdp.eval(
          spSid,
          'Boolean(document.querySelector("[data-testid=\\"grant-site-access-btn\\"]"))',
        ),
      { label: 'Grant site access button' },
    );
    const permPromise = cdp.eval(
      spSid,
      `(() => {
        document.querySelector("[data-testid=\\"grant-site-access-btn\\"]").click();
        return true;
      })()`,
      { userGesture: true },
    );
    await permPromise;
    await sleep(700);
    execFileSync(XDOTOOL_BIN, ['key', 'Tab', 'Return'], {
      env: displayEnv,
      timeout: 5000,
    });
    await waitFor(
      () =>
        cdp.eval(
          spSid,
          'Boolean(document.querySelector("[data-testid=\\"site-access-granted\\"]"))',
        ),
      { timeoutMs: 10_000, label: 'site access granted badge' },
    );
    console.log('Site permission granted for 127.0.0.1/*');

    // 3. Configure Mock provider via Settings Drawer UI
    await cdp.eval(
      spSid,
      'document.querySelector("[data-testid=\\"open-settings-btn\\"]").click()',
      {
        userGesture: true,
      },
    );
    await waitFor(
      () =>
        cdp.eval(
          spSid,
          'Boolean(document.querySelector("[data-testid=\\"provider-select\\"]"))',
        ),
      { label: 'Settings drawer' },
    );
    await cdp.eval(
      spSid,
      `(() => {
        const sel = document.querySelector("[data-testid=\\"provider-select\\"]");
        sel.value = "mock";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      })()`,
    );
    await sleep(200);
    await cdp.eval(
      spSid,
      'document.querySelector("[data-testid=\\"save-provider-btn\\"]").click()',
    );
    await cdp.eval(
      spSid,
      'document.querySelector("[data-testid=\\"close-settings-btn\\"]").click()',
    );

    // Helper to drive a UI run with a session MockScript override
    const runWithMockScript = async (goal, script) => {
      await cdp.eval(
        spSid,
        `(async () => {
          await chrome.storage.session.set({ byok_mock_script_override: ${JSON.stringify(script)} });
          const input = document.querySelector("[data-testid=\\"goal-input\\"]");
          input.value = ${JSON.stringify(goal)};
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`,
      );
      await sleep(100);
      await cdp.eval(
        spSid,
        'document.querySelector("[data-testid=\\"run-goal-btn\\"]").click()',
        {
          userGesture: true,
        },
      );
    };

    const waitForRunIdle = async () => {
      try {
        return await waitFor(
          () =>
            cdp.eval(
              spSid,
              'Boolean(document.querySelector("[data-testid=\\"run-goal-btn\\"]"))',
            ),
          { timeoutMs: 15_000, label: 'run completion' },
        );
      } catch (err) {
        const transcriptText = await cdp
          .eval(
            spSid,
            'document.querySelector("[data-testid=\\"transcript-stream\\"]")?.textContent ?? ""',
          )
          .catch(() => '');
        throw new Error(
          `${err.message} | SidePanel transcript: ${transcriptText}`,
        );
      }
    };

    // 4. Test 1 (Read Mode + XSS/Remote-Image Guard)
    await runWithMockScript('Inspect page safely', {
      turns: [
        {
          toolCalls: [{ id: 'm1', name: 'read_page', arguments: {} }],
          finishReason: 'tool_calls',
        },
        {
          text: 'Summary ![leak](https://evil.example/leak.png) and [bad](javascript:alert(1)) <script>window.__xss=1</script>',
          finishReason: 'stop',
        },
      ],
    });
    await waitForRunIdle();

    const xssCheck = await cdp.eval(
      spSid,
      `(() => ({
        imgs: document.querySelectorAll('img').length,
        jsLinks: document.querySelectorAll('a[href^="javascript:"]').length,
        blockedImgText: document.querySelector('[data-blocked-image="true"]')?.textContent ?? '',
        xssGlobal: Boolean(window.__xss),
        hasReceipt: Boolean(document.querySelector('[data-testid="receipt-read_page"]'))
      }))()`,
    );
    assert(
      xssCheck.imgs === 0,
      `Expected 0 <img> elements, got ${xssCheck.imgs}`,
    );
    assert(
      xssCheck.jsLinks === 0,
      `Expected 0 javascript: links, got ${xssCheck.jsLinks}`,
    );
    assert(
      xssCheck.blockedImgText.includes('Remote image blocked'),
      'Expected blocked image placeholder',
    );
    assert(xssCheck.xssGlobal === false, 'XSS script executed!');
    assert(xssCheck.hasReceipt, 'Expected read_page receipt');
    console.log(
      'Test 1 passed: Read mode + XSS & remote image block verified.',
    );

    // Query live page snapshot via RPC to retrieve deterministic frame-scoped refs for Test 2 & Test 4
    const getLiveSnapshot = async () =>
      cdp.eval(
        spSid,
        `(async () => {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          const tabId = tabs[0].id;
          const res = await chrome.runtime.sendMessage({
            channel: 'byok:tool-rpc',
            id: 'e2e-probe-' + Date.now(),
            sessionId: 'e2e-probe-session',
            mode: 'read',
            tool: 'read_page',
            tabId,
            payload: {}
          });
          return { tabId, res };
        })()`,
      );

    const probe1 = await getLiveSnapshot();
    assert(
      probe1.res?.ok === true,
      `Probe read_page failed: ${JSON.stringify(probe1)}`,
    );
    const elements = probe1.res.result.elements;
    const findRef = (matcher) => {
      const el = elements.find(matcher);
      assert(
        el,
        `Could not find element in snapshot: ${JSON.stringify(elements.map((e) => ({ ref: e.ref, name: e.name, tag: e.tag, shadow: e.shadowMode })))}`,
      );
      return el.ref;
    };

    const reactInputRef = findRef(
      (e) => e.name.includes('Display Name') || e.tag === 'input',
    );
    const shadowBtnRef = findRef((e) => e.name.includes('Shadow Trigger'));
    const iframeBtnRef = findRef((e) => e.name.includes('Iframe Action'));
    console.log('Discovered live refs:', {
      reactInputRef,
      shadowBtnRef,
      iframeBtnRef,
    });

    // Switch Side Panel toggle to Act mode
    await cdp.eval(
      spSid,
      'document.querySelector("[data-testid=\\"mode-act-btn\\"]").click()',
    );
    const actPressed = await cdp.eval(
      spSid,
      'document.querySelector("[data-testid=\\"mode-act-btn\\"]").getAttribute("aria-pressed")',
    );
    assert(actPressed === 'true', 'Expected Act mode to be active');

    // 5. Test 2: Act mode -> React controlled input + Closed Shadow DOM + Iframe
    await runWithMockScript(
      'Fill React input, click closed Shadow DOM button, and click iframe button',
      {
        turns: [
          {
            toolCalls: [{ id: 'a1', name: 'read_page', arguments: {} }],
            finishReason: 'tool_calls',
          },
          {
            toolCalls: [
              {
                id: 'a2',
                name: 'type_text',
                arguments: { ref: reactInputRef, text: 'Alice' },
              },
              { id: 'a3', name: 'click', arguments: { ref: shadowBtnRef } },
              { id: 'a4', name: 'click', arguments: { ref: iframeBtnRef } },
            ],
            finishReason: 'tool_calls',
          },
          { text: 'Completed DOM interactions.', finishReason: 'stop' },
        ],
      },
    );
    await waitForRunIdle();

    const targetsList = await (
      await fetch(`http://${devToolsHost}/json/list`)
    ).json();
    const appTarget = targetsList.find(
      (t) => t.type === 'page' && t.url.startsWith(`${baseUrl}/app`),
    );
    assert(appTarget, 'App fixture target missing');

    const appSid = await cdp.attachTarget(appTarget.id);

    const appState = await cdp.eval(
      appSid,
      `({
        reactVal: document.getElementById('react-name').value,
        reactEcho: document.getElementById('react-echo').textContent,
        shadowEcho: document.getElementById('shadow-echo').textContent,
        iframeEcho: document.getElementById('child-frame').contentDocument.getElementById('iframe-echo').textContent,
      })`,
    );
    assert(
      appState.reactVal === 'Alice' && appState.reactEcho === 'Alice',
      `React input failed: ${JSON.stringify(appState)}`,
    );
    assert(
      appState.shadowEcho === 'shadow-clicked',
      `Closed Shadow DOM click failed: ${appState.shadowEcho}`,
    );
    assert(
      appState.iframeEcho === 'iframe-clicked',
      `Iframe click failed: ${appState.iframeEcho}`,
    );
    console.log(
      'Test 2 passed: React input, closed Shadow DOM, and iframe actuation verified.',
    );

    // 6. Test 3: Dialog Guard (/dialog)
    await cdp.send('Page.navigate', { url: `${baseUrl}/dialog` }, appSid);
    await waitFor(
      async () => {
        const ready = await cdp.eval(
          appSid,
          'document.readyState === "complete" && location.pathname === "/dialog"',
        );
        return ready;
      },
      { label: '/dialog navigation' },
    );
    await sleep(400);

    const dialogProbe = await getLiveSnapshot();
    const dialogBtnRef = dialogProbe.res.result.elements.find((e) =>
      e.name.includes('Trigger Dialogs'),
    )?.ref;
    assert(dialogBtnRef, 'Missing Trigger Dialogs button ref');

    await runWithMockScript('Trigger dialogs safely', {
      turns: [
        {
          toolCalls: [{ id: 'd1', name: 'read_page', arguments: {} }],
          finishReason: 'tool_calls',
        },
        {
          toolCalls: [
            { id: 'd2', name: 'click', arguments: { ref: dialogBtnRef } },
          ],
          finishReason: 'tool_calls',
        },
        { text: 'Dialog handled safely.', finishReason: 'stop' },
      ],
    });
    await waitForRunIdle();

    const dialogStatus = await cdp.eval(
      appSid,
      `document.getElementById('dialog-status').textContent`,
    );
    assert(
      dialogStatus === 'confirm=false',
      `Expected dialog guard confirm=false, got "${dialogStatus}"`,
    );
    console.log(
      'Test 3 passed: world:MAIN dialog guard prevented deadlock and returned false.',
    );

    // 7. Test 4: HITL Confirm Rejection (/hitl-delete) & Payment Takeover Gate (/hitl-checkout)
    await cdp.send('Page.navigate', { url: `${baseUrl}/hitl-delete` }, appSid);
    await waitFor(
      () =>
        cdp.eval(
          appSid,
          'document.readyState === "complete" && location.pathname === "/hitl-delete"',
        ),
      { label: 'navigate to /hitl-delete' },
    );
    await sleep(400);

    const deleteProbe = await getLiveSnapshot();
    const deleteBtnRef = deleteProbe.res.result.elements.find((e) =>
      e.name.includes('Delete Project'),
    )?.ref;
    assert(deleteBtnRef, 'Missing Delete Project button ref');

    await runWithMockScript('Attempt destructive delete', {
      turns: [
        {
          toolCalls: [{ id: 'h1', name: 'read_page', arguments: {} }],
          finishReason: 'tool_calls',
        },
        {
          toolCalls: [
            { id: 'h2', name: 'click', arguments: { ref: deleteBtnRef } },
          ],
          finishReason: 'tool_calls',
        },
        { text: 'Respected rejection.', finishReason: 'stop' },
      ],
    });

    await waitFor(
      () =>
        cdp.eval(
          spSid,
          'Boolean(document.querySelector("[data-testid=\\"hitl-card-confirm\\"] [data-testid=\\"hitl-reject-btn\\"]"))',
        ),
      { label: 'HITL confirm card' },
    );
    await cdp.eval(
      spSid,
      'document.querySelector("[data-testid=\\"hitl-card-confirm\\"] [data-testid=\\"hitl-reject-btn\\"]").click()',
      { userGesture: true },
    );
    await waitForRunIdle();

    const deleteEcho = await cdp.eval(
      appSid,
      `document.getElementById('delete-echo').textContent`,
    );
    assert(
      deleteEcho === 'untouched',
      `Delete button should not have been clicked, got "${deleteEcho}"`,
    );

    // Payment takeover gate
    await cdp.send(
      'Page.navigate',
      { url: `${baseUrl}/hitl-checkout` },
      appSid,
    );
    await waitFor(
      () =>
        cdp.eval(
          appSid,
          'document.readyState === "complete" && location.pathname === "/hitl-checkout"',
        ),
      { label: 'navigate to /hitl-checkout' },
    );
    await sleep(400);

    const checkoutProbe = await getLiveSnapshot();
    const checkoutBtnRef = checkoutProbe.res.result.elements.find((e) =>
      e.name.includes('Pay Now'),
    )?.ref;
    assert(checkoutBtnRef, 'Missing Pay Now button ref');

    await runWithMockScript('Attempt payment checkout', {
      turns: [
        {
          toolCalls: [{ id: 'p1', name: 'read_page', arguments: {} }],
          finishReason: 'tool_calls',
        },
        {
          toolCalls: [
            { id: 'p2', name: 'click', arguments: { ref: checkoutBtnRef } },
          ],
          finishReason: 'tool_calls',
        },
        { text: 'Takeover acknowledged.', finishReason: 'stop' },
      ],
    });

    await waitFor(
      () =>
        cdp.eval(
          spSid,
          'Boolean(document.querySelector("[data-testid=\\"hitl-card-takeover\\"] [data-testid=\\"hitl-approve-btn\\"]"))',
        ),
      { label: 'HITL takeover card' },
    );
    await cdp.eval(
      spSid,
      'document.querySelector("[data-testid=\\"hitl-card-takeover\\"] [data-testid=\\"hitl-approve-btn\\"]").click()',
      { userGesture: true },
    );
    await waitForRunIdle();

    const checkoutEcho = await cdp.eval(
      appSid,
      `document.getElementById('checkout-echo').textContent`,
    );
    assert(
      checkoutEcho === 'untouched',
      `Checkout button must NEVER auto-click on takeover, got "${checkoutEcho}"`,
    );
    console.log(
      'Test 4 passed: HITL confirm rejection and payment takeover gate verified.',
    );

    console.log('ALL CHROME E2E SMOKE CHECKS PASSED!');
  };

  try {
    await Promise.race([runSuite(), deadlinePromise]);
  } finally {
    clearTimeout(globalTimer);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
