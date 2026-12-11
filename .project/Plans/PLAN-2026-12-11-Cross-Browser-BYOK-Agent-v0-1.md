# Plan: Cross-Browser BYOK Agentic Browser-Control Extension (v0.1 Alpha)

**Derived From:** `.project/Reports/REPORT-2026-12-11-BYOK-Browser-Agent-Feasibility.md` and operator architectural decisions (zero-CDP v0.1, thin custom 4-wire LLM client, fast-store-review permissions, dev/sideloaded alpha first, browser-neutral placeholder name).
**Standing Rules:** Repo and org rules live in `~/.nx-it-project-baseline/BASELINE.md` and `.agent/` standards (`STD-Markdown.md`, `STD-Conventional-Commits.md`, `STD-Language-Tooling.md`).

---

## Outcome

Deliver a working, dev/sideloadable v0.1 alpha Manifest V3 WebExtension built from a single WXT TypeScript codebase for **Chrome, Microsoft Edge, and Firefox** that provides BYOK / custom-provider / local-model agentic browser control with zero `chrome.debugger` (CDP) dependency, a thin custom 4-wire SSE client (`eventsource-parser`), a passphrase-locked WebCrypto API-key vault, a resilient pure-JS ARIA/DOM perception and actuation engine, and deterministic client-side prompt-injection and privacy guardrails engineered for fast Chrome Web Store, Edge Add-ons, and Firefox AMO review readiness.

---

## Invariants

Every workstream derives its implementation and test assertions from these eight invariants:

| ID | Invariant (Platform-Enforceable Form) | Enforcement Boundary |
| --- | --- | --- |
| `INV-001` | Zero-CDP parity: Every Chrome, Edge, and Firefox build omits `debugger` from `permissions` and `optional_permissions` and routes all page control through `BrowserDriver` using standard MV3 APIs (`scripting`, `tabs`, `webNavigation`, `declarativeNetRequest`, `storage`, `alarms`, `sidePanel`/`sidebarAction`). | `wxt.config.ts`, `scripts/verify-builds.mjs`, `src/driver/types.ts` |
| `INV-002` | Bounded local tools: The agent executes only the fixed compiled tool set (`read_page`, `click`, `type_text`, `select_option`, `scroll`, `press_key`, `upload_file`, `navigate`, `manage_tabs`, `capture_view`, `ask_user`); no LLM output reaches `eval`, `new Function`, or arbitrary script execution. | `src/agent/tools.ts`, `src/background/rpc.ts`, Biome / static gate |
| `INV-003` | Physical Read vs. Act separation: In `read` mode, all mutating, navigating, and tab-opening tools are omitted from the LLM request schema AND rejected by the background RPC router if invoked. | `src/agent/orchestrator.ts`, `src/background/rpc.ts` |
| `INV-004` | Secret and vault isolation: API keys never touch `storage.sync`, content scripts, page worlds, DOM snapshots, receipts, or logs; persistent keys in `storage.local` are encrypted with AES-256-GCM (PBKDF2 SHA-256, 600,000 iterations, random 16-byte salt, fresh 96-bit IV) unless the user explicitly enables unencrypted convenience mode; unlocked keys reside exclusively in RAM-only `storage.session`. | `src/vault/crypto.ts`, `src/vault/vault-store.ts` |
| `INV-005` | Deterministic action gating and TOCTOU safety: Payment/checkout targets always trigger `ask_user` takeover; destructive, write/submit, OAuth, credential, upload, and cross-origin actions require explicit side-panel user confirmation derived from live DOM metadata (never LLM self-reporting) and re-verified against the live target element immediately prior to dispatch. | `src/safety/action-classifier.ts`, `src/injected/actuator.ts`, `src/agent/orchestrator.ts` |
| `INV-006` | Domain policy and private-browsing hygiene: Privileged schemes (`chrome:`, `edge:`, `about:`, `*-extension:`, `file:`, `javascript:`, `data:`) and blocked domains are rejected via WHATWG canonicalization (trailing dot stripped, punycode normalized) and enforced via `declarativeNetRequest.updateSessionRules()` during active runs; when any attached tab has `incognito === true`, zero history, checkpoints, or logs are written to persistent storage. | `src/safety/domain-policy.ts`, `src/safety/dnr-policy.ts`, `src/agent/session-store.ts` |
| `INV-007` | Client-side PII and secret redaction: Password, hidden, file, OTP, `cc-*`, secret-named fields, 13–19 digit Luhn-valid numbers, and sensitive query parameters are redacted from snapshots/receipts/logs and painted over with opaque rectangles via `OffscreenCanvas` before any payload leaves the browser. | `src/safety/redactor.ts`, `src/driver/screenshot.ts` |
| `INV-008` | SW-resilient streaming and checkpointing: All LLM `fetch()`/SSE streams and the agent loop execute in the Side Panel document (never the background Service Worker); every completed turn and tool receipt checkpoints immediately to `storage.session` (and IndexedDB for non-incognito tabs). | `entrypoints/sidepanel/`, `src/agent/orchestrator.ts`, `src/agent/session-store.ts` |

