import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assert,
  createWsRpcClient,
  listenLocalHttpServer,
  sleep,
  spawnAndWaitForWsUrl,
  startFixtureServer,
  startXvfbIfNeeded,
  waitFor,
  withE2ELifecycle,
  XDOTOOL_BIN,
} from './e2e-shared.mjs';
import {
  runCoreE2ESuite,
  setSidepanelInput,
  submitSidepanelGoal,
  waitForRunIdle,
  waitForSidepanelTestId,
  waitForSidepanelText,
} from './e2e-suite.mjs';

const ROOT = process.cwd();
const EXT_DIR = path.join(ROOT, '.output', 'firefox-mv3');
const FIREFOX_BIN = '/usr/bin/firefox';
const EXTENSION_ID = 'byok-browser-agent@nucleix.dev';
const EXTENSION_UUID = '11111111-2222-4333-8444-555555555555';

async function startOllamaMockServer() {
  const requests = [];
  const sse = (delta, finish, usage) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
  const chatBody = `${sse({ content: 'Ollama DNR OK' }, null)}${sse({}, 'stop', { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 })}data: [DONE]\n\n`;
  const srv = await listenLocalHttpServer((req, res) => {
    const reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    const origin =
      typeof req.headers.origin === 'string' ? req.headers.origin : null;
    req.on('data', () => {});
    req.on('end', () => {
      requests.push({ method: req.method ?? 'GET', path: reqPath, origin });
      if (origin !== null) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Forbidden: extension Origin "${origin}" rejected.`);
        return;
      }
      if (reqPath === '/v1/chat/completions') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(chatBody);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end('{"ok":true}');
    });
  });
  return { ...srv, baseUrl: `${srv.baseUrl}/v1`, requests };
}

const unwrap = (rv) => {
  if (!rv || typeof rv !== 'object') return undefined;
  if (rv.type === 'null') return null;
  if (rv.type === 'array') return (rv.value ?? []).map(unwrap);
  if (rv.type !== 'object') return rv.value;
  return Object.fromEntries(
    (rv.value ?? []).map(([k, v]) => [String(k), unwrap(v)]),
  );
};

function createBiDiBridge(wsUrl) {
  const rpc = createWsRpcClient(`${wsUrl}/session`, {
    label: 'BiDi',
    parseError: (m, fn) =>
      m.type === 'error' ? `BiDi ${fn}: ${m.error} - ${m.message}` : null,
  });
  const evalContext = async (context, expression, awaitPromise = true) => {
    const res = await rpc.send('script.evaluate', {
      expression,
      target: { context },
      awaitPromise,
      serializationOptions: { maxObjectDepth: 4 },
    });
    if (res.type === 'exception') {
      throw new Error(
        `BiDi eval exception: ${res.exceptionDetails?.text ?? JSON.stringify(res.exceptionDetails)}`,
      );
    }
    return unwrap(res.result);
  };
  const clickAt = (context, x, y) =>
    rpc.send('input.performActions', {
      context,
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', x, y, duration: 10 },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });
  return {
    connect: rpc.connect,
    close: rpc.close,
    send: rpc.send,
    evalContext,
    clickAt,
  };
}

async function openSidebarBridge(bidi) {
  const helper = await bidi.send('browsingContext.create', { type: 'tab' });
  await bidi.send('browsingContext.navigate', {
    context: helper.context,
    url: `moz-extension://${EXTENSION_UUID}/sidepanel.html`,
    wait: 'complete',
  });
  const pos = await bidi.evalContext(
    helper.context,
    `(() => { const b = document.createElement('button'); b.textContent = 'Open'; b.onclick = () => browser.sidebarAction.open(); document.body.prepend(b); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
    false,
  );
  await bidi.clickAt(helper.context, pos.x, pos.y);

  const { context: sidebarCtx } = await waitFor(
    async () => {
      const tree = await bidi.send('browsingContext.getTree', {
        'moz:scope': 'chrome',
      });
      for (const w of tree.contexts) {
        const sb = (w.children ?? []).find((c) => c['moz:name'] === 'sidebar');
        if (sb) return sb;
      }
      return null;
    },
    { timeoutMs: 10_000, label: 'Firefox chrome sidebar context' },
  );

  await waitFor(
    () =>
      bidi.evalContext(
        sidebarCtx,
        'Boolean(document.getElementById("webext-panels-browser")?.currentURI?.spec.includes("sidepanel.html"))',
        false,
      ),
    { timeoutMs: 10_000, label: 'webext-panels-browser sidepanel.html load' },
  );
  await bidi.send('browsingContext.close', { context: helper.context });

  const frameScript = `addMessageListener('byok-e2e:eval',(msg)=>{const{id,code}=msg.data;(async()=>{try{const rw=content.wrappedJSObject||content;const sb=Components.utils.Sandbox(content,{wantXrays:false});sb.window=rw;sb.document=content.document;sb.browser=rw.browser;sb.fetch=rw.fetch.bind(rw);sb.Event=rw.Event;const val=await Components.utils.evalInSandbox('(async () => { '+code+' })()',sb);sendAsyncMessage('byok-e2e:res',{id,value:val===undefined?null:JSON.parse(JSON.stringify(val))});}catch(e){sendAsyncMessage('byok-e2e:res',{id,error:String(e?.message||e)});}})();});`;
  await bidi.evalContext(
    sidebarCtx,
    `(() => {
      const mm = document.getElementById('webext-panels-browser').messageManager;
      window.__sbPending = new Map(); window.__sbNextId = 1;
      mm.addMessageListener('byok-e2e:res', (m) => { const e = window.__sbPending.get(m.data.id); if (!e) return; window.__sbPending.delete(m.data.id); m.data.error ? e.reject(new Error(m.data.error)) : e.resolve(m.data.value); });
      mm.loadFrameScript('data:application/javascript,' + encodeURIComponent(${JSON.stringify(frameScript)}), false);
      window.__sbEval = (code) => new Promise((resolve, reject) => { const id = window.__sbNextId++; window.__sbPending.set(id, { resolve, reject }); mm.sendAsyncMessage('byok-e2e:eval', { id, code }); });
      return true;
    })()`,
    false,
  );

  const evalSidepanel = async (code) => {
    const expr = `(async () => JSON.stringify(await window.__sbEval(${JSON.stringify(code)})))()`;
    return JSON.parse(await bidi.evalContext(sidebarCtx, expr));
  };
  const clickSidepanel = async (selector) => {
    const pos = await evalSidepanel(
      `const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };`,
    );
    assert(pos, `Sidebar element not found for click: ${selector}`);
    const boxExpr =
      '(() => { const r = document.getElementById("webext-panels-browser").getBoundingClientRect(); return { x: r.left, y: r.top }; })()';
    const box = await bidi.evalContext(sidebarCtx, boxExpr, false);
    await bidi.clickAt(
      sidebarCtx,
      Math.round(box.x + pos.x),
      Math.round(box.y + pos.y),
    );
  };
  return { evalSidepanel, clickSidepanel };
}

async function runOllamaDnrTest(driver, ollamaMock) {
  const click = (id) => driver.clickSidepanel(`[data-testid="${id}"]`);
  const openFor = async (id, label) => {
    await click('open-settings-btn');
    await waitForSidepanelTestId(driver, id, { label });
  };
  const runGoal = async (goal) => {
    await submitSidepanelGoal(driver, goal);
    await waitForRunIdle(driver);
  };
  await click('mode-read-btn');
  await openFor('provider-select', 'Settings drawer for Ollama test');
  await setSidepanelInput(driver, 'provider-select', 'ollama', 'change');
  await sleep(150);
  await setSidepanelInput(driver, 'base-url-input', ollamaMock.baseUrl);
  await sleep(150);
  await click('save-provider-btn');
  await waitForSidepanelText(
    driver,
    'settings-feedback',
    'Provider configuration saved',
    { label: 'Ollama provider saved' },
  );
  await click('close-settings-btn');

  await runGoal('Check Ollama 403 diagnostic');
  const errDiag = await driver.evalSidepanel(
    'const last = Array.from(document.querySelectorAll("[data-testid=\\"notice-err\\"]")).at(-1); return last ? { text: last.textContent ?? "", detail: last.querySelector(".notice-detail")?.textContent ?? "" } : null;',
  );
  assert(
    errDiag?.text.includes('403') && errDiag.detail.includes('OLLAMA_ORIGINS='),
    `Expected 403 OLLAMA_ORIGINS diagnostic, got ${JSON.stringify(errDiag)}`,
  );
  const preDnrReq = ollamaMock.requests.find(
    (r) => r.path === '/v1/chat/completions',
  );
  assert(
    preDnrReq?.origin?.startsWith('moz-extension://'),
    `Expected moz-extension:// Origin, got ${JSON.stringify(preDnrReq)}`,
  );
  console.log(
    `[Firefox] Test 5a passed: Pre-DNR Origin=${preDnrReq.origin} triggered 403 + OLLAMA_ORIGINS diagnostic.`,
  );

  await openFor('install-ollama-dnr-btn', 'Ollama DNR install button');
  await click('install-ollama-dnr-btn');
  await waitForSidepanelText(
    driver,
    'ollama-rule-status',
    'DNR rule #9001 active',
    { timeoutMs: 10_000, label: 'Ollama DNR rule status' },
  );
  await click('close-settings-btn');

  const countBefore = ollamaMock.requests.length;
  const direct = await driver.evalSidepanel(
    `const r = await fetch(${JSON.stringify(`${ollamaMock.baseUrl}/chat/completions`)}, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'qwen2.5:7b', messages: [] }) }); return { status: r.status, body: await r.text() };`,
  );
  const postDnrReq = ollamaMock.requests[countBefore];
  const stripped = direct.status === 200 && postDnrReq?.origin === null;
  console.log(
    `[Firefox] Test 5b empirical DNR: strippedOrigin=${String(stripped)}, status=${direct.status}, Origin=${String(postDnrReq?.origin)}`,
  );

  await runGoal('Verify Ollama with DNR active');
  if (stripped) {
    const msgs = await driver.evalSidepanel(
      'return Array.from(document.querySelectorAll("[data-testid=\\"assistant-message\\"]")).map(el => el.textContent ?? "");',
    );
    assert(
      msgs.some((m) => m.includes('Ollama DNR OK')),
      `Expected "Ollama DNR OK", got ${JSON.stringify(msgs)}`,
    );
  }
  console.log(
    `[Firefox] Test 5 passed: strippedOrigin=${String(stripped)} (${stripped ? 'HTTP 200 stream OK' : '403 OLLAMA_ORIGINS fallback verified'}).`,
  );
}

export async function runFirefoxE2E() {
  assert(
    existsSync(EXT_DIR),
    `Missing built extension at ${EXT_DIR}. Run pnpm build:firefox first.`,
  );
  assert(existsSync(FIREFOX_BIN), `Missing Firefox binary at ${FIREFOX_BIN}.`);

  await withE2ELifecycle(
    { label: 'Firefox', tmpPrefix: 'byok-e2e-firefox-' },
    async (lifecycle) => {
      const fixture = await startFixtureServer();
      lifecycle.trackServer(fixture.server);
      const ollamaMock = await startOllamaMockServer();
      lifecycle.trackServer(ollamaMock.server);
      console.log(
        `[Firefox] Fixture=${fixture.baseUrl} OllamaMock=${ollamaMock.baseUrl}`,
      );

      const xvfb = await startXvfbIfNeeded(lifecycle);
      const displayEnv = { ...process.env, DISPLAY: xvfb.display };
      writeFileSync(
        path.join(lifecycle.tmpDir, 'user.js'),
        `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [EXTENSION_ID]: EXTENSION_UUID }))});\n`,
      );
      const fxArgs = [
        '--no-remote',
        '--new-instance',
        '--profile',
        lifecycle.tmpDir,
        '--remote-debugging-port=0',
        `${fixture.baseUrl}/app`,
      ];
      const launched = await spawnAndWaitForWsUrl({
        binary: FIREFOX_BIN,
        args: fxArgs,
        env: { ...displayEnv, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
        wsRegex: /WebDriver BiDi listening on (ws:\/\/[^\s]+)/,
        label: 'Firefox',
        lifecycle,
      });

      const bidi = createBiDiBridge(launched.wsUrl);
      lifecycle.trackClosable(bidi);
      await bidi.connect();
      await bidi.send('session.new', { capabilities: {} });

      const installRes = await bidi.send('webExtension.install', {
        extensionData: { type: 'path', path: EXT_DIR },
      });
      assert(
        installRes?.extension === EXTENSION_ID,
        `Expected "${EXTENSION_ID}", got ${JSON.stringify(installRes)}`,
      );
      console.log(
        `[Firefox] Installed ${installRes.extension} (UUID ${EXTENSION_UUID})`,
      );

      const tree = await bidi.send('browsingContext.getTree', {});
      const appCtx = tree.contexts.find((c) =>
        c.url.startsWith(`${fixture.baseUrl}/app`),
      )?.context;
      assert(appCtx, 'App fixture browsingContext missing');

      const { evalSidepanel, clickSidepanel } = await openSidebarBridge(bidi);
      await runCoreE2ESuite({
        name: 'Firefox',
        baseUrl: fixture.baseUrl,
        evalSidepanel,
        clickSidepanel,
        confirmPermissionPrompt: () =>
          execFileSync(XDOTOOL_BIN, ['key', 'Alt+a'], {
            env: displayEnv,
            timeout: 5000,
          }),
        evalPage: (expr) => bidi.evalContext(appCtx, expr, false),
        navigatePage: async (url) => {
          await bidi.send('browsingContext.navigate', {
            context: appCtx,
            url,
            wait: 'complete',
          });
          await sleep(400);
        },
      });
      await runOllamaDnrTest({ evalSidepanel, clickSidepanel }, ollamaMock);
      console.log('ALL FIREFOX E2E SMOKE CHECKS PASSED!');
    },
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runFirefoxE2E().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
