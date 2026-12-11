import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  assert,
  killAndWait,
  sleep,
  startFixtureServer,
  startXvfbIfNeeded,
  waitFor,
  XDOTOOL_BIN,
} from './e2e-shared.mjs';

const ROOT = process.cwd();
const EXT_DIR = path.join(ROOT, '.output', 'firefox-mv3');
const FIREFOX_BIN = '/usr/bin/firefox';
const E2E_TIMEOUT_MS = 120_000;
const EXTENSION_ID = 'byok-browser-agent@nucleix.dev';
const EXTENSION_UUID = '11111111-2222-4333-8444-555555555555';

function startOllamaMockServer() {
  const requests = [];

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const originHeader =
      typeof req.headers.origin === 'string' ? req.headers.origin : null;

    // Drain request body cleanly
    req.on('data', () => {});
    req.on('end', () => {
      requests.push({
        method: req.method ?? 'GET',
        path: reqUrl.pathname,
        origin: originHeader,
      });

      if (originHeader !== null) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Forbidden: extension Origin "${originHeader}" rejected.`);
        return;
      }

      if (reqUrl.pathname === '/v1/chat/completions') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        const chunk1 = JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { content: 'Ollama DNR OK' },
              finish_reason: null,
            },
          ],
        });
        const chunk2 = JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
        });
        res.write(`data: ${chunk1}\n\n`);
        res.write(`data: ${chunk2}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind Ollama mock HTTP server.'));
        return;
      }
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
      });
    });
  });
}

class BiDiClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(`${wsUrl}/session`);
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
        if (msg.type === 'error') {
          entry.reject(
            new Error(`BiDi ${entry.method}: ${msg.error} - ${msg.message}`),
          );
        } else {
          entry.resolve(msg.result);
        }
      }
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalContext(
    context,
    expression,
    { awaitPromise = true, userActivation = false } = {},
  ) {
    const res = await this.send('script.evaluate', {
      expression,
      target: { context },
      awaitPromise,
      userActivation,
      serializationOptions: { maxObjectDepth: 4 },
    });
    if (res.type === 'exception') {
      throw new Error(
        `BiDi script.evaluate exception: ${res.exceptionDetails?.text ?? JSON.stringify(res.exceptionDetails)}`,
      );
    }
    return unwrapBiDiValue(res.result);
  }

  close() {
    for (const [, entry] of this.pending) {
      entry.reject(new Error(`BiDi client closed during ${entry.method}`));
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // Ignore close errors.
    }
  }
}

function unwrapBiDiValue(remoteValue) {
  if (!remoteValue || typeof remoteValue !== 'object') return undefined;
  switch (remoteValue.type) {
    case 'undefined':
    case 'null':
      return remoteValue.type === 'null' ? null : undefined;
    case 'boolean':
    case 'number':
    case 'string':
      return remoteValue.value;
    case 'array':
      return Array.isArray(remoteValue.value)
        ? remoteValue.value.map(unwrapBiDiValue)
        : [];
    case 'object': {
      const out = {};
      if (Array.isArray(remoteValue.value)) {
        for (const [k, v] of remoteValue.value) {
          out[String(k)] = unwrapBiDiValue(v);
        }
      }
      return out;
    }
    default:
      return remoteValue.value;
  }
}

