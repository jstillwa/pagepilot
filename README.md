# BYOK Browser Agent (Alpha)

Cross-browser Bring-Your-Own-Key (BYOK) agentic browser-control Manifest V3 WebExtension built with WXT, TypeScript, and Preact for **Google Chrome**, **Microsoft Edge**, and **Mozilla Firefox (140+)**.

## Architecture & Security Model

- **Zero-CDP Page Control (`INV-001`):** Routes all page inspection and DOM actuation through standard WebExtension MV3 APIs (`activeTab`, `scripting`, `tabs`, `webNavigation`, `declarativeNetRequest`, `storage`, `alarms`, `sidePanel`/`sidebarAction`) with zero `debugger` permission.
- **Physical Read/Act Separation (`INV-003`):** Sessions default to `Read` mode. In `Read` mode, mutating, navigating, and tab-opening tools are omitted from the LLM request schema and rejected by the background RPC router.
- **Encrypted Key Vault (`INV-004`):** API keys are encrypted at rest in `storage.local` with WebCrypto AES-256-GCM (PBKDF2-SHA256, 600,000 iterations) and cached only in RAM-only `storage.session` while unlocked. Session-only and explicit opt-in convenience modes are also supported.
- **Deterministic Action Gating & TOCTOU (`INV-005`):** Payment/checkout, login/MFA, CAPTCHA, and file-picker targets trigger mandatory human takeover; destructive, publish/submit, OAuth, upload, and cross-origin actions require inline Side Panel confirmation and live DOM re-verification immediately prior to dispatch.
- **Domain Policy & Private Browsing (`INV-006`):** Privileged schemes, banking/password-manager/IdP guardlists, and user blocklists are enforced via URL canonicalization and session-scoped `declarativeNetRequest` rules. Incognito/Private tabs suppress all persistent checkpoints and history.
- **Side-Panel-Hosted Streaming (`INV-008`):** LLM SSE streams (`openai-responses`, `openai-chat`, `anthropic`, `gemini`, and `mock`) execute inside the Side Panel document with turn checkpointing to `storage.session` and IndexedDB.

## Prerequisites & Verification

Verified with Node.js `v24.23.0` and `pnpm@12.6.0`:

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
node scripts/verify-builds.mjs
```

Build individual targets:

```bash
pnpm build:chrome
pnpm build:edge
pnpm build:firefox
```

Run the live cross-browser end-to-end smoke suites against the built `.output/` bundles (verified on Google Chrome `155.0.8059.39`, Microsoft Edge `159.0.4402.55`, and Mozilla Firefox `162.0`; requires `Xvfb` and `xdotool` on headless Linux):

```bash
pnpm e2e:chrome   # timeout 180 node scripts/e2e-chrome.mjs
pnpm e2e:edge     # timeout 180 node scripts/e2e-edge.mjs
pnpm e2e:firefox  # timeout 180 node scripts/e2e-firefox.mjs
pnpm e2e:all
```

See `SOURCE_CODE_REVIEW.md` for Mozilla Add-ons (AMO) reproducible build verification.

## Developer Sideload Instructions

### Google Chrome

1. Build the Chrome MV3 bundle:

   ```bash
   pnpm build:chrome
   ```

2. Open `chrome://extensions` in Google Chrome.
3. Enable **Developer mode** (top-right toggle).
4. Select **Load unpacked** and choose `.output/chrome-mv3/`.
5. Click the **BYOK Browser Agent (Alpha)** toolbar icon directly (or open the Chrome Side Panel and select **BYOK Browser Agent (Alpha)** from the side panel selector).
6. Accept the first-run data disclosure, open **Settings**, and configure a provider (or select **Mock (Demo / Test)** to inspect pages without an external API key).

### Microsoft Edge

1. Build the Edge MV3 bundle:

   ```bash
   pnpm build:edge
   ```

2. Open `edge://extensions` in Microsoft Edge.
3. Enable **Developer mode** (left sidebar toggle).
4. Select **Load unpacked** and choose `.output/edge-mv3/`.
5. Click the **BYOK Browser Agent (Alpha)** toolbar icon directly (or open the Edge Sidebar / Side Panel and select **BYOK Browser Agent (Alpha)**).

### Mozilla Firefox (140+)

1. Build the Firefox MV3 bundle (`--mv3` is required):

   ```bash
   pnpm build:firefox
   ```

2. Open `about:debugging#/runtime/this-firefox` in Firefox 140 or newer.
3. Select **Load Temporary Add-on...**.
4. Navigate into `.output/firefox-mv3/` and select `manifest.json`.
5. Click the **BYOK Browser Agent (Alpha)** toolbar icon directly to toggle the sidebar (or open the Firefox Sidebar with `Ctrl+B` on Linux/Windows, `Cmd+B` on macOS, or the Sidebar menu and switch to **BYOK Browser Agent (Alpha)**).
6. When prompting on a tab, click **Grant site access** in the Side Panel top bar if host access has not yet been granted for the active site.

## Local Model Setup (Ollama / LM Studio / `llama.cpp`)

Local servers often reject browser extension requests with `HTTP 403` because of the `chrome-extension://` or `moz-extension://` `Origin` header:

1. In the Side Panel **Settings** drawer, select **Ollama (Local)** (or LM Studio / `llama.cpp`) and click **Enable Localhost Origin-Strip Rule** to grant `http://localhost/*` permission and register the `declarativeNetRequest` `modifyHeaders` rule (`initiatorDomains` scoped to the extension origin, stripping `Origin` on `xmlhttprequest` calls).
2. **Empirical Firefox 162 verification:** Live E2E testing on Mozilla Firefox `162.0` (`pnpm e2e:firefox`) confirmed that pre-rule `fetch()` requests from `moz-extension://` send the `Origin` header and receive `HTTP 403` (triggering the in-panel `OLLAMA_ORIGINS` diagnostic), and that Firefox `162.0` **does** honor the extension's `declarativeNetRequest` `modifyHeaders` rule on extension-originated `fetch()` requests (stripping `Origin` to `null` and returning `HTTP 200`).
3. If `HTTP 403` persists (for example when the DNR rule is disabled or in older browser builds), start Ollama with explicit extension origin allowances:

```bash
OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" ollama serve
```