---

## Source Table (Single Source of Truth)

### Toolchain & Verified Dependency Pins

Verified on live host (`node v24.23.0`, `pnpm 12.6.0`, `/usr/bin/google-chrome` installed; Firefox and Edge binaries absent on host):

| Package | Version | Purpose | Critical Constraint |
| --- | --- | --- | --- |
| `wxt` | `^0.21.5` | Multi-browser MV3 build, dev, zip | Always build Firefox with `--mv3`; import test helpers from `wxt/testing/vitest-plugin` and `wxt/testing/fake-browser` (barrel removed in 0.21). |
| `eventsource-parser` | `^4.1.3` | Streaming SSE parser | Import `EventSourceParserStream` from `eventsource-parser/stream` with `{ onError: 'terminate', maxBufferSize }`. |
| `preact` | `^11.2.0` | Lean Side Panel UI (~4 KB gz) | Configure `tsconfig.json` with `"jsx": "react-jsx"` and `"jsxImportSource": "preact"`; zero `innerHTML`. |
| `vite` | `^8.4.0` | Bundler peerDep for WXT & Vitest | Set `build.minify = false` for clean store review and reproducible AMO sources. |
| `typescript` | `^5.8.0` or `^7.0.2` | Type checking | Verify `wxt@0.21.5` compatibility with `7.0.2` in WS-1; fall back to `^5.8.3` if WXT types fail under TS7. |
| `vitest` | `^5.1.2` | Unit & integration test runner | Configure with `WxtVitest()` plugin. |
| `happy-dom` | `^21.0.4` | DOM environment for distiller/actuator tests | Used for unit testing Shadow DOM, ARIA snapshots, and SPA input actuation. |
| `@biomejs/biome` | `^2.6.9` | Linting and formatting | Enforce no `eval`/`new Function`/`dangerouslySetInnerHTML`. |
| `web-ext` | `>=9.2.0` | Firefox `.xpi` manifest & AMO lint | PeerDep of WXT; invoked in build verification gate (`web-ext lint`). |

### Manifest & Permission Matrix

| Field | Chrome MV3 | Edge MV3 | Firefox MV3 (`--mv3`) |
| --- | --- | --- | --- |
| `name` | `__MSG_extName__` ("BYOK Browser Agent (Alpha)") | Identical (zero `"Chrome"` strings — Edge Policy 1.1.2) | Identical |
| `permissions` | `["activeTab", "scripting", "tabs", "webNavigation", "declarativeNetRequest", "storage", "alarms", "sidePanel"]` | Identical | `["activeTab", "scripting", "tabs", "webNavigation", "declarativeNetRequest", "storage", "alarms"]` (WXT emits `sidebar_action`; `contextualIdentities` optional if enabled) |
| `optional_host_permissions` | `["<all_urls>", "http://localhost/*", "http://127.0.0.1/*"]` | Identical | Identical (Firefox 128+) |
| `browser_specific_settings.gecko` | Omitted | Omitted | `id`, `strict_min_version: "140.0"`, `data_collection_permissions: { required: ["websiteContent", "browsingActivity"], optional: [] }` |
| `sidebar` meta | `entrypoints/sidepanel/index.html` (`open_at_install: false`) | Identical | Identical (WXT maps to `sidebar_action`) |
| `content_security_policy` | `extension_pages: "script-src 'self'; object-src 'self'"` | Identical | Identical |

### File & Module Map

