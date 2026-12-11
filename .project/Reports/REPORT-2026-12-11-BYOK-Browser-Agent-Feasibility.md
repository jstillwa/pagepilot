# Feasibility Report: Cross-Browser (Chrome, Edge, Firefox) BYOK Agentic Browser-Control Extension

**Date:** 2026-12-11
**Scope:** Multi-track feasibility, ecosystem landscape, cross-browser MV3 API parity, BYOK provider architecture, agent control/safety, and store distribution research for a Chrome, Edge, and Firefox BYOK agentic browser-control extension.

---

## Executive Summary

A pure Manifest V3 WebExtension delivering BYOK / custom-provider / local-model agentic browser control across **Chrome, Edge, and Firefox** is **technically feasible** and addresses an unfilled gap in the current ecosystem — **provided the core control engine is built zero-CDP first** (injected-JS ARIA/DOM distillation + resilient DOM actuation + on-demand screenshots) behind a pluggable `BrowserDriver` interface.

Every mature open-source browser-agent extension today (Nanobrowser, Page Assist `page-action`, BrowserMCP, Playwriter) is Chromium-locked because it couples directly to `chrome.debugger` (CDP). Firefox `WONTFIX`'d `chrome.debugger` ([Bug 1241448](https://bugzilla.mozilla.org/show_bug.cgi?id=1241448)) and removed CDP entirely from its Remote Agent in Firefox 141 ([Bug 1882096](https://bugzilla.mozilla.org/show_bug.cgi?id=1882096)) in favor of external WebDriver BiDi, which requires launching Firefox with `--remote-debugging-port` and sets `navigator.webdriver = true`.

---

## Findings Table (Landscape & Capabilities)

