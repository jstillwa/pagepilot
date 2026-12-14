<h1 align="center">
  <img src="public/icon/icon.svg" alt="PagePilot icon" width="80" height="80" />
  <br />
  PagePilot
</h1>

<p align="center">
  <strong>Privacy-first, Bring-Your-Own-Key (BYOK) agentic browser assistant for Chrome, Edge, and Firefox.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Hippocratic%203.0%20Core-4f46e5" alt="Hippocratic License 3.0 Core" /></a>
  <a href="wxt.config.ts"><img src="https://img.shields.io/badge/Targets-Chrome%20%7C%20Edge%20%7C%20Firefox%20140%2B%20MV3-0f766e" alt="Chrome, Edge, and Firefox 140+ MV3" /></a>
  <a href="SECURITY.md"><img src="https://img.shields.io/badge/Control-Zero--CDP%20(No%20debugger)-1d4ed8" alt="Zero-CDP Control" /></a>
</p>

PagePilot lives in your browser's Side Panel and connects directly from your browser to your own LLM API key or local model server (Ollama, LM Studio, `llama.cpp`). There is no developer proxy, no subscription, and no telemetry—plus an offline **Mock (Demo / Test)** mode so anyone can inspect pages and verify safety gates without an API key.

## Live Screenshots

| Read Mode + Markdown & Receipt (Light) | Act Mode + HITL & Takeover (Dark) | Settings, Key Vault & Ollama Helper |
| --- | --- | --- |
| <img src="docs/screenshots/sidepanel-read-light.png" alt="PagePilot Side Panel in Read mode with formatted Markdown summary and collapsible action receipt in light theme" width="280" /> | <img src="docs/screenshots/sidepanel-hitl-dark.png" alt="PagePilot Side Panel in Act mode showing inline HITL Confirmation and Payment Takeover cards in dark theme" width="280" /> | <img src="docs/screenshots/settings-vault-light.png" alt="PagePilot Settings and Encrypted Key Vault drawer showing BYOK providers, Vault status, Ollama helper, and Domain Policy" width="280" /> |

### Store Promo Pack (`1280x800`)

<details>
<summary>Expand side-by-side 1280x800 browser + Side Panel promo screenshots</summary>

| Overview (Read Mode) | Safety Guardrails (Act Mode) | BYOK &amp; Local Model Setup |
| --- | --- | --- |
| <img src="docs/screenshots/store-1280x800-overview.png" alt="1280x800 overview showing demo workspace and PagePilot Side Panel in Read mode" width="380" /> | <img src="docs/screenshots/store-1280x800-safety.png" alt="1280x800 safety screenshot showing Act mode HITL confirmation and payment takeover" width="380" /> | <img src="docs/screenshots/store-1280x800-byok.png" alt="1280x800 BYOK screenshot showing provider config, encrypted vault, and Ollama helper" width="380" /> |

</details>

## Features & Security Model

PagePilot enforces eight platform-level invariants (`INV-001`..`INV-008`) designed around authenticated browser sessions:

- **Zero-CDP Page Control (`INV-001`):** Inspects and actuates pages (including open/closed Shadow DOM, same-origin iframes, and React/SPA inputs) using standard MV3 APIs (`activeTab`, `scripting`, `tabs`, `webNavigation`, `declarativeNetRequest`, `storage`, `alarms`, `sidePanel`/`sidebarAction`) with zero `debugger` permission.
- **Bounded Tools & Zero Dynamic Code (`INV-002`):** Runs only a fixed, compiled tool allowlist with strict extension CSP (`script-src 'self'; object-src 'self'`). `eval()`, `new Function()`, and `innerHTML` / `dangerouslySetInnerHTML` are banned at lint and build gates.
- **Physical `Read` vs. `Act` Separation (`INV-003`):** Every session defaults to `Read` mode. In `Read` mode, clicking, typing, form, navigation, and tab-opening tools are removed from the LLM tool schema and rejected by the background RPC router.
- **Encrypted Local Key Vault (`INV-004`):** API keys are encrypted at rest in `storage.local` with WebCrypto AES-256-GCM (`PBKDF2-SHA256`, 600,000 iterations), cached only in RAM-backed `storage.session` while unlocked with configurable auto-lock, and never written to `storage.sync`.
- **Human-in-the-Loop Gates & TOCTOU Protection (`INV-005`):** Payment/checkout flows, login/MFA prompts, CAPTCHAs, and file pickers always pause for manual human takeover. Destructive actions, form submissions, OAuth consents, uploads, and cross-origin navigations require inline confirmation plus live DOM re-verification immediately before dispatch.
- **Domain Policy & Private Browsing Hygiene (`INV-006`):** Privileged schemes, extension stores, cloud metadata IPs, and default banking, password-manager, and IdP guardlists are blocked and enforced via session `declarativeNetRequest` rules. Incognito/Private tabs suppress all persistent checkpoints and history.
- **Client-Side PII & Screenshot Redaction (`INV-007`):** Passwords, OTPs, hidden inputs, credit-card fields, Luhn-valid card numbers, private keys, and sensitive URL query parameters are scrubbed from snapshots and masked with opaque rectangles in `OffscreenCanvas` screenshots before leaving the browser.
- **Side-Panel Streaming & Checkpointing (`INV-008`):** LLM SSE streams run inside the Side Panel document—avoiding MV3 Service Worker idle timeouts—with turn checkpointing to `storage.session` and IndexedDB.

## Supported Providers

PagePilot streams directly from the Side Panel across 4 wire protocols and 11 built-in provider profiles:

| Provider | Profile ID | Wire Protocol | Default Base URL | Default Model | Auth / Mode |
| --- | --- | --- | --- | --- | --- |
| OpenAI (Responses) | `openai-responses` | `openai-responses` | `https://api.openai.com/v1` | `gpt-4.1` | `Bearer` key required |
| OpenAI (Chat Completions) | `openai-chat` | `openai-chat` | `https://api.openai.com/v1` | `gpt-4.1-mini` | `Bearer` key required |
| Anthropic | `anthropic` | `anthropic` | `https://api.anthropic.com/v1` | `claude-sonnet-4-20250514` | `x-api-key` required |
| Google Gemini | `gemini` | `gemini` | `https://generativelanguage.googleapis.com/v1beta` | `gemini-2.5-flash` | `x-goog-api-key` required |
| OpenRouter | `openrouter` | `openai-chat` | `https://openrouter.ai/api/v1` | `openai/gpt-4.1-mini` | `Bearer` key required |
| Azure AI Foundry (v1) | `azure-foundry` | `openai-responses` | Custom endpoint required | `gpt-4.1` | `api-key` required |
| Ollama (Local) | `ollama` | `openai-chat` | `http://localhost:11434/v1` | `qwen2.5:7b` | Local (key optional) |
| LM Studio (Local) | `lmstudio` | `openai-chat` | `http://localhost:1234/v1` | `local-model` | Local (key optional) |
| llama.cpp (Local) | `llamacpp` | `openai-chat` | `http://localhost:8080/v1` | `default` | Local (key optional) |
| Custom OpenAI-Compatible | `custom-openai` | `openai-chat` | Custom endpoint required | Custom model | Key optional (`Bearer`) |
| Mock (Demo / Test) | `mock` | `mock` | None (offline) | `mock-agent-v1` | Zero network egress |

## Quick Start & Developer Sideloading

### Prerequisites

Verified with Node.js `v24.23.0` and `pnpm@12.6.0`:

```bash
pnpm install --frozen-lockfile
```

### Google Chrome

1. Build the Chrome MV3 bundle:

   ```bash
   pnpm build:chrome
   ```

2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select `.output/chrome-mv3/`.
4. Click the **PagePilot** toolbar icon to open the Side Panel, accept the first-run data disclosure, and configure a provider (or pick **Mock (Demo / Test)** to try without an API key).

### Microsoft Edge

1. Build the Edge MV3 bundle:

   ```bash
   pnpm build:edge
   ```

2. Open `edge://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select `.output/edge-mv3/`.
4. Click the **PagePilot** toolbar icon to open the Edge Side Panel.

### Mozilla Firefox (140+)

1. Build the Firefox MV3 bundle (`--mv3` is required):

   ```bash
   pnpm build:firefox
   ```

2. Open `about:debugging#/runtime/this-firefox` in Firefox 140 or newer.
3. Click **Load Temporary Add-on...** and select `.output/firefox-mv3/manifest.json`.
4. Click the **PagePilot** toolbar icon (or press `Ctrl+B` / `Cmd+B`) to toggle the Sidebar, and click **Grant site access** in the top bar when inspecting a tab.

## Local Model Setup (Ollama / LM Studio / `llama.cpp`)

Local servers frequently reject extension `fetch()` requests with `HTTP 403` because browsers attach a `chrome-extension://` or `moz-extension://` `Origin` header:

1. In **Settings & Key Vault**, select **Ollama (Local)** (or **LM Studio** / **`llama.cpp`**) and click **Enable Localhost Origin-Strip Rule** to grant `http://localhost/*` permission and register the scoped `declarativeNetRequest` `modifyHeaders` rule that strips `Origin` on extension-initiated localhost requests.
2. Live E2E testing on Mozilla Firefox `162.0` (`pnpm e2e:firefox`) verified that pre-rule `moz-extension://` `fetch()` calls receive `HTTP 403`, and enabling the DNR `modifyHeaders` rule restores `HTTP 200`.
3. If your local server still rejects extension origins (or you disable the DNR rule), start Ollama with explicit origin allowances:

```bash
OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" ollama serve
```

## Verification & Reproducible Screenshots

Run the full CI verification suite (lint, typecheck, 208 unit/integration tests, and Chrome/Edge/Firefox MV3 build & `web-ext lint` gates):

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm verify:builds
```

Run live headless browser E2E suites or regenerate all 6 screenshots in `docs/screenshots/` (requires `/usr/bin/google-chrome`, `Xvfb`, `xdotool`, and `scrot` on Linux):

```bash
pnpm e2e:all
pnpm screenshots
```

## Documentation & License

- [Privacy Policy](PRIVACY.md) — Data handling, direct BYOK egress, vault hygiene, and store disclosures
- [Security Policy](SECURITY.md) — Threat model, invariants (`INV-001`..`INV-008`), and private vulnerability reporting
- [Store Submission Pack](docs/STORE_LISTING.md) — Copy-paste Chrome Web Store, Edge Add-ons, and Firefox AMO metadata & reviewer guide
- [Source Code Review Guide](SOURCE_CODE_REVIEW.md) — Reproducible AMO build instructions (`build.minify: false`)
- [Contributing Guide](CONTRIBUTING.md) — Architecture rules, code discipline, and PR checklist
- [Changelog](CHANGELOG.md) — Release history (`Keep a Changelog`)
- [License](LICENSE) — Hippocratic License 3.0 Core (Copyright 2026 John Stillwagen)
