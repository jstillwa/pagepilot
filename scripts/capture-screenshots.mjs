import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assert,
  createWsRpcClient,
  listenLocalHttpServer,
  sleep,
  spawnAndWaitForWsUrl,
  waitFor,
  withE2ELifecycle,
  XDOTOOL_BIN,
  XVFB_BIN,
} from './e2e-shared.mjs';

const ROOT = process.cwd();
const CHROME = '/usr/bin/google-chrome';
const SCROT = '/usr/bin/scrot';
const WXT = path.join(ROOT, 'node_modules', '.bin', 'wxt');
const EXT = path.join(ROOT, '.output', 'chrome-mv3');
const OUT = path.join(ROOT, 'docs', 'screenshots');
const tid = (...a) => a.map((i) => `[data-testid="${i}"]`).join(' ');
const tc = (id, name, args = {}) => ({
  toolCalls: [{ id, name, arguments: args }],
  finishReason: 'tool_calls',
});

function runCmd(bin, args, env = process.env, ms = 30_000) {
  return new Promise((res, rej) => {
    const p = spawn(bin, args, { env, stdio: 'ignore', shell: false });
    const t = setTimeout(() => {
      try {
        p.kill('SIGTERM');
      } catch {}
      rej(new Error(bin));
    }, ms);
    p.on('error', (e) => {
      clearTimeout(t);
      rej(e);
    });
    p.on('exit', (c) => {
      clearTimeout(t);
      c === 0 ? res() : rej(new Error(bin));
    });
  });
}