| Area | Target Paths | Owner WS | Enforces |
| --- | --- | --- | --- |
| Repo & Build Config | `package.json`, `tsconfig.json`, `biome.json`, `vitest.config.ts`, `wxt.config.ts`, `_locales/en/messages.json`, `scripts/verify-builds.mjs`, `SOURCE_CODE_REVIEW.md` | WS-1 | `INV-001`, `INV-002` |
| Vault & Permissions | `src/vault/crypto.ts`, `src/vault/vault-store.ts`, `src/providers/registry.ts`, `src/permissions/host-permissions.ts` | WS-2 | `INV-004` |
| 4-Wire LLM Client | `src/llm/types.ts`, `src/llm/client.ts`, `src/llm/adapters/openai-chat.ts`, `src/llm/adapters/openai-responses.ts`, `src/llm/adapters/anthropic.ts`, `src/llm/adapters/gemini.ts`, `src/llm/adapters/mock.ts` | WS-3 | `INV-008` |
| Zero-CDP Driver & Injected Scripts | `src/driver/types.ts`, `src/driver/zero-cdp-driver.ts`, `src/driver/screenshot.ts`, `src/injected/distiller.ts`, `src/injected/actuator.ts`, `src/injected/dialog-guard.ts`, `src/background/rpc.ts`, `entrypoints/background.ts` | WS-4 | `INV-001`, `INV-002`, `INV-003`, `INV-007` |
| Safety & Redaction | `src/safety/domain-policy.ts`, `src/safety/dnr-policy.ts`, `src/safety/action-classifier.ts`, `src/safety/redactor.ts`, `src/safety/prompt-framing.ts` | WS-5 | `INV-005`, `INV-006`, `INV-007` |
| Agent Core & Checkpoints | `src/agent/tools.ts`, `src/agent/orchestrator.ts`, `src/agent/session-store.ts` | WS-6 | `INV-002`, `INV-003`, `INV-005`, `INV-006`, `INV-008` |
| Side Panel UI & E2E | `entrypoints/sidepanel/index.html`, `entrypoints/sidepanel/main.tsx`, `entrypoints/sidepanel/App.tsx`, `entrypoints/sidepanel/components/*`, `scripts/e2e-chrome.mjs`, `tests/**/*` | WS-7 | `INV-003`, `INV-004`, `INV-005`, `INV-008` |

---

## Preconditions

1. Operator approves kicking off implementation and initializing the git repository at `/home/john/git/github.com/jstillwa/chrome-byok` (`git init -b main`), committing `.project/Reports/` and `.project/Plans/` as the baseline planning commit.
2. Live host tooling verified via command census (Node `v24.23.0`, pnpm `12.6.0`, git, `/usr/bin/google-chrome`).
3. No external cloud API credentials are required for CI or local verification — all automated LLM tests run against `src/llm/adapters/mock.ts` and recorded SSE fixtures.

---

## Ordered Workstreams

### WS-1: Repo Bootstrap, WXT Multi-Browser Scaffold & Verification Gate

- **Inputs:** Source Table (Toolchain, Manifest Matrix, File Map).
- **Steps:**
  1. Initialize `package.json` (`"type": "module"`, `"packageManager": "pnpm@12.6.0"`), install pinned dependencies from the Source Table, and verify `tsc --noEmit` compatibility (pinning `typescript@^5.8.3` if `7.0.2` conflicts with WXT generated types).
  2. Configure `wxt.config.ts` with multi-target manifest generation (`chrome`, `edge`, `firefox` MV3), `build.minify: false`, `_locales/en/messages.json` (browser-neutral placeholder name, zero `"Chrome"` strings), `browser_specific_settings.gecko` (`strict_min_version: "140.0"`, `data_collection_permissions`), and strict CSP.
  3. Configure `biome.json` (banning `eval`, `new Function`, `dangerouslySetInnerHTML`), `vitest.config.ts` (`WxtVitest()`), and minimal `entrypoints/background.ts` + `entrypoints/sidepanel/index.html` (`<meta name="manifest.open_at_install" content="false" />`).
  4. Write `scripts/verify-builds.mjs` that builds all 3 targets (`wxt build -b chrome`, `wxt build -b edge`, `wxt build -b firefox --mv3`), inspects each generated `manifest.json` against the Source Table (`INV-001` no `debugger`, no `"Chrome"` string in Edge manifest, Firefox `manifest_version === 3` + `data_collection_permissions` + `strict_min_version >= 140.0`, no `eval`/`new Function` in built JS bundles), and runs `web-ext lint` on the Firefox output.
  5. Add `SOURCE_CODE_REVIEW.md` documenting exact reproducible build commands for future AMO submissions.