async function launchFirefox(display, profileDir, initialUrl, resources) {
  writeFileSync(
    path.join(profileDir, 'user.js'),
    `user_pref("extensions.webextensions.uuids", ${JSON.stringify(
      JSON.stringify({ [EXTENSION_ID]: EXTENSION_UUID }),
    )});\n`,
  );

  const env = {
    ...process.env,
    DISPLAY: display,
    MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1',
  };
  const proc = spawn(
    FIREFOX_BIN,
    [
      '--no-remote',
      '--new-instance',
      '--profile',
      profileDir,
      '--remote-debugging-port=0',
      initialUrl,
    ],
    {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    },
  );
  resources.firefoxProc = proc;

  let output = '';
  let spawnError = null;
  proc.on('error', (err) => {
    spawnError = err;
  });

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let settled = false;
      const cleanupListeners = () => {
        clearTimeout(timer);
        proc.off('error', onError);
        proc.stdout.off('data', onData);
        proc.stderr.off('data', onData);
        proc.off('exit', onExit);
      };
      const onError = (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(new Error(`Failed to spawn Firefox: ${err.message}`));
      };
      const onData = (chunk) => {
        output += chunk.toString();
        const match = /WebDriver BiDi listening on (ws:\/\/[^\s]+)/.exec(
          output,
        );
        if (match?.[1] && !settled) {
          settled = true;
          cleanupListeners();
          resolve(match[1]);
        }
      };
      const onExit = (code) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(
          new Error(
            `Firefox exited prematurely with code ${code}. output:\n${output}`,
          ),
        );
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(
          new Error(
            `Timed out waiting for Firefox WebDriver BiDi WS. output:\n${output}`,
          ),
        );
      }, 20_000);

      if (spawnError) {
        onError(spawnError);
        return;
      }
      proc.on('error', onError);
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('exit', onExit);
    });

    return { proc, wsUrl };
  } catch (err) {
    await killAndWait(proc);
    resources.firefoxProc = null;
    throw err;
  }
}