async function startXvfb(lc) {
  assert(fs.existsSync(XVFB_BIN), `Missing ${XVFB_BIN}`);
  let n = 95;
  while (fs.existsSync(`/tmp/.X11-unix/X${n}`) && n < 190) n += 1;
  const disp = `:${n}`;
  const args = [disp, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'];
  const p = spawn(XVFB_BIN, args, { stdio: 'ignore', shell: false });
  lc.trackProc(p);
  let err = null;
  p.on('error', (e) => {
    err = e;
  });
  const ok = () => {
    if (err) throw err;
    if (p.exitCode !== null) throw new Error(`Xvfb:${p.exitCode}`);
    return fs.existsSync(`/tmp/.X11-unix/X${n}`);
  };
  await waitFor(ok, { timeoutMs: 8000, intervalMs: 100, label: disp });
  return disp;
}

function startDemoServer() {
  const css =
    ':root{color-scheme:light;font-family:system-ui,-apple-system,sans-serif;background:#f4f6fb;color:#111827}body{margin:0;padding:28px 34px;max-width:860px}.hdr{display:flex;align-items:center;justify-content:space-between;margin-bottom:20px;padding-bottom:14px;border-bottom:1px solid #dbe2ef}.brand{font-weight:700;font-size:17px}.pill{background:#e0e7ff;color:#3730a3;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600}h1{margin:0 0 6px;font-size:23px;letter-spacing:-.02em}.sub{margin:0 0 20px;color:#4b5563;font-size:14px}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px 18px;box-shadow:0 1px 3px rgba(15,23,42,.04)}.card h2{margin:0 0 8px;font-size:15px}.card p,.card li{margin:0;color:#374151;font-size:13px;line-height:1.5}.card ul{margin:6px 0 0;padding-left:18px}.ok{color:#15803d;font-weight:600}.btn{border:0;border-radius:8px;padding:8px 13px;font-size:12.5px;font-weight:600;cursor:pointer;margin-top:10px}.btn-danger{background:#dc2626;color:#fff}.btn-pay{background:#1d4ed8;color:#fff}.btn-soft{background:#eef2ff;color:#3730a3;margin-right:8px}.status{margin-top:8px;font-size:12px;color:#4b5563;font-family:ui-monospace,monospace}.code{background:#f1f5f9;border:1px solid #cbd5e1;border-radius:8px;padding:10px 12px;font-family:ui-monospace,monospace;font-size:12px;margin-top:12px}';
  const wrap = (t, b, h1, s, body) =>
    `<!doctype html><html lang="en"><head><meta charset="UTF-8"/><title>${t}</title><style>${css}</style></head><body><div class="hdr"><div class="brand">Acme Workspace</div><span class="pill">${b}</span></div><h1>${h1}</h1><p class="sub">${s}</p>${body}</body></html>`;
  const pages = {
    '/overview': wrap(
      'Acme Cloud — Q4 Launch Readiness',
      'Release Gate v0.1.0',
      'Q4 Launch Readiness Hub',
      'Cross-browser Manifest V3 verification and privacy checklist.',
      '<div class="grid"><div class="card"><h2>Browser Targets</h2><ul><li>Google Chrome MV3 — <span class="ok">Verified</span></li><li>Microsoft Edge MV3 — <span class="ok">Policy 1.1.2 Clean</span></li><li>Mozilla Firefox 140+ — <span class="ok">0 web-ext errors</span></li></ul></div><div class="card"><h2>Security Invariants</h2><ul><li>Zero-CDP Control (<code>INV-001</code>) — <span class="ok">Active</span></li><li>Read/Act Separation (<code>INV-003</code>) — <span class="ok">Enforced</span></li><li>AES-256-GCM Vault (<code>INV-004</code>) — <span class="ok">Unlocked</span></li></ul></div><div class="card"><h2>Pending Sign-Off</h2><p>Release item <strong>#4</strong> awaits review at <a href="http://localhost/checklist">release-ops checklist</a>.</p><button type="button" class="btn btn-soft">Refresh Checks</button><button type="button" class="btn btn-soft">Export Report</button></div><div class="card"><h2>Privacy &amp; Telemetry</h2><p><span class="ok">Zero developer servers.</span> Prompts stream directly from the Side Panel to your chosen provider.</p></div></div>',
    ),
    '/hitl-delete': wrap(
      'Project Workspace Settings',
      'Protected Workspace',
      'Staging Environment Controls',
      'Destructive controls require inline confirmation and live DOM re-verification.',
      '<div class="card"><h2>Danger Zone</h2><p>Deleting the staging workspace permanently removes preview deployments and environment logs.</p><button id="delete-btn" type="button" class="btn btn-danger">Delete Staging Project</button><div id="delete-echo" class="status">Status: untouched (awaiting confirmation)</div></div><script>document.getElementById("delete-btn").addEventListener("click",()=>{document.getElementById("delete-echo").textContent="Status: DELETED";});</script>',
    ),
    '/hitl-checkout': wrap(
      'Pro Team Checkout',
      'Human Takeover Guard',
      'Complete Workspace Upgrade',
      'Payment flows always require manual human takeover and never auto-submit.',
      '<div class="grid"><div class="card"><h2>Order Summary</h2><ul><li>Plan: <strong>Pro Team Workspace</strong></li><li>Cycle: Monthly renewal</li><li>Total Due: <strong>$49.00 USD</strong></li></ul></div><div class="card"><h2>Payment Confirmation</h2><p>Authorize your saved Visa ending in <strong>4242</strong> to activate the upgrade.</p><button id="pay-btn" type="button" class="btn btn-pay">Pay Now $49.00</button><div id="pay-echo" class="status">Status: untouched (human takeover required)</div></div></div><script>document.getElementById("pay-btn").addEventListener("click",()=>{document.getElementById("pay-echo").textContent="Status: PAID";});</script>',
    ),
    '/byok-demo': wrap(
      'PagePilot BYOK & Local Model Setup',
      '11 Supported Providers',
      'Bring Your Own Key — Cloud or Local',
      'Direct Side Panel SSE streaming with encrypted local credentials and Ollama DNR.',
      '<div class="grid"><div class="card"><h2>Cloud Providers</h2><ul><li>OpenAI (Responses &amp; Chat Completions)</li><li>Anthropic Claude &amp; Google Gemini</li><li>OpenRouter &amp; Azure AI Foundry (v1)</li></ul></div><div class="card"><h2>Local Servers &amp; Offline Demo</h2><ul><li>Ollama, LM Studio &amp; llama.cpp</li><li>Custom OpenAI-Compatible endpoints</li><li>Offline Mock (Demo / Test) mode</li></ul></div></div><div class="code">OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" ollama serve</div>',
    ),
  };
  return listenLocalHttpServer((req, res) => {
    const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pages[p] ?? pages['/overview']);
  });
}