- **Acceptance:** `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `node scripts/verify-builds.mjs` all exit `0`.

### WS-2: Secure BYOK Vault, Provider Registry & Dynamic Permissions

- **Inputs:** `INV-004`, Manifest Matrix, WS-1 scaffold.
- **Steps:**
  1. Implement `src/vault/crypto.ts`: WebCrypto PBKDF2 (SHA-256, 600,000 iterations, random 16-byte salt) → non-extractable AES-256-GCM `CryptoKey`, fresh 96-bit IV per encryption, authenticated decrypt with typed `VaultWrongPassphraseError` vs `VaultCorruptError`.
  2. Implement `src/vault/vault-store.ts` supporting 3 modes: `vault` (default — encrypted ciphertext in `storage.local`, decrypted keys cached only in `storage.session`), `session` (keys in `storage.session` only), and `convenience` (explicit opt-in plaintext in `storage.local`, defensively calling `storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })`). Never touch `storage.sync`. Wire `alarms` auto-lock timer clearing `storage.session`.
  3. Implement `src/providers/registry.ts` with typed provider profiles and sensible defaults: OpenAI (Responses + Chat), Anthropic, Google Gemini, OpenRouter, Azure Foundry v1, Ollama (`http://localhost:11434/v1`), LM Studio (`http://localhost:1234/v1`), `llama.cpp`, Custom OpenAI-Compatible, and Mock (test/demo).
  4. Implement `src/permissions/host-permissions.ts` to request per-provider origin permissions and opt-in `<all_urls>` via `browser.permissions.request()` inside user gesture handlers, gracefully handling Firefox runtime permission revocation (`browser.permissions.onRemoved`). Add an optional `declarativeNetRequest.updateDynamicRules()` helper to strip the `Origin` header on extension requests to user-configured `localhost:11434` Ollama endpoints (while preserving `Host`), paired with clear `OLLAMA_ORIGINS` fallback diagnostics on HTTP 403.
- **Acceptance:** Unit tests verify round-trip encryption, wrong-passphrase rejection, IV uniqueness, zero writes to `storage.sync`, auto-lock clearing `storage.session`, and permission-denial error handling.

### WS-3: Thin Custom 4-Wire Streaming LLM Client

- **Inputs:** `INV-008`, `eventsource-parser@4.1.3` (`EventSourceParserStream`), WS-2 provider types.
- **Steps:**
  1. Define canonical wire-agnostic request/response/stream types in `src/llm/types.ts` (text deltas, reasoning deltas, streamed tool calls with incremental JSON argument assembly, vision image content blocks, token usage, `AbortSignal`, structured retryable vs fatal error taxonomy).
  2. Implement the 4 SSE adapters using `fetch` + `TextDecoderStream` + `EventSourceParserStream({ onError: 'terminate', maxBufferSize: 1024 * 1024 })`:
     - `src/llm/adapters/openai-chat.ts` (Chat Completions SSE; supports OpenAI, OpenRouter, Ollama `/v1`, LM Studio, llama.cpp, LiteLLM, Bifrost, vLLM; detects Ollama/llama.cpp 403 and attaches actionable remediation hint).
     - `src/llm/adapters/openai-responses.ts` (OpenAI Responses API SSE including reasoning items and function-call output items; covers OpenAI reasoning models, Azure Foundry v1, Bedrock Mantle).
     - `src/llm/adapters/anthropic.ts` (Anthropic Messages SSE; injects `anthropic-dangerous-direct-browser-access: true`, `anthropic-version`, handles `content_block_start`/`delta`/`stop` for text + `tool_use` + thinking).
     - `src/llm/adapters/gemini.ts` (Gemini `:streamGenerateContent?alt=sse`; sends `x-goog-api-key` header, never `?key=` query param; maps `functionCall` / `functionResponse` and `inlineData` images).
  3. Implement `src/llm/adapters/mock.ts` (scripted deterministic responses + tool calls for CI tests and reviewer demo mode) and dispatcher `src/llm/client.ts`.
- **Acceptance:** Fixture-driven Vitest suite verifies all 4 adapters across multi-chunk SSE splits, multi-tool calls, vision payloads, `AbortSignal` mid-stream cancellation, HTTP 401/403/429/5xx mapping, and zero URL-param key leakage.

### WS-4: Zero-CDP `BrowserDriver`, ARIA/DOM Distiller & Resilient Actuation

