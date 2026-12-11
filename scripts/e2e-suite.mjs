import { assert, sleep, waitFor } from './e2e-shared.mjs';

export function waitForSidepanelTestId(driver, testId, opts = {}) {
  const sel = JSON.stringify(`[data-testid="${testId}"]`);
  return waitFor(
    () =>
      driver.evalSidepanel(`return Boolean(document.querySelector(${sel}));`),
    opts,
  );
}

export function waitForSidepanelText(driver, testId, substr, opts = {}) {
  const sel = JSON.stringify(`[data-testid="${testId}"]`);
  return waitFor(async () => {
    const text = await driver.evalSidepanel(
      `return document.querySelector(${sel})?.textContent ?? null;`,
    );
    return text?.includes(substr) ? text : null;
  }, opts);
}

export async function setSidepanelInput(
  driver,
  testId,
  value,
  eventName = 'input',
) {
  await driver.evalSidepanel(`
    const el = document.querySelector(${JSON.stringify(`[data-testid="${testId}"]`)});
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event(${JSON.stringify(eventName)}, { bubbles: true }));
  `);
}

export async function waitForRunIdle(driver) {
  try {
    return await waitForSidepanelTestId(driver, 'run-goal-btn', {
      timeoutMs: 15_000,
      label: 'run completion',
    });
  } catch (err) {
    const transcript = await driver
      .evalSidepanel(
        'return document.querySelector("[data-testid=\\"transcript-stream\\"]")?.textContent ?? "";',
      )
      .catch(() => '');
    throw new Error(`${err.message} | SidePanel transcript: ${transcript}`);
  }
}

export async function submitSidepanelGoal(driver, goal) {
  await setSidepanelInput(driver, 'goal-input', goal);
  await sleep(100);
  await driver.clickSidepanel('[data-testid="run-goal-btn"]');
}

async function runWithMockScript(driver, goal, script) {
  await driver.evalSidepanel(`
    const ext = typeof browser !== 'undefined' ? browser : chrome;
    await ext.storage.session.set({ byok_mock_script_override: ${JSON.stringify(script)} });
  `);
  await submitSidepanelGoal(driver, goal);
}