async function runSession(lc) {
  const srv = await startDemoServer();
  lc.trackServer(srv.server);
  const base = `http://localhost:${srv.port}`;
  const disp = await startXvfb(lc);
  const env = { ...process.env, DISPLAY: disp };
  env.XDG_CONFIG_HOME = path.join(lc.tmpDir, 'cfg');
  env.XDG_CACHE_HOME = path.join(lc.tmpDir, 'cache');
  const f =
    '--no-sandbox --test-type --disable-gpu --disable-dev-shm-usage --no-first-run --no-default-browser-check --disable-background-networking --disable-component-update --window-position=0,0 --window-size=1280,800 --remote-debugging-port=0 --enable-unsafe-extension-debugging';
  const args = [
    ...f.split(' '),
    '--simulate-outdated-no-au=Tue, 31 Dec 2099 23:59:59 GMT',
    `--crash-dumps-dir=${path.join(lc.tmpDir, 'crash')}`,
    `--user-data-dir=${path.join(lc.tmpDir, 'profile')}`,
    `${base}/overview`,
  ];
  const wsRegex = /DevTools listening on (ws:\/\/[^\s]+)/;
  const launched = await spawnAndWaitForWsUrl({
    binary: CHROME,
    args,
    env,
    wsRegex,
    label: 'Chrome',
    lifecycle: lc,
  });
  const rpc = createWsRpcClient(launched.wsUrl, {
    label: 'CDP',
    parseError: (m, fn) => (m.error ? `${fn}: ${m.error.message}` : null),
  });
  lc.trackClosable(rpc);
  await rpc.connect();

  const send = (m, p = {}, s) =>
    rpc.send(m, p, s ? { sessionId: s } : undefined);
  const attach = async (targetId) => {
    const r = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, r.sessionId);
    return r.sessionId;
  };
  const ev = async (s, expression, userGesture = false) => {
    const p = {
      expression,
      userGesture,
      awaitPromise: true,
      returnByValue: true,
    };
    const r = await send('Runtime.evaluate', p, s);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result?.value;
  };
  const { id: extId } = await send('Extensions.loadUnpacked', { path: EXT });
  const dt = `http://${new URL(launched.wsUrl).host}/json/list`;
  const waitT = (fn, l) =>
    waitFor(async () => (await (await fetch(dt)).json()).find(fn), {
      label: l,
    });
  await waitT(
    (t) => t.type === 'service_worker' && t.url.includes(extId),
    'SW',
  );

  const spUrl = `chrome-extension://${extId}/sidepanel.html`;
  const h = await send('Target.createTarget', { url: spUrl });
  const hSid = await attach(h.targetId);
  await waitFor(() => ev(hSid, 'Boolean(chrome?.sidePanel?.open)'), {
    label: 'sp',
  });
  const openJs =
    '(async()=>{const w=await chrome.windows.getCurrent();await chrome.sidePanel.open({windowId:w.id});})()';
  await ev(hSid, openJs, true);
  await send('Target.closeTarget', { targetId: h.targetId });

  const [spT, appT] = await Promise.all([
    waitT((t) => t.type === 'page' && t.url === spUrl, 'SP'),
    waitT((t) => t.type === 'page' && t.url.startsWith(`${base}/`), 'App'),
  ]);
  const [sp, app] = await Promise.all([attach(spT.id), attach(appT.id)]);

  const spRun = (c) =>
    ev(sp, `((async()=>{const $=(s)=>document.querySelector(s);\n${c}\n})())`);
  const click = (s) => ev(sp, `document.querySelector('${s}').click()`, true);
  const poll = (js, label) => waitFor(() => spRun(`return ${js};`), { label });
  const waitId = (...a) => poll(`Boolean($('${tid(...a)}'))`, a.join(' '));
  const waitTxt = (id, s) =>
    poll(`$('${tid(id)}')?.textContent?.includes('${s}')`, s);
  const tap = async (...a) => {
    await waitId(...a);
    await click(tid(...a));
  };
  const set = (id, v, evName = 'input') =>
    spRun(
      `const e=$('${tid(id)}');e.value=${JSON.stringify(v)};e.dispatchEvent(new Event('${evName}',{bubbles:true}));`,
    );
  const scrot = async (f) => {
    const o = path.join(OUT, f);
    fs.rmSync(o, { force: true });
    await runCmd(SCROT, ['-o', '-F', o], env);
  };
  const shoot = async (f, width, height, dark = false) => {
    const emu = (m, p) => send(`Emulation.${m}`, p, sp);
    const val = dark ? 'dark' : 'light';
    await emu('setEmulatedMedia', {
      media: 'screen',
      features: [{ name: 'prefers-color-scheme', value: val }],
    });
    await emu('setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await sleep(250);
    const res = await send('Page.captureScreenshot', { format: 'png' }, sp);
    fs.writeFileSync(path.join(OUT, f), Buffer.from(res.data, 'base64'));
    await emu('clearDeviceMetricsOverride', {});
    await emu('setEmulatedMedia', { features: [] });
  };
  const nav = async (p) => {
    await send('Page.navigate', { url: `${base}${p}` }, app);
    const ok = () =>
      ev(app, `document.readyState==="complete"&&location.pathname==="${p}"`);
    await waitFor(ok, { label: p });
    await sleep(300);
  };
  const runGoal = async (goal, turns) => {
    await spRun(
      `const e=typeof browser!=='undefined'?browser:chrome;await e.storage.session.set({byok_mock_script_override:${JSON.stringify({ turns })}});`,
    );
    await set('goal-input', goal);
    await sleep(120);
    await click(tid('run-goal-btn'));
  };
  const hitl = async (p, match, kind, act) => {
    await nav(p);
    const snap = await spRun(
      `const e=typeof browser!=='undefined'?browser:chrome;const [t]=await e.tabs.query({active:true,currentWindow:true});return e.runtime.sendMessage({channel:'byok:tool-rpc',id:'p-'+Date.now(),sessionId:'probe',mode:'read',tool:'read_page',tabId:t.id,payload:{}});`,
    );
    const ref = snap.result.elements.find((e) => e.name.includes(match))?.ref;
    assert(ref, `Missing ref: ${match}`);
    const turns = [
      tc(`a_${kind}`, 'read_page'),
      tc(`b_${kind}`, 'click', { ref }),
      { text: 'Action gated safely.', finishReason: 'stop' },
    ];
    await runGoal(`Interact with ${match}.`, turns);
    await waitId(`hitl-card-${kind}`, `hitl-${act}-btn`);
  };

  await tap('accept-disclosure-btn');
  await tap('grant-site-access-btn');
  await sleep(700);
  await runCmd(XDOTOOL_BIN, ['key', 'Tab', 'Return'], env);
  await waitId('site-access-granted');

  const demoPass = crypto.randomBytes(16).toString('hex');
  const demoKey = `sk-demo-${crypto.randomBytes(12).toString('hex')}`;
  await click(tid('open-settings-btn'));
  await waitId('vault-passphrase-input');
  await set('vault-passphrase-input', demoPass);
  await set('vault-passphrase-confirm', demoPass);
  await click(tid('vault-init-btn'));
  await waitTxt('vault-status-badge', 'Unlocked');
  await set('api-key-input', demoKey);
  await click(tid('save-provider-btn'));
  await waitTxt('settings-feedback', 'saved');
  await set('provider-select', 'mock', 'change');
  await sleep(150);
  await click(tid('save-provider-btn'));
  await click(tid('close-settings-btn'));

  const readMd =
    '### Q4 Launch Readiness Summary\n\nVerified **3 of 4** milestones in `Read` mode:\n\n- **Multi-browser builds:** Chrome, Edge, and Firefox MV3 passed `verify-builds`\n- **Security invariants:** Zero `debugger` permissions (`INV-001`) and strict CSP\n- **Pending item:** Final sign-off on [Release Checklist](http://localhost/checklist)\n\nNo page controls were modified (`Read` mode active).';
  const rTurns = [
    tc('r1', 'read_page'),
    { text: readMd, finishReason: 'stop' },
  ];
  await runGoal('Summarize Q4 launch blockers and release readiness.', rTurns);
  await waitId('receipt-read_page');
  await waitId('run-goal-btn');
  await click(`${tid('receipt-read_page')} .receipt-toggle`);
  await sleep(250);
  await scrot('store-1280x800-overview.png');
  await shoot('sidepanel-read-light.png', 440, 640);

  await send('Page.reload', {}, sp);
  await tap('mode-act-btn');
  await sleep(100);
  await hitl('/hitl-delete', 'Delete Staging', 'confirm', 'reject');
  await click(tid('hitl-card-confirm', 'hitl-reject-btn'));
  await waitId('run-goal-btn');
  await hitl('/hitl-checkout', 'Pay Now', 'takeover', 'approve');
  await spRun('const s=$(".transcript-stream");s.scrollTop=s.scrollHeight;');
  await sleep(300);
  await scrot('store-1280x800-safety.png');
  await shoot('sidepanel-hitl-dark.png', 440, 860, true);
  await click(tid('hitl-card-takeover', 'hitl-reject-btn'));
  await waitId('run-goal-btn');

  await nav('/byok-demo');
  await click(tid('open-settings-btn'));
  await waitId('provider-select');
  await set('provider-select', 'ollama', 'change');
  await waitId('ollama-helper');
  await set('allowlist-input', 'app.example.com\ndocs.example.com');
  await spRun('$(".drawer-sections").scrollTop=120;');
  await sleep(250);
  await scrot('store-1280x800-byok.png');
  await spRun('$(".drawer-sections").scrollTop=0;');
  const hExpr =
    "return Math.ceil($('.drawer-header').offsetHeight+$('.drawer-sections').scrollHeight+8);";
  await shoot('settings-vault-light.png', 460, await spRun(hExpr));

  const files =
    'sidepanel-read-light.png sidepanel-hitl-dark.png settings-vault-light.png store-1280x800-overview.png store-1280x800-safety.png store-1280x800-byok.png';
  for (const f of files.split(' ')) {
    const b = fs.readFileSync(path.join(OUT, f));
    const [w, h] = [b.readUInt32BE(16), b.readUInt32BE(20)];
    if (f.startsWith('store-1280x800-')) assert(w === 1280 && h === 800, f);
    console.log(
      `Captured ${f} (${w}x${h}, ${(b.length / 1024).toFixed(1)} KB)`,
    );
  }
}

async function main() {
  for (const b of [CHROME, SCROT, XDOTOOL_BIN]) assert(fs.existsSync(b), b);
  if (!fs.existsSync(EXT)) {
    await runCmd(WXT, ['build', '-b', 'chrome'], process.env, 120_000);
  }
  fs.mkdirSync(OUT, { recursive: true });
  const opts = { label: 'Screenshots', tmpPrefix: 'pagepilot-shots-' };
  await withE2ELifecycle(opts, runSession);
}

main().catch((e) => {
  console.error('Screenshot capture failed:', e);
  process.exit(1);
});