- **Inputs:** `INV-001`, `INV-002`, `INV-003`, `INV-007`, WS-1/WS-3.
- **Steps:**
  1. Define `BrowserDriver` interface (`src/driver/types.ts`) and background RPC router (`src/background/rpc.ts`, wired in `entrypoints/background.ts`) enforcing `INV-002` (compiled tool allowlist only) and `INV-003` (independent rejection of mutating RPCs when session mode is `read`).
  2. Implement pure-JS ARIA/DOM distiller (`src/injected/distiller.ts`) injected across frames via `scripting.executeScript({ target: { tabId, allFrames: true } })` and stitched via `webNavigation.getAllFrames`:
     - Open + closed Shadow DOM recursion (`chrome.dom?.openOrClosedShadowRoot?.(el) ?? (el as any).openOrClosedShadowRoot ?? el.shadowRoot`) and `<slot>.assignedNodes()` traversal.
     - Visibility & actionability filtering (`checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })`, `cursor: pointer` click roots, scroll container metrics, ARIA virtualization hints `aria-rowcount`/`aria-posinset`, explicit `input[type=file]` discovery).
     - Frame-scoped refs (`f{frameId}_e{n}`) and **record-context fingerprints** (hash of enclosing `row`/`listitem`/`article` context).
     - Skip `<10x10px` tracking iframes and gracefully handle partial frame-permission results across Chrome vs Firefox.
  3. Implement resilient actuator (`src/injected/actuator.ts`):
     - Click/focus with `{ bubbles: true, composed: true }` + shadow-root `elementFromPoint` hit-testing.
     - Controlled SPA inputs: native prototype value setter (`HTMLInputElement.prototype` / `HTMLTextAreaElement.prototype`), React `_valueTracker` reset, `beforeinput` + `input` + `change`, mandatory readback verification.
     - Rich-text `contenteditable` editors: `Selection`/`Range` + `beforeinput` / `document.execCommand('insertText')`.
     - Direct `<select>` option selection + `change`; wheel + `scrollTop` scrolling on inner scroll containers; keyboard dispatch (`keydown`/`keypress`/`keyup`).
     - Chunked user-provided attachment bytes → `new DataTransfer()` + `new File()` assigned to `input.files` + `input`/`change`.
     - Compact structured **action receipts** (`dispatched`, `effect: 'changed' | 'none'`, `postcondition: 'met' | 'unmet'`, value/text readback, outline diff).
  4. Implement session-scoped `world: "MAIN"` `document_start` dialog guard (`src/injected/dialog-guard.ts`) on active agent tabs so synchronous `alert`/`confirm`/`prompt` never deadlock `executeScript` (logs message; returns `false` on `confirm` and `null` on `prompt` by default so destructive confirms are never auto-accepted).
  5. Implement on-demand viewport screenshot helper (`src/driver/screenshot.ts`): `tabs.captureVisibleTab()`, `OffscreenCanvas` downscaling (max 1280px long edge) with inverse coordinate scaling metadata, and sensitive-region opaque masking.
- **Acceptance:** `happy-dom` unit tests verify distiller (ARIA roles, closed/open Shadow DOM, `opacity: 0` filtering, record-context fingerprinting), actuator (React-like controlled input, `contenteditable`, `<select>`, `DataTransfer` file upload, postcondition readback), dialog guard, and background RPC `read`-mode rejection.

### WS-5: Deterministic Safety, Domain Policy, Redaction & HITL Guardrails

- **Inputs:** `INV-005`, `INV-006`, `INV-007`, WS-4 driver types.
- **Steps:**
  1. Implement `src/safety/domain-policy.ts`: WHATWG URL canonicalizer (strips trailing dots, normalizes punycode/IDNA, blocks privileged schemes `chrome:`, `edge:`, `about:`, `*-extension:`, `file:`, `javascript:`, `data:`, and rejects malformed/backslash/hex-IP tricks) + configurable allowlist/blocklist + default guardlist for banking/password-manager/IdP patterns.
  2. Implement `src/safety/dnr-policy.ts`: manages session-scoped `declarativeNetRequest.updateSessionRules()` rules blocking disallowed navigation/subresource domains during active agent runs, paired with a `webNavigation.onCommitted` backup check and guaranteed cleanup when a run stops or crashes.
  3. Implement `src/safety/action-classifier.ts`: deterministic classifier inspecting live element role, accessible name, owning `<form>` method/action, URL path, and nearby currency tokens to assign `allow` | `confirm` | `takeover`:
     - `takeover`: payments/checkouts, login/password/MFA/OTP/passkey forms, CAPTCHA challenges, File System Access pickers.
     - `confirm`: destructive keywords (`delete`, `remove`, `revoke`, `close account`, `transfer`), communication/publish/form submits (non-GET), OAuth/consent approvals, file uploads, cross-origin navigations.
     - Include **TOCTOU re-verification**: re-run classification and compare `(accessibleName, recordFingerprint, formAction)` immediately before dispatch; abort with `TARGET_CHANGED` on drift.
  4. Implement `src/safety/redactor.ts`: redacts `<input type="password|hidden|file">`, `autocomplete="cc-*|one-time-code|*-password"`, secret-named fields, 13–19 digit Luhn-valid numbers, and sensitive query parameters (`token`, `key`, `secret`, `auth`, `code`, `password`, `session`, `sig`) from snapshots, receipts, and logs; emits bounding rects for `OffscreenCanvas` screenshot masking.
  5. Implement `src/safety/prompt-framing.ts`: per-session cryptographic random nonce delimiters (`crypto.getRandomValues`) wrapping all untrusted page data, URLs, tab titles, and dialog messages, keeping the user goal and system instructions immutable.