| Dimension | Existing Status / Constraint | Recommended Architecture |
| --- | --- | --- |
| **Pure-Extension Landscape** | Nanobrowser (14.5k★, Apache-2.0) is Chromium-only CDP; Alibaba Page Agent (29.8k★, MIT) is zero-CDP but Chrome-only and text-only; Page Assist Firefox is read-only MV2; Tactus has ~7 DAU on AMO and strips tab management on Firefox; vendor agents (Claude in Chrome, Edge Copilot, Comet) allow zero BYOK. | Build clean on WXT with zero legacy CDP coupling, adapting Playwright's pure-JS ARIA snapshot pattern and Nanobrowser's deterministic safety/redaction patterns. |
| **Cross-Browser Automation** | Firefox lacks `chrome.debugger` and CDP. Without CDP, extensions lose `Event.isTrusted === true`, `DOM.setFileInputFiles`, and browser AXTree dumps. | Pure-JS ARIA/DOM distiller (`scripting.executeScript` with `allFrames: true`), open/closed Shadow DOM piercing, native prototype setter + React `_valueTracker` reset, `DataTransfer` file upload, session-scoped `world: "MAIN"` dialog guard, on-demand `tabs.captureVisibleTab()`, and clean human takeover for CAPTCHAs/MFA/OS pickers. |
| **MV3 Execution & Streaming** | Chrome/Edge MV3 Service Workers terminate after 30s idle, 5m single-event limit, or 30s `fetch()` TTFB — breaking reasoning models and slow local Ollama evals. | Host all LLM `fetch()`/SSE streams and the agent loop inside a single global Side Panel (`chrome.sidePanel` / `browser.sidebarAction`), checkpoint every turn to `storage.session`/IndexedDB, and keep the background script as a thin stateless tool-RPC router. |
| **BYOK Provider Layer** | Official SDKs total ~265 KB gz; Vercel AI SDK totals ~150–300 KB gz and hits Zod v4 `new Function` MV3 CSP issues without `z.config({ jitless: true })`. Anthropic requires `anthropic-dangerous-direct-browser-access: true`; Ollama returns HTTP 403 on `chrome-extension://` / `moz-extension://` `Origin` headers. | Thin custom 4-wire `fetch` + `eventsource-parser/stream` client (~15–25 KB gz): OpenAI Chat Completions SSE, OpenAI Responses SSE, Anthropic Messages SSE, and Gemini `:streamGenerateContent?alt=sse`. Handle Ollama via `declarativeNetRequest` `Origin` stripping (verify empirically on Firefox) plus `OLLAMA_ORIGINS` user guidance. |
| **API Key Storage** | `storage.local` is plaintext on disk and readable by content scripts on Firefox (Firefox lacks `storage.local.setAccessLevel`, [Bug 1724754](https://bugzilla.mozilla.org/show_bug.cgi?id=1724754)). `storage.sync` must never hold keys. | Passphrase-locked WebCrypto AES-256-GCM vault (PBKDF2 SHA-256, 600k iterations) at rest in `storage.local`, decrypted keys cached only in RAM-only `storage.session` (`TRUSTED_CONTEXTS` on Chrome, Edge, Firefox), plus session-only and explicit opt-in convenience modes. |
| **Security & Indirect Prompt Injection** | Authenticated browser agents hit the Lethal Trifecta; real-world exploits hit Comet, Opera Neon, Claude for Chrome, and Mozilla Tabstack. BYOK cannot assume a vendor-hardened model. | Physical Read-Only vs. Act tool separation, per-run nonce delimiters, WHATWG URL canonicalization + `declarativeNetRequest.updateSessionRules()` domain enforcement, deterministic action-sensitivity classifier + TOCTOU re-check, client-side PII/Luhn/`OffscreenCanvas` screenshot redaction, and `tab.incognito` no-persistence. |
| **Build Tooling** | Plasmo is unmaintained (rejected by AMO Policy 3.1); `mozilla/webextension-polyfill` was archived July 30, 2026. | WXT (`0.21.5`) targeting Chrome MV3, Edge MV3, and Firefox MV3 (`--mv3`), `minify: false`, using `wxt/browser` and `wxt/testing/vitest-plugin` + `wxt/testing/fake-browser`. |
| **Store Review Readiness** | Edge Policy 1.1.2 bans other-browser branding ("Chrome"); CWS bans remote command interpreters and treats BYOK DOM scraping as user data; AMO requires `data_collection_permissions` (`strict_min_version: "140.0"`), reproducible `-sources.zip`, and zero `incognito` persistence. | Browser-neutral name, fixed bounded tool set, `activeTab` + `optional_host_permissions` (`<all_urls>` on opt-in), first-run prominent disclosure, AMO manifest consent fields, and reviewer mock provider mode. |

---

## Commands & Verification Evidence

### Live Local Environment & Registry Census (2026-12-11)

```bash
node --version          # v24.23.0
pnpm --version          # 12.6.0
which pnpm npm git      # /usr/bin/pnpm, /usr/bin/npm, /usr/bin/git
which google-chrome     # /usr/bin/google-chrome (Firefox and Edge not installed locally)
npm view wxt version    # 0.21.5 (peerDeps: vite ^6.3.4||^7||^8, typescript >=5.4, web-ext >=9.2.0)
npm view eventsource-parser version  # 4.1.3 (exports: ".", "./stream"; engines: node >=22.12)
npm view preact version              # 11.2.0
npm view vitest version              # 5.1.2 (peerDeps: vite ^6.4||^7||^8)
npm view happy-dom version           # 21.0.4
npm view @biomejs/biome version      # 2.6.9
npm view typescript version          # 7.0.2
```

### Parallel Research Fan-Out Run

- Workflow run ID: `byok-browser-agent-extension-research-mxhyxh5b-oszboc` (5 parallel research tracks + 1 cross-check synthesis agent; zero missing tracks).
- Saved artifact: `/home/john/.pi/workflows/projects/chrome-byok-cc84ad778a24/runs/byok-browser-agent-extension-research-mxhyxh5b-oszboc.json.result-48155aeeb55b01e84194f8676fd09aaed258d611b4b1b635d906df1ec4522b68`

### Open Empirical Checks Carried Into Implementation

1. **Firefox DNR `Origin` header stripping on `moz-extension://` fetches to `http://localhost:11434`:** Confirm empirically on Firefox 140+ whether `declarativeNetRequest.updateDynamicRules()` removes `Origin` on extension-originated Ollama requests; keep `OLLAMA_ORIGINS` user guidance as the guaranteed fallback.
2. **TypeScript `7.0.2` vs `wxt@0.21.5`:** Confirm `pnpm typecheck` passes cleanly on TypeScript `7.0.2` during WS-1 bootstrap (or pin `typescript@^5.8` if WXT's generated types hit a TS7 incompatibility).

---

## Key Primary Sources

- Firefox CDP removal & `chrome.debugger` status: [Bug 1241448](https://bugzilla.mozilla.org/show_bug.cgi?id=1241448), [Bug 1882096](https://bugzilla.mozilla.org/show_bug.cgi?id=1882096), [Firefox Remote Security](https://firefox-source-docs.mozilla.org/remote/Security.html)
- Firefox storage access level gap: [Bug 1724754](https://bugzilla.mozilla.org/show_bug.cgi?id=1724754)
- MV3 Service Worker lifecycle & Sidebar APIs: [Chrome SW Lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle), [Chrome `sidePanel`](https://developer.chrome.com/docs/extensions/reference/api/sidePanel), [MDN `sidebarAction`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/sidebarAction), [Edge Sidebar Guide](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/sidebar)
- Security & Prompt Injection: [Lethal Trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/), [Google Chrome Agentic Security](https://security.googleblog.com/2025/12/architecting-security-for-agentic.html), [Anthropic Prompt Injection Defenses](https://anthropic.com/research/prompt-injection-defenses), [Brave Indirect Prompt Injection Advisories](https://brave.com/blog/indirect-prompt-injection/)
- Tooling & Store Policies: [WXT Docs](https://wxt.dev/), [CWS MV3 Requirements](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements), [Edge Developer Policies](https://learn.microsoft.com/en-us/microsoft-edge/extensions-chromium/store-policies/developer-policies), [Firefox AMO Add-on Policies](https://extensionworkshop.com/documentation/publish/add-on-policies/), [Firefox Built-in Data Consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)