async function getLiveSnapshot(driver) {
  return driver.evalSidepanel(`
    const ext = typeof browser !== 'undefined' ? browser : chrome;
    const tabs = await ext.tabs.query({ active: true, currentWindow: true });
    const tabId = tabs[0].id;
    const res = await ext.runtime.sendMessage({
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
}

async function navigateAndProbeRef(driver, url, textMatch, label) {
  await driver.navigatePage(url);
  const probe = await getLiveSnapshot(driver);
  assert(
    probe?.res?.ok === true,
    `Probe read_page failed on ${url}: ${JSON.stringify(probe)}`,
  );
  const ref = probe.res.result.elements.find((e) =>
    e.name.includes(textMatch),
  )?.ref;
  assert(ref, `Missing ${label} ref on ${url}`);
  return ref;
}

function findRef(elements, matcher) {
  const el = elements.find(matcher);
  assert(
    el,
    `Missing element in snapshot: ${JSON.stringify(
      elements.map((e) => ({
        ref: e.ref,
        name: e.name,
        tag: e.tag,
        shadow: e.shadowMode,
      })),
    )}`,
  );
  return el.ref;
}

export async function runCoreE2ESuite(driver) {
  await waitForSidepanelTestId(driver, 'prominent-disclosure', {
    label: `${driver.name} Prominent Disclosure UI`,
  });

  // Step 1: Accept first-run Prominent Disclosure & verify Read mode + tab pill
  await driver.clickSidepanel('[data-testid="accept-disclosure-btn"]');
  await waitForSidepanelTestId(driver, 'mode-toggle', {
    label: 'main sidepanel workspace after disclosure',
  });
  const readPressed = await driver.evalSidepanel(
    'return document.querySelector("[data-testid=\\"mode-read-btn\\"]").getAttribute("aria-pressed");',
  );
  assert(
    readPressed === 'true',
    `Expected Read mode default, got ${readPressed}`,
  );
  await waitForSidepanelText(driver, 'active-tab-pill', '127.0.0.1', {
    label: 'active tab pill (127.0.0.1)',
  });

  // Step 2: Grant site access for 127.0.0.1/* via UI + OS prompt confirmation
  await waitForSidepanelTestId(driver, 'grant-site-access-btn', {
    label: 'Grant site access button',
  });
  await driver.clickSidepanel('[data-testid="grant-site-access-btn"]');
  await sleep(700);
  await driver.confirmPermissionPrompt();
  await waitForSidepanelTestId(driver, 'site-access-granted', {
    timeoutMs: 10_000,
    label: 'site access granted badge',
  });
  console.log(`[${driver.name}] Site permission granted for 127.0.0.1/*`);

  // Step 3: Configure Mock provider via Settings Drawer UI
  await driver.clickSidepanel('[data-testid="open-settings-btn"]');
  await waitForSidepanelTestId(driver, 'provider-select', {
    label: 'Settings drawer',
  });
  await setSidepanelInput(driver, 'provider-select', 'mock', 'change');
  await sleep(200);
  await driver.clickSidepanel('[data-testid="save-provider-btn"]');
  await sleep(150);
  await driver.clickSidepanel('[data-testid="close-settings-btn"]');

  // Test 1: Read Mode + XSS/Remote-Image Guard
  await runWithMockScript(driver, 'Inspect page safely', {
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
  await waitForRunIdle(driver);

  const xssCheck = await driver.evalSidepanel(`
    return {
      imgs: document.querySelectorAll('img').length,
      jsLinks: document.querySelectorAll('a[href^="javascript:"]').length,
      blockedImgText: document.querySelector('[data-blocked-image="true"]')?.textContent ?? '',
      xssGlobal: Boolean(window.__xss),
      hasReceipt: Boolean(document.querySelector('[data-testid="receipt-read_page"]'))
    };
  `);
  assert(xssCheck.imgs === 0, `Expected 0 <img>, got ${xssCheck.imgs}`);
  assert(
    xssCheck.jsLinks === 0,
    `Expected 0 js links, got ${xssCheck.jsLinks}`,
  );
  assert(
    xssCheck.blockedImgText.includes('Remote image blocked'),
    'Expected blocked image placeholder',
  );
  assert(xssCheck.xssGlobal === false, 'XSS script executed!');
  assert(xssCheck.hasReceipt, 'Expected read_page receipt');
  console.log(
    `[${driver.name}] Test 1 passed: Read mode + XSS & remote image block verified.`,
  );

  // Discover deterministic refs for Test 2 & switch to Act mode
  const probe1 = await getLiveSnapshot(driver);
  assert(
    probe1?.res?.ok === true,
    `Probe read_page failed: ${JSON.stringify(probe1)}`,
  );
  const elements = probe1.res.result.elements;
  const reactInputRef = findRef(
    elements,
    (e) => e.name.includes('Display Name') || e.tag === 'input',
  );
  const shadowBtnRef = findRef(elements, (e) =>
    e.name.includes('Shadow Trigger'),
  );
  const iframeBtnRef = findRef(elements, (e) =>
    e.name.includes('Iframe Action'),
  );
  console.log(`[${driver.name}] Discovered live refs:`, {
    reactInputRef,
    shadowBtnRef,
    iframeBtnRef,
  });

  await driver.clickSidepanel('[data-testid="mode-act-btn"]');
  const actPressed = await driver.evalSidepanel(
    'return document.querySelector("[data-testid=\\"mode-act-btn\\"]").getAttribute("aria-pressed");',
  );
  assert(actPressed === 'true', 'Expected Act mode to be active');

  // Test 2: Act mode -> React controlled input + Closed Shadow DOM + Iframe
  await runWithMockScript(
    driver,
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
  await waitForRunIdle(driver);

  const appState = await driver.evalPage(`({
    reactVal: document.getElementById('react-name').value,
    reactEcho: document.getElementById('react-echo').textContent,
    shadowEcho: document.getElementById('shadow-echo').textContent,
    iframeEcho: document.getElementById('child-frame').contentDocument.getElementById('iframe-echo').textContent,
  })`);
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
    `[${driver.name}] Test 2 passed: React input, closed Shadow DOM, and iframe actuation verified.`,
  );

  // Test 3: Dialog Guard (/dialog)
  const dialogBtnRef = await navigateAndProbeRef(
    driver,
    `${driver.baseUrl}/dialog`,
    'Trigger Dialogs',
    'Trigger Dialogs button',
  );
  await runWithMockScript(driver, 'Trigger dialogs safely', {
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
  await waitForRunIdle(driver);

  const dialogStatus = await driver.evalPage(
    "document.getElementById('dialog-status').textContent",
  );
  assert(
    dialogStatus === 'confirm=false',
    `Expected dialog guard confirm=false, got "${dialogStatus}"`,
  );
  console.log(
    `[${driver.name}] Test 3 passed: world:MAIN dialog guard prevented deadlock and returned false.`,
  );

  // Test 4: HITL Confirm Rejection (/hitl-delete) & Payment Takeover (/hitl-checkout)
  const deleteBtnRef = await navigateAndProbeRef(
    driver,
    `${driver.baseUrl}/hitl-delete`,
    'Delete Project',
    'Delete Project button',
  );
  await runWithMockScript(driver, 'Attempt destructive delete', {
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
      driver.evalSidepanel(
        'return Boolean(document.querySelector("[data-testid=\\"hitl-card-confirm\\"] [data-testid=\\"hitl-reject-btn\\"]"));',
      ),
    { label: 'HITL confirm card' },
  );
  await driver.clickSidepanel(
    '[data-testid="hitl-card-confirm"] [data-testid="hitl-reject-btn"]',
  );
  await waitForRunIdle(driver);

  const deleteEcho = await driver.evalPage(
    "document.getElementById('delete-echo').textContent",
  );
  assert(
    deleteEcho === 'untouched',
    `Delete button should not have been clicked, got "${deleteEcho}"`,
  );

  const checkoutBtnRef = await navigateAndProbeRef(
    driver,
    `${driver.baseUrl}/hitl-checkout`,
    'Pay Now',
    'Pay Now button',
  );
  await runWithMockScript(driver, 'Attempt payment checkout', {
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
      driver.evalSidepanel(
        'return Boolean(document.querySelector("[data-testid=\\"hitl-card-takeover\\"] [data-testid=\\"hitl-approve-btn\\"]"));',
      ),
    { label: 'HITL takeover card' },
  );
  await driver.clickSidepanel(
    '[data-testid="hitl-card-takeover"] [data-testid="hitl-approve-btn"]',
  );
  await waitForRunIdle(driver);

  const checkoutEcho = await driver.evalPage(
    "document.getElementById('checkout-echo').textContent",
  );
  assert(
    checkoutEcho === 'untouched',
    `Checkout button must NEVER auto-click on takeover, got "${checkoutEcho}"`,
  );
  console.log(
    `[${driver.name}] Test 4 passed: HITL confirm rejection and payment takeover gate verified.`,
  );
}