- **Acceptance:** Unit tests cover prompt-injection bypass fixtures (`perplexity.ai.` trailing dot, punycode, `javascript:`, `opacity: 0` hidden prompt text), Luhn credit-card redaction, TOCTOU target mutation abort (`"Preview"` → `"Pay now"`), DNR rule creation/teardown, and `takeover` classification on payment/CAPTCHA/login controls.

### WS-6: Side-Panel-Hosted Agent Orchestrator & Turn Checkpointing

- **Inputs:** `INV-002`, `INV-003`, `INV-005`, `INV-006`, `INV-008`, WS-2/WS-3/WS-4/WS-5.
- **Steps:**
  1. Define the fixed compiled tool registry (`src/agent/tools.ts`) with JSON Schemas and strict mode filtering (`read` mode exposes only `read_page`, `scroll`, `capture_view`, `ask_user`; `act` mode enables the full bounded set).
  2. Implement `src/agent/session-store.ts`: checkpoints every completed turn and tool receipt to `storage.session` + IndexedDB (auto-suppressed completely whenever any attached tab has `incognito === true`, per `INV-006`).
  3. Implement `src/agent/orchestrator.ts` running inside the Side Panel context:
     - Streams LLM responses via `src/llm/client.ts` with `AbortController` instant stop.
     - Tracks explicitly attached session tabs (`Set<tabId>`, never enumerating ambient user tabs); exposes optional Firefox `contextualIdentities` isolated container tab launcher when available.
     - Executes tool calls through `BrowserDriver` → `ActionClassifier` → HITL approval / `takeover` pause-and-resume promise → TOCTOU check → redaction → nonce-delimited tool result.
     - Enforces loop circuit breakers: configurable max turns (default `20`), hard stop on `5` consecutive tool errors or `3` consecutive `effect: 'none'` retries on the same ref.
     - Elides screenshots older than the most recent turn from conversation history to cap token cost.
- **Acceptance:** Integration tests using `mock` LLM adapter + `fakeBrowser` verify `read`-mode tool omission, HITL approval/rejection flow, `TARGET_CHANGED` abort, circuit-breaker halt, screenshot elision, checkpoint/resume across simulated panel reload, and zero persistent writes on `incognito: true` tabs.

### WS-7: Side Panel UI (Preact) & Live Chrome E2E Verification