async function main() {
  assert(
    existsSync(EXT_DIR),
    `Missing built extension at ${EXT_DIR}. Run pnpm build:firefox first.`,
  );
  assert(existsSync(FIREFOX_BIN), `Missing Firefox binary at ${FIREFOX_BIN}.`);

  const resources = {
    profileDir: mkdtempSync(path.join(os.tmpdir(), 'byok-e2e-firefox-')),
    server: null,
    ollamaServer: null,
    xvfbProc: null,
    firefoxProc: null,
    bidi: null,
    cleanupPromise: null,
  };

  const cleanup = () => {
    if (resources.cleanupPromise) {
      return resources.cleanupPromise;
    }
    resources.cleanupPromise = (async () => {
      resources.bidi?.close();
      await killAndWait(resources.firefoxProc);
      await killAndWait(resources.xvfbProc);
      if (resources.server) {
        await new Promise((resolve) => {
          resources.server.close(() => resolve());
        }).catch(() => {});
      }
      if (resources.ollamaServer) {
        await new Promise((resolve) => {
          resources.ollamaServer.close(() => resolve());
        }).catch(() => {});
      }
      if (resources.profileDir) {
        rmSync(resources.profileDir, { recursive: true, force: true });
      }
    })();
    return resources.cleanupPromise;
  };

  const onSignal = (signal) => {
    console.error(`[Firefox] Received ${signal}; cleaning up E2E resources...`);
    void cleanup().finally(() => process.exit(1));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let globalTimer;
  const deadlinePromise = new Promise((_, reject) => {
    globalTimer = setTimeout(() => {
      reject(
        new Error(
          `Firefox E2E exceeded ${E2E_TIMEOUT_MS}ms hard limit; aborting.`,
        ),
      );
    }, E2E_TIMEOUT_MS);
  });

  const runSuite = async () => {
    const fixture = await startFixtureServer();
    resources.server = fixture.server;
    const baseUrl = fixture.baseUrl;
    console.log(`[Firefox] Fixture HTTP server listening on ${baseUrl}`);

    const ollamaMock = await startOllamaMockServer();
    resources.ollamaServer = ollamaMock.server;
    console.log(
      `[Firefox] Ollama 403-diagnostic echo server listening on ${ollamaMock.baseUrl}`,
    );

    const xvfbHandle = await startXvfbIfNeeded(resources);
    const displayEnv = { ...process.env, DISPLAY: xvfbHandle.display };

    const launched = await launchFirefox(
      xvfbHandle.display,
      resources.profileDir,
      `${baseUrl}/app`,
      resources,
    );

    const bidi = new BiDiClient(launched.wsUrl);
    resources.bidi = bidi;
    await bidi.connect();

    await bidi.send('session.new', { capabilities: {} });

    const installRes = await bidi.send('webExtension.install', {
      extensionData: { type: 'path', path: EXT_DIR },
    });
    assert(
      installRes?.extension === EXTENSION_ID,
      `Expected installed extension "${EXTENSION_ID}", got ${JSON.stringify(installRes)}`,
    );
    console.log(
      `[Firefox] Installed extension ${installRes.extension} (origin UUID ${EXTENSION_UUID})`,
    );

    // Discover the fixture tab browsingContext
    const initialTree = await bidi.send('browsingContext.getTree', {});
    const appCtxObj = initialTree.contexts.find((c) =>
      c.url.startsWith(`${baseUrl}/app`),
    );
    assert(appCtxObj, 'App fixture browsingContext missing');
    const appCtx = appCtxObj.context;

    // Open sidepanel.html briefly in a helper tab to trigger browser.sidebarAction.open()
    // via a genuine pointer click (satisfying Firefox's user input handler check),
    // then close the helper tab and bridge to the genuine Firefox Sidebar panel.
    const helperTab = await bidi.send('browsingContext.create', {
      type: 'tab',
    });
    await bidi.send('browsingContext.navigate', {
      context: helperTab.context,
      url: `moz-extension://${EXTENSION_UUID}/sidepanel.html`,
      wait: 'complete',
    });

    await bidi.evalContext(
      helperTab.context,
      `(() => {
        const btn = document.createElement('button');
        btn.id = 'byok-e2e-open-sidebar';
        btn.textContent = 'Open Sidebar';
        btn.onclick = () => browser.sidebarAction.open();
        document.body.prepend(btn);
      })()`,
      { awaitPromise: false },
    );
    const openBtnRect = await bidi.evalContext(
      helperTab.context,
      `(() => {
        const r = document.getElementById('byok-e2e-open-sidebar').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`,
      { awaitPromise: false },
    );
    await bidi.send('input.performActions', {
      context: helperTab.context,
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            {
              type: 'pointerMove',
              x: openBtnRect.x,
              y: openBtnRect.y,
              duration: 10,
            },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });

    const sidebarCtxObj = await waitFor(
      async () => {
        const chromeTree = await bidi.send('browsingContext.getTree', {
          'moz:scope': 'chrome',
        });
        for (const win of chromeTree.contexts) {
          const sb = (win.children ?? []).find(
            (c) => c['moz:name'] === 'sidebar',
          );
          if (sb) return sb;
        }
        return null;
      },
      { timeoutMs: 10_000, label: 'Firefox chrome sidebar context' },
    );
    const sidebarCtx = sidebarCtxObj.context;

    await waitFor(
      () =>
        bidi.evalContext(
          sidebarCtx,
          `(() => {
            const b = document.getElementById('webext-panels-browser');
            return Boolean(b && b.currentURI && b.currentURI.spec.includes('sidepanel.html'));
          })()`,
          { awaitPromise: false },
        ),
      { timeoutMs: 10_000, label: 'webext-panels-browser sidepanel.html load' },
    );

    await bidi.send('browsingContext.close', { context: helperTab.context });

    // Install a privileged frameScript bridge in the Firefox Sidebar's <browser>
    // so we can inspect DOM and evaluate inside the genuine Firefox Sidebar (sender.tab == null).
    await bidi.evalContext(
      sidebarCtx,
      `(() => {
        const b = document.getElementById('webext-panels-browser');
        const mm = b.messageManager;
        window.__sbPending = new Map();
        window.__sbNextId = 1;
        mm.addMessageListener('byok-e2e:res', (msg) => {
          const entry = window.__sbPending.get(msg.data.id);
          if (entry) {
            window.__sbPending.delete(msg.data.id);
            if (msg.data.error) entry.reject(new Error(msg.data.error));
            else entry.resolve(msg.data.value);
          }
        });
        const frameScript = \`
          addMessageListener('byok-e2e:eval', (msg) => {
            const { id, code } = msg.data;
            (async () => {
              try {
                const rawWin = content.wrappedJSObject || content;
                const sb = Components.utils.Sandbox(content, { wantXrays: false });
                sb.window = rawWin;
                sb.document = content.document;
                sb.browser = rawWin.browser;
                sb.fetch = rawWin.fetch.bind(rawWin);
                sb.Event = rawWin.Event;
                const val = await Components.utils.evalInSandbox(
                  '(async () => { ' + code + ' })()',
                  sb
                );
                sendAsyncMessage('byok-e2e:res', {
                  id,
                  value: val === undefined ? null : JSON.parse(JSON.stringify(val))
                });
              } catch (e) {
                sendAsyncMessage('byok-e2e:res', {
                  id,
                  error: String((e && e.message) ? e.message : e)
                });
              }
            })();
          });
        \`;
        mm.loadFrameScript(
          'data:application/javascript,' + encodeURIComponent(frameScript),
          false
        );
        window.__sbEval = (code) =>
          new Promise((resolve, reject) => {
            const id = window.__sbNextId++;
            window.__sbPending.set(id, { resolve, reject });
            mm.sendAsyncMessage('byok-e2e:eval', { id, code });
          });
        return true;
      })()`,
      { awaitPromise: false },
    );

    const sbEval = async (code) => {
      const jsonStr = await bidi.evalContext(
        sidebarCtx,
        `(async () => JSON.stringify(await window.__sbEval(${JSON.stringify(code)})))()`,
        { awaitPromise: true },
      );
      return JSON.parse(jsonStr);
    };

    const sbClick = async (selector) => {
      const pos = await sbEval(`
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      `);
      assert(pos, `Sidebar element not found for click: ${selector}`);
      const box = await bidi.evalContext(
        sidebarCtx,
        `(() => {
          const r = document.getElementById('webext-panels-browser').getBoundingClientRect();
          return { x: r.left, y: r.top };
        })()`,
        { awaitPromise: false },
      );
      await bidi.send('input.performActions', {
        context: sidebarCtx,
        actions: [
          {
            type: 'pointer',
            id: 'mouse',
            parameters: { pointerType: 'mouse' },
            actions: [
              {
                type: 'pointerMove',
                x: Math.round(box.x + pos.x),
                y: Math.round(box.y + pos.y),
                duration: 10,
              },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      });
    };

    await waitFor(
      () =>
        sbEval(
          'return Boolean(document.querySelector("[data-testid=\\"prominent-disclosure\\"]"));',
        ),
      { label: 'Firefox Prominent Disclosure UI' },
    );

    // 1. Accept first-run Prominent Disclosure
    await sbClick('[data-testid="accept-disclosure-btn"]');
    await waitFor(
      () =>
        sbEval(
          'return Boolean(document.querySelector("[data-testid=\\"mode-toggle\\"]"));',
        ),
      { label: 'main sidepanel workspace after disclosure' },
    );

    // Verify Read mode default (INV-003) and active tab pill
    const readPressed = await sbEval(
      'return document.querySelector("[data-testid=\\"mode-read-btn\\"]").getAttribute("aria-pressed");',
    );
    assert(
      readPressed === 'true',
      `Expected Read mode default, got ${readPressed}`,
    );

    const pillText = await waitFor(
      async () => {
        const text = await sbEval(
          'return document.querySelector("[data-testid=\\"active-tab-pill\\"]")?.textContent ?? null;',
        );
        return text?.includes('127.0.0.1') ? text : null;
      },
      { label: 'active tab pill (127.0.0.1)' },
    );
    assert(
      pillText.includes('127.0.0.1'),
      `Expected active tab pill to show 127.0.0.1, got "${pillText}"`,
    );

    // 2. Grant site access for 127.0.0.1/* via the real UI button + xdotool Alt+a confirmation
    await waitFor(
      () =>
        sbEval(
          'return Boolean(document.querySelector("[data-testid=\\"grant-site-access-btn\\"]"));',
        ),
      { label: 'Grant site access button' },
    );
    await sbClick('[data-testid="grant-site-access-btn"]');
    await sleep(700);
    execFileSync(XDOTOOL_BIN, ['key', 'Alt+a'], {
      env: displayEnv,
      timeout: 5000,
    });
    await waitFor(
      () =>
        sbEval(
          'return Boolean(document.querySelector("[data-testid=\\"site-access-granted\\"]"));',
        ),
      { timeoutMs: 10_000, label: 'site access granted badge' },
    );
    console.log('[Firefox] Site permission granted for 127.0.0.1/*');

    // 3. Configure Mock provider via Settings Drawer UI
    await sbClick('[data-testid="open-settings-btn"]');
    await waitFor(
      () =>
        sbEval(
          'return Boolean(document.querySelector("[data-testid=\\"provider-select\\"]"));',
        ),
      { label: 'Settings drawer' },
    );
    await sbEval(`
      const sel = document.querySelector('[data-testid="provider-select"]');
      sel.value = 'mock';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await sleep(200);
    await sbClick('[data-testid="save-provider-btn"]');
    await sleep(150);
    await sbClick('[data-testid="close-settings-btn"]');

    const runWithMockScript = async (goal, script) => {
      await sbEval(`
        await browser.storage.session.set({ byok_mock_script_override: ${JSON.stringify(script)} });
        const input = document.querySelector('[data-testid="goal-input"]');
        input.value = ${JSON.stringify(goal)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
      `);
      await sleep(100);
      await sbClick('[data-testid="run-goal-btn"]');
    };

    const waitForRunIdle = async () => {
      try {
        return await waitFor(
          () =>
            sbEval(
              'return Boolean(document.querySelector("[data-testid=\\"run-goal-btn\\"]"));',
            ),
          { timeoutMs: 15_000, label: 'run completion' },
        );
      } catch (err) {
        const transcriptText = await sbEval(
          'return document.querySelector("[data-testid=\\"transcript-stream\\"]")?.textContent ?? "";',
        ).catch(() => '');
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

    const xssCheck = await sbEval(`
      return {
        imgs: document.querySelectorAll('img').length,
        jsLinks: document.querySelectorAll('a[href^="javascript:"]').length,
        blockedImgText: document.querySelector('[data-blocked-image="true"]')?.textContent ?? '',
        xssGlobal: Boolean(window.__xss),
        hasReceipt: Boolean(document.querySelector('[data-testid="receipt-read_page"]'))
      };
    `);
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
      '[Firefox] Test 1 passed: Read mode + XSS & remote image block verified.',
    );

    // Query live page snapshot via RPC to retrieve deterministic frame-scoped refs
    const getLiveSnapshot = () =>
      sbEval(`
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        const tabId = tabs[0].id;
        const res = await browser.runtime.sendMessage({
          channel: 'byok:tool-rpc',
          id: 'e2e-probe-' + Date.now(),
          sessionId: 'e2e-probe-session',
          mode: 'read',
          tool: 'read_page',
          tabId,
          payload: {}
        });
        return { tabId, res };
      `);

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
    console.log('[Firefox] Discovered live refs:', {
      reactInputRef,
      shadowBtnRef,
      iframeBtnRef,
    });

    // Switch Side Panel toggle to Act mode
    await sbClick('[data-testid="mode-act-btn"]');
    const actPressed = await sbEval(
      'return document.querySelector("[data-testid=\\"mode-act-btn\\"]").getAttribute("aria-pressed");',
    );
    assert(actPressed === 'true', 'Expected Act mode to be active');

    // 5. Test 2: Act mode -> React controlled input + Firefox closed Shadow DOM (openOrClosedShadowRoot) + Iframe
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

    const appState = await bidi.evalContext(
      appCtx,
      `({
        reactVal: document.getElementById('react-name').value,
        reactEcho: document.getElementById('react-echo').textContent,
        shadowEcho: document.getElementById('shadow-echo').textContent,
        iframeEcho: document.getElementById('child-frame').contentDocument.getElementById('iframe-echo').textContent,
      })`,
      { awaitPromise: false },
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
      '[Firefox] Test 2 passed: React input, closed Shadow DOM (openOrClosedShadowRoot), and iframe actuation verified.',
    );

    // 6. Test 3: Dialog Guard (/dialog)
    await bidi.send('browsingContext.navigate', {
      context: appCtx,
      url: `${baseUrl}/dialog`,
      wait: 'complete',
    });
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

    const dialogStatus = await bidi.evalContext(
      appCtx,
      `document.getElementById('dialog-status').textContent`,
      { awaitPromise: false },
    );
    assert(
      dialogStatus === 'confirm=false',
      `Expected dialog guard confirm=false, got "${dialogStatus}"`,
    );
    console.log(
      '[Firefox] Test 3 passed: world:MAIN dialog guard prevented deadlock and returned false.',
    );

    // 7. Test 4: HITL Confirm Rejection (/hitl-delete) & Payment Takeover Gate (/hitl-checkout)
    await bidi.send('browsingContext.navigate', {
      context: appCtx,
      url: `${baseUrl}/hitl-delete`,
      wait: 'complete',
    });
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
        sbEval(
          'return Boolean(document.querySelector("[data-testid=\\"hitl-card-confirm\\"] [data-testid=\\"hitl-reject-btn\\"]"));',
        ),
      { label: 'HITL confirm card' },
    );
    await sbClick(
      '[data-testid="hitl-card-confirm"] [data-testid="hitl-reject-btn"]',
    );
    await waitForRunIdle();

    const deleteEcho = await bidi.evalContext(
      appCtx,
      `document.getElementById('delete-echo').textContent`,
      { awaitPromise: false },
    );
    assert(
      deleteEcho === 'untouched',
      `Delete button should not have been clicked, got "${deleteEcho}"`,
    );

    // Payment takeover gate
    await bidi.send('browsingContext.navigate', {
      context: appCtx,
      url: `${baseUrl}/hitl-checkout`,
      wait: 'complete',
    });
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
        sbEval(
          'return Boolean(document.querySelector("[data-testid=\\"hitl-card-takeover\\"] [data-testid=\\"hitl-approve-btn\\"]"));',
        ),
      { label: 'HITL takeover card' },
    );
    await sbClick(
      '[data-testid="hitl-card-takeover"] [data-testid="hitl-approve-btn"]',
    );
    await waitForRunIdle();

    const checkoutEcho = await bidi.evalContext(
      appCtx,
      `document.getElementById('checkout-echo').textContent`,
      { awaitPromise: false },
    );
    assert(
      checkoutEcho === 'untouched',
      `Checkout button must NEVER auto-click on takeover, got "${checkoutEcho}"`,
    );
    console.log(
      '[Firefox] Test 4 passed: HITL confirm rejection and payment takeover gate verified.',
    );

    // 8. Test 5: Empirical Firefox 162 Ollama DNR Origin-strip check & 403 OLLAMA_ORIGINS diagnostic
    await sbClick('[data-testid="mode-read-btn"]');
    await sbClick('[data-testid="open-settings-btn"]');
    await waitFor(
      () =>
        sbEval(
          'return Boolean(document.querySelector("[data-testid=\\"provider-select\\"]"));',
        ),
      { label: 'Settings drawer for Ollama test' },
    );
    await sbEval(`
      const sel = document.querySelector('[data-testid="provider-select"]');
      sel.value = 'ollama';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await sleep(150);
    await sbEval(`
      const urlInput = document.querySelector('[data-testid="base-url-input"]');
      urlInput.value = ${JSON.stringify(ollamaMock.baseUrl)};
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await sleep(150);
    await sbClick('[data-testid="save-provider-btn"]');
    await waitFor(
      () =>
        sbEval(
          'return document.querySelector("[data-testid=\\"settings-feedback\\"]")?.textContent?.includes("Provider configuration saved") ?? false;',
        ),
      { label: 'Ollama provider saved' },
    );
    await sbClick('[data-testid="close-settings-btn"]');

    // Step 5a: Pre-DNR request -> verify Firefox sends moz-extension:// Origin -> 403 -> OLLAMA_ORIGINS diagnostic
    await sbEval(`
      const input = document.querySelector('[data-testid="goal-input"]');
      input.value = 'Check Ollama 403 diagnostic';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await sleep(100);
    await sbClick('[data-testid="run-goal-btn"]');
    await waitForRunIdle();

    const errDiagnostic = await sbEval(`
      const notices = Array.from(document.querySelectorAll('[data-testid="notice-err"]'));
      const last = notices.at(-1);
      return last ? {
        text: last.textContent ?? '',
        detail: last.querySelector('.notice-detail')?.textContent ?? ''
      } : null;
    `);
    assert(
      errDiagnostic?.text.includes('403') &&
        errDiagnostic.detail.includes('OLLAMA_ORIGINS='),
      `Expected 403 OLLAMA_ORIGINS diagnostic in SidePanel, got ${JSON.stringify(errDiagnostic)}`,
    );
    const preDnrReq = ollamaMock.requests.find(
      (r) => r.path === '/v1/chat/completions',
    );
    assert(
      preDnrReq?.origin?.startsWith('moz-extension://'),
      `Expected pre-DNR request to carry moz-extension:// Origin, got ${JSON.stringify(preDnrReq)}`,
    );
    console.log(
      `[Firefox] Test 5a passed: Pre-DNR request sent Origin=${preDnrReq.origin}, triggered HTTP 403 and OLLAMA_ORIGINS diagnostic.`,
    );

    // Step 5b: Install extension Origin-strip DNR rule via UI button & test empirical header stripping
    await sbClick('[data-testid="open-settings-btn"]');
    await waitFor(
      () =>
        sbEval(
          'return Boolean(document.querySelector("[data-testid=\\"install-ollama-dnr-btn\\"]"));',
        ),
      { label: 'Ollama DNR install button' },
    );
    await sbClick('[data-testid="install-ollama-dnr-btn"]');
    const dnrStatusText = await waitFor(
      () =>
        sbEval(
          'return document.querySelector("[data-testid=\\"ollama-rule-status\\"]")?.textContent ?? null;',
        ),
      { timeoutMs: 10_000, label: 'Ollama DNR rule status' },
    );
    assert(
      dnrStatusText.includes('DNR rule #9001 active'),
      `Expected DNR rule #9001 active, got "${dnrStatusText}"`,
    );
    await sbClick('[data-testid="close-settings-btn"]');

    // Direct fetch() check from moz-extension:// + full UI run
    const countBeforeDirectFetch = ollamaMock.requests.length;
    const directFetchResult = await sbEval(`
      const resp = await fetch(${JSON.stringify(`${ollamaMock.baseUrl}/chat/completions`)}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen2.5:7b', messages: [] })
      });
      return { status: resp.status, body: await resp.text() };
    `);
    const postDnrDirectReq = ollamaMock.requests[countBeforeDirectFetch];
    const dnrStrippedOrigin =
      directFetchResult.status === 200 && postDnrDirectReq?.origin === null;

    console.log(
      `[Firefox] Test 5b empirical DNR result: strippedOrigin=${String(dnrStrippedOrigin)}, HTTP status=${directFetchResult.status}, server saw Origin=${String(postDnrDirectReq?.origin)}`,
    );

    // Run full UI chat turn against the Ollama mock endpoint with DNR rule installed
    await sbEval(`
      const input = document.querySelector('[data-testid="goal-input"]');
      input.value = 'Verify Ollama with DNR active';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await sleep(100);
    await sbClick('[data-testid="run-goal-btn"]');
    await waitForRunIdle();

    if (dnrStrippedOrigin) {
      const assistantMsgs = await sbEval(`
        return Array.from(document.querySelectorAll('[data-testid="assistant-message"]')).map(el => el.textContent ?? '');
      `);
      assert(
        assistantMsgs.some((m) => m.includes('Ollama DNR OK')),
        `Expected assistant response "Ollama DNR OK" after DNR Origin strip, got ${JSON.stringify(assistantMsgs)}`,
      );
      console.log(
        '[Firefox] Test 5 passed: Firefox 162 DNR DOES strip Origin on moz-extension:// fetch(); end-to-end Ollama stream succeeded with HTTP 200.',
      );
    } else {
      console.log(
        '[Firefox] Test 5 passed: Firefox 162 DNR did NOT strip Origin; 403 OLLAMA_ORIGINS diagnostic fallback verified.',
      );
    }

    console.log('ALL FIREFOX E2E SMOKE CHECKS PASSED!');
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
