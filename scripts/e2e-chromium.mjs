import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  assert,
  createWsRpcClient,
  sleep,
  spawnAndWaitForWsUrl,
  startFixtureServer,
  startXvfbIfNeeded,
  waitFor,
  withE2ELifecycle,
  XDOTOOL_BIN,
} from './e2e-shared.mjs';
import { runCoreE2ESuite } from './e2e-suite.mjs';

const ROOT = process.cwd();

const CHROMIUM_BROWSERS = {
  chrome: {
    name: 'Chrome',
    binary: '/usr/bin/google-chrome',
    extDir: path.join(ROOT, '.output', 'chrome-mv3'),
    buildScript: 'pnpm build:chrome',
    tmpPrefix: 'byok-e2e-chrome-',
  },
  edge: {
    name: 'Edge',
    binary: '/usr/bin/microsoft-edge-stable',
    extDir: path.join(ROOT, '.output', 'edge-mv3'),
    buildScript: 'pnpm build:edge',
    tmpPrefix: 'byok-e2e-edge-',
  },
};

function createCdpBridge(wsUrl) {
  const rpc = createWsRpcClient(wsUrl, {
    label: 'CDP',
    parseError: (msg, method) =>
      msg.error ? `CDP ${method}: ${msg.error.message}` : null,
  });

  const send = (method, params = {}, sessionId) =>
    rpc.send(method, params, sessionId ? { sessionId } : undefined);

  const attachTarget = async (targetId) => {
    const res = await send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    await send('Runtime.enable', {}, res.sessionId);
    return res.sessionId;
  };

  const evaluate = async (
    sessionId,
    expression,
    { userGesture = false, awaitPromise = true } = {},
  ) => {
    const res = await send(
      'Runtime.evaluate',
      { expression, userGesture, awaitPromise, returnByValue: true },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`,
      );
    }
    return res.result?.value;
  };

  return {
    connect: rpc.connect,
    close: rpc.close,
    send,
    attachTarget,
    evaluate,
  };
}

export async function runChromiumE2E(browserKey = 'chrome') {
  const browserSpec = CHROMIUM_BROWSERS[browserKey];
  if (!browserSpec) {
    throw new Error(
      `Unknown Chromium browser "${browserKey}". Expected "chrome" or "edge".`,
    );
  }
  assert(
    existsSync(browserSpec.extDir),
    `Missing built extension at ${browserSpec.extDir}. Run ${browserSpec.buildScript} first.`,
  );
  assert(
    existsSync(browserSpec.binary),
    `Missing ${browserSpec.name} binary at ${browserSpec.binary}.`,
  );

  await withE2ELifecycle(
    { label: browserSpec.name, tmpPrefix: browserSpec.tmpPrefix },
    async (lifecycle) => {
      const fixture = await startFixtureServer();
      lifecycle.trackServer(fixture.server);
      const baseUrl = fixture.baseUrl;
      console.log(
        `[${browserSpec.name}] Fixture HTTP server listening on ${baseUrl}`,
      );

      const xvfb = await startXvfbIfNeeded(lifecycle);
      const displayEnv = { ...process.env, DISPLAY: xvfb.display };

      const launched = await spawnAndWaitForWsUrl({
        binary: browserSpec.binary,
        args: [
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          '--no-first-run',
          '--no-default-browser-check',
          '--remote-debugging-port=0',
          '--enable-unsafe-extension-debugging',
          `--user-data-dir=${lifecycle.tmpDir}`,
          `${baseUrl}/app`,
        ],
        env: displayEnv,
        wsRegex: /DevTools listening on (ws:\/\/[^\s]+)/,
        label: browserSpec.name,
        lifecycle,
      });

      const cdp = createCdpBridge(launched.wsUrl);
      lifecycle.trackClosable(cdp);
      await cdp.connect();

      const loadRes = await cdp.send('Extensions.loadUnpacked', {
        path: browserSpec.extDir,
      });
      const extId = loadRes.id;
      assert(
        typeof extId === 'string' && extId.length > 0,
        'Extensions.loadUnpacked did not return extension ID',
      );
      console.log(`[${browserSpec.name}] Loaded extension ID: ${extId}`);

      const devToolsHost = new URL(launched.wsUrl).host;
      const listTargets = async () =>
        (await fetch(`http://${devToolsHost}/json/list`)).json();

      await waitFor(
        async () =>
          (await listTargets()).find(
            (t) => t.type === 'service_worker' && t.url.includes(extId),
          ),
        { label: `${browserSpec.name} extension service worker` },
      );

      // Open sidepanel.html briefly in a helper tab to invoke chrome.sidePanel.open()
      // with userGesture: true, then close it so we attach to the real Side Panel.
      const helperTab = await cdp.send('Target.createTarget', {
        url: `chrome-extension://${extId}/sidepanel.html`,
      });
      const helperSid = await cdp.attachTarget(helperTab.targetId);
      await waitFor(
        () => cdp.evaluate(helperSid, 'Boolean(chrome?.sidePanel?.open)'),
        { label: 'helper sidepanel ready' },
      );
      await cdp.evaluate(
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
        async () =>
          (await listTargets()).find(
            (t) =>
              t.type === 'page' &&
              t.url === `chrome-extension://${extId}/sidepanel.html`,
          ),
        { label: `native ${browserSpec.name} Side Panel target` },
      );
      const spSid = await cdp.attachTarget(sidepanelTarget.id);

      let appSid = null;
      const getAppSid = async () => {
        if (appSid) return appSid;
        const appTarget = (await listTargets()).find(
          (t) => t.type === 'page' && t.url.startsWith(`${baseUrl}/app`),
        );
        assert(appTarget, 'App fixture target missing');
        appSid = await cdp.attachTarget(appTarget.id);
        return appSid;
      };

      const driver = {
        name: browserSpec.name,
        baseUrl,
        evalSidepanel: (code) =>
          cdp.evaluate(spSid, `(async () => {\n${code}\n})()`),
        clickSidepanel: (selector) =>
          cdp.evaluate(
            spSid,
            `document.querySelector(${JSON.stringify(selector)}).click()`,
            { userGesture: true },
          ),
        confirmPermissionPrompt: () => {
          execFileSync(XDOTOOL_BIN, ['key', 'Tab', 'Return'], {
            env: displayEnv,
            timeout: 5000,
          });
        },
        evalPage: async (expression) =>
          cdp.evaluate(await getAppSid(), expression),
        navigatePage: async (url) => {
          const sid = await getAppSid();
          const targetPath = new URL(url).pathname;
          await cdp.send('Page.navigate', { url }, sid);
          await waitFor(
            () =>
              cdp.evaluate(
                sid,
                `document.readyState === "complete" && location.pathname === ${JSON.stringify(targetPath)}`,
              ),
            { label: `navigate to ${targetPath}` },
          );
          await sleep(400);
        },
      };

      await runCoreE2ESuite(driver);
      console.log(
        `ALL ${browserSpec.name.toUpperCase()} E2E SMOKE CHECKS PASSED!`,
      );
    },
  );
}