- **Inputs:** WS-1 through WS-6, `INV-003`, `INV-004`, `INV-005`, `INV-008`.
- **Steps:**
  1. Build the global Side Panel UI (`entrypoints/sidepanel/App.tsx` + components) reacting to `tabs.onActivated`/`tabs.onUpdated`:
     - **First-run Prominent Disclosure** screen explaining BYOK data flow (DOM/screenshots sent only to the user's configured provider) before first run.
     - **Top Bar:** `Read` / `Act` segmented toggle (default `Read`), active attached tab pill + site permission status button, Vault lock icon, and prominent `Stop` button during active runs.
     - **Transcript & Action Stream:** Safe Preact text/code renderer (zero `innerHTML`, zero remote image loading in Markdown to prevent Markdown exfiltration), streaming assistant output, collapsible structured action receipts, and inline **Confirmation / Human Takeover** cards displaying deterministic element metadata (target label, origin, form action, risk reason).
     - **Settings / Vault Drawer:** Passphrase vault unlock/lock/mode selector (`Vault` / `Session-Only` / `Convenience` with warning), provider & model picker (including Mock Demo mode), custom base URL + local Ollama setup diagnostic, domain allow/blocklist editor, and opt-in `<all_urls>` autonomous permission toggle.
  2. Write `scripts/e2e-chrome.mjs`: launches `/usr/bin/google-chrome` with the built `.output/chrome-mv3` extension loaded against a local Node HTTP fixture server serving test pages (React-like controlled input, closed Shadow DOM, cross-origin iframe, `alert`/`confirm` page, checkout button) and verifies real extension loading, ARIA snapshot extraction, actuation, and safety gating using the Mock provider.
- **Acceptance:** All Vitest suites pass, `node scripts/verify-builds.mjs` passes across Chrome, Edge, and Firefox MV3 (including `web-ext lint`), and `node scripts/e2e-chrome.mjs` passes on `/usr/bin/google-chrome`.

---

## Edge Cases & Platform Nuances

| Edge Case | Mitigation (Verified in Research Report) |
| --- | --- |
| Edge Sidebar tab-switch bug (Issue #142) & Firefox lack of per-tab sidebar hiding | Use one global/window-scoped sidebar document reacting to `tabs.onActivated`; never rely on per-tab panel hiding. |
| Chrome 30s SW `fetch()` TTFB kill on reasoning/Ollama models | Host all LLM streams and the agent loop in the Side Panel document (`INV-008`). |
| Firefox missing `storage.local.setAccessLevel` | Default to WebCrypto AES-256-GCM vault at rest + `storage.session` (`TRUSTED_CONTEXTS`) when unlocked (`INV-004`). |
| Firefox runtime host-permission revocation | Listen to `browser.permissions.onRemoved` and degrade cleanly to an inline "Grant site access" prompt. |
| Ollama HTTP 403 on `chrome-extension://` / `moz-extension://` | Register `declarativeNetRequest` `Origin`-strip rule for configured `localhost:11434` endpoint AND display exact `OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*"` fix if 403 persists (especially on Firefox until empirically verified). |
| Synchronous `alert()`/`confirm()` freezing `executeScript` | Inject session-scoped `world: "MAIN"` `document_start` dialog guard on attached agent tabs; never auto-confirm `confirm()`. |
| Cross-origin `allFrames: true` failure in Chrome vs partial results in Firefox | Query `webNavigation.getAllFrames`, filter to frames matching granted origins before per-frame injection when `<all_urls>` is not granted, and surface skipped-iframe notice to the agent. |
| Restricted pages (`chrome://`, `edge://`, `about:*`, AMO, PDF viewer) | Detect before injection via `domain-policy.ts` and return a structured `RESTRICTED_SURFACE` error without crashing the loop. |

---

## Test Strategy & Scripted Gates

Every verification gate is a runnable script with distinct exit codes (`0` = pass, `1` = defect detected, `2` = harness/tooling error):

| Gate | Command | Scope & Pass Criteria |
| --- | --- | --- |
| **Static & Lint Gate** | `pnpm lint && pnpm typecheck` | Biome zero errors/warnings (including banned `eval`/`new Function`/`dangerouslySetInnerHTML`); TypeScript zero errors. |
| **Unit & Integration Gate** | `pnpm test` | Vitest (`WxtVitest` + `fakeBrowser` + `happy-dom`) covering `INV-001` through `INV-008`: crypto vault, all 4 SSE adapters, distiller, actuator, redactor, domain policy, TOCTOU classifier, orchestrator, and `incognito` no-persistence. |
| **Cross-Browser Build & Manifest Gate** | `node scripts/verify-builds.mjs` | Builds Chrome MV3, Edge MV3, Firefox MV3 (`--mv3`); parses each `manifest.json` and asserts exact Source Table compliance (no `debugger`, no `"Chrome"` in Edge, Firefox `manifest_version === 3` + `data_collection_permissions` + `strict_min_version >= 140.0`); scans built JS for banned dynamic code primitives; runs `web-ext lint` on Firefox output with zero errors. |
| **Live Chrome E2E Smoke Gate** | `timeout 180 node scripts/e2e-chrome.mjs` | Loads `.output/chrome-mv3` into `/usr/bin/google-chrome` against local fixture pages using the Mock LLM adapter; verifies real DOM snapshot, actuation, dialog guard, and HITL gate. |

*Manual smoke verification required off-host (binaries not installed on current Linux dev machine):* load `.output/firefox-mv3` via `about:debugging` in Firefox 140+ (including empirical check of Ollama DNR `Origin` stripping and `sidebarAction` UX) and `.output/edge-mv3` in Microsoft Edge.

---

## Risks

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Sites gating critical buttons on `Event.isTrusted === true` (e.g., native pickers, strict anti-bot) | Medium | Medium | Detect `effect: 'none'` via action receipts; after 3 no-effect attempts trigger clean `ask_user` human takeover; `BrowserDriver` interface preserves clean future opt-in CDP/BiDi hook. |
| Firefox DNR does not strip `Origin` on `moz-extension://` fetch to Ollama `localhost:11434` | Medium | Low | Detect HTTP 403 explicitly in `openai-chat.ts` and render one-click copyable `OLLAMA_ORIGINS` setup instructions in the sidebar. |
| TypeScript `7.0.2` incompatibility with `wxt@0.21.5` generated declarations | Medium | Low | Check during WS-1 bootstrap; pin `typescript@^5.8.3` immediately if `wxt prepare && tsc --noEmit` fails. |
| Side-panel XSS via model-generated Markdown leaking unlocked vault keys | Low | Critical | Preact declarative rendering only, zero `innerHTML`, strict extension CSP (`script-src 'self'`), and block remote images/links from auto-loading in transcript. |
| Novel adaptive indirect prompt injection bypassing static heuristics | High | High | Defense-in-depth: physical Read/Act separation (`INV-003`), DNR network domain lock (`INV-006`), deterministic live-DOM confirmation + TOCTOU re-check (`INV-005`), and mandatory human takeover on payments/credentials. |

---

## Execution Model

- **Workstreams as Beads:** Each workstream (WS-1 through WS-7) maps to one board bead (`team beads create ... --project chrome-byok`) executed in dependency order (WS-2, WS-3, WS-4, and WS-5 can parallelize cleanly once WS-1 lands on `main`).
- **Lane Discipline:** Assign implementation beads to `implementer` (with `test-engineer` for contract/invariant tests), followed by `quality-reviewer` + `security-reviewer` (mandatory on WS-2, WS-4, WS-5, WS-6) + `ux-reviewer` (on WS-7) + `yagni-adversary` + `verifier` before closing.
- **Progress Tracking:** Track bead status on the Herdr board (`team beads list --project chrome-byok --all`) and record verification outputs on each bead via `team beads comment`.
- **Stopping & Re-Plan Rule:** If any workstream fails verification twice under correction, stop, revise this plan file, and restart the workstream from the updated plan.

---

## Exit Criteria (v0.1 Alpha Complete)

- [ ] `pnpm lint && pnpm typecheck` exits `0`.
- [ ] `pnpm test` exits `0` with passing invariant tests covering `INV-001` through `INV-008`.
- [ ] `node scripts/verify-builds.mjs` exits `0`, producing verified `.output/chrome-mv3`, `.output/edge-mv3`, and `.output/firefox-mv3` bundles with clean `web-ext lint`.
- [ ] `timeout 180 node scripts/e2e-chrome.mjs` exits `0` against `/usr/bin/google-chrome`.
- [ ] Developer sideload instructions for Chrome, Edge, and Firefox (`about:debugging`) are documented in `README.md` alongside `SOURCE_CODE_REVIEW.md`.

---

## Deferred (Post-v0.1)

| Item | Reason It Waits |
| --- | --- |
| Optional Chromium CDP (`chrome.debugger`) backend | Zero-CDP covers v0.1 cleanly across all 3 browsers without debugger infobars or store-review delays; `BrowserDriver` leaves a clean v0.2 extension point. |
| Native Messaging / WebDriver BiDi companion daemon | Requires OS-specific installers and Firefox `--remote-debugging-port` relaunch (`navigator.webdriver = true`); out of scope for pure-extension alpha. |
| OpenRouter OAuth PKCE one-click login & AWS Bedrock SigV4 | Standard API keys + OpenAI-compatible/Bedrock Mantle endpoints cover alpha BYOK cleanly; PKCE/SigV4 add auth-flow surface better suited to v0.2. |
| Remote MCP client (connecting external HTTP/local MCP tools) | Focus v0.1 on rock-solid native browser tools and safety invariants first. |
| Dedicated background "Agent Tab" (`agent.html`) & User Alignment Critic secondary model | Side-panel orchestration + deterministic classifier cover v0.1; add unattended tab mode and optional Alignment Critic in v0.2. |
| Final product naming, brand icons, hosted Privacy Policy, and CWS / Edge / AMO store submissions | Deferred until alpha dogfooding completes and the user chooses a final browser-neutral name. |
