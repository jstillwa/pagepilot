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

Run the live Chrome end-to-end smoke suite against `.output/chrome-mv3/` (requires `/usr/bin/google-chrome`, plus `Xvfb` and `xdotool` on headless Linux):

```bash
timeout 180 node scripts/e2e-chrome.mjs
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
5. Open the Chrome Side Panel (toolbar Side Panel button) and select **BYOK Browser Agent (Alpha)** from the side panel selector.
6. Accept the first-run data disclosure, open **Settings**, and configure a provider (or select **Mock (Demo / Test)** to inspect pages without an external API key).

### Microsoft Edge

1. Build the Edge MV3 bundle:

   ```bash
   pnpm build:edge
   ```

2. Open `edge://extensions` in Microsoft Edge.
3. Enable **Developer mode** (left sidebar toggle).
4. Select **Load unpacked** and choose `.output/edge-mv3/`.
5. Open the Edge Sidebar / Side Panel and select **BYOK Browser Agent (Alpha)**.

### Mozilla Firefox (140+)

1. Build the Firefox MV3 bundle (`--mv3` is required):

   ```bash
   pnpm build:firefox
   ```

2. Open `about:debugging#/runtime/this-firefox` in Firefox 140 or newer.
3. Select **Load Temporary Add-on...**.
4. Navigate into `.output/firefox-mv3/` and select `manifest.json`.
5. Open the Firefox Sidebar (`Ctrl+B` on Linux/Windows, `Cmd+B` on macOS, or the Sidebar toolbar button) and switch to **BYOK Browser Agent (Alpha)**.
6. When prompting on a tab, click **Grant site access** in the Side Panel top bar if host access has not yet been granted for the active site.

## Local Model Setup (Ollama / LM Studio / `llama.cpp`)

Local servers often reject browser extension requests with `HTTP 403` because of the `chrome-extension://` or `moz-extension://` `Origin` header:

1. In the Side Panel **Settings** drawer, select **Ollama (Local)** (or LM Studio / `llama.cpp`) and click **Enable Localhost Origin-Strip Rule** to grant `http://localhost/*` permission and register the `declarativeNetRequest` header rule.
2. If `HTTP 403` persists (for example in Firefox if `Origin` stripping is blocked on extension-initiated fetches), start Ollama with explicit extension origin allowances:

```bash
OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" ollama serve
```
