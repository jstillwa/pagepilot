# PagePilot Store Submission Pack

Copy-paste metadata, permission justifications, privacy declarations, and zero-key reviewer test steps for **Chrome Web Store**, **Microsoft Edge Add-ons**, and **Mozilla Add-ons (AMO)**.

## Store Packaging Overview

| Store | Manifest Target | Build & Zip Command | Output Archive |
| --- | --- | --- | --- |
| Chrome Web Store | `chrome-mv3` | `pnpm zip:chrome` | `.output/pagepilot-[version]-chrome.zip` |
| Microsoft Edge Add-ons | `edge-mv3` | `pnpm zip:edge` | `.output/pagepilot-[version]-edge.zip` |
| Mozilla Add-ons (AMO) | `firefox-mv3` | `pnpm zip:firefox` | `.output/pagepilot-[version]-firefox.zip` + `.output/pagepilot-[version]-sources.zip` |

---

## 1. Chrome Web Store

### Listing Copy

- **Extension Name:** `PagePilot`
- **Short Description (65 / 132 chars):**
  `Cross-browser bring-your-own-key agentic browser assistant.`
- **Category:** `Productivity`
- **Language:** `English`
- **Official URL / Homepage:** `https://github.com/jstillwa/pagepilot`
- **Privacy Policy URL:** `https://github.com/jstillwa/pagepilot/blob/main/PRIVACY.md`
- **Support URL:** `https://github.com/jstillwa/pagepilot/issues`

#### Detailed Description (Chrome Web Store)

```text
PagePilot is a privacy-first, Bring-Your-Own-Key (BYOK) agentic browser assistant that lives in your Chrome Side Panel. Connect directly to your own API key or local model server—no developer proxy, no subscription, and no telemetry.

KEY CAPABILITIES
• Multi-Provider BYOK Streaming: Connect directly from the Side Panel to OpenAI (Responses & Chat Completions), Anthropic Claude, Google Gemini, OpenRouter, Azure AI Foundry, or local servers (Ollama, LM Studio, llama.cpp), plus an offline Mock (Demo / Test) mode.
• Physical Read vs. Act Mode Separation: Sessions start in Read mode by default, physically excluding all clicking, typing, navigation, and tab-opening tools from the model and background router until you explicitly toggle Act mode.
• Resilient DOM & Shadow DOM Inspection: Understands standard ARIA semantics, open and closed Shadow DOM, same-origin iframes, React/SPA controlled inputs, and rich-text editors without using chrome.debugger.
• Deterministic Action Safety & Human Takeover: Payment/checkout flows, login/MFA prompts, CAPTCHAs, and file-system pickers always pause for manual human takeover. Destructive actions, form submissions, OAuth consents, file uploads, and cross-origin navigations require explicit inline confirmation and live DOM re-verification immediately before execution.
• Encrypted Local Key Vault: API keys are encrypted at rest in local extension storage with WebCrypto AES-256-GCM (PBKDF2-SHA256, 600,000 iterations) and held only in RAM-backed session storage while unlocked, with configurable auto-lock.
• Client-Side PII & Screenshot Redaction: Password, hidden, OTP, credit-card, and secret fields, Luhn-valid card numbers, and sensitive query parameters are scrubbed from snapshots and painted over with opaque masks before screenshots leave the browser.
• Private Browsing & Domain Guardlists: Banking, password-manager, and identity-provider sites are blocked by default, and Incognito tabs suppress all persistent history and checkpoints.
```

### Single Purpose & Data Usage Declarations (Chrome Web Store)

- **Single Purpose Description:**
  `Provide a user-controlled, Bring-Your-Own-Key (BYOK) AI browser assistant in the Side Panel that inspects and, when explicitly permitted in Act mode, interacts with the active web page using the user's own configured model provider.`

| CWS Privacy Tab Field | Selection / Value | Justification |
| --- | --- | --- |
| Website content | **Checked** | When the user starts an agent run, PagePilot reads structured DOM/ARIA elements and optional masked viewport screenshots of the active tab and sends them directly to the user's configured LLM provider. |
| Web history | **Checked** | PagePilot reads the active tab's URL and title to display in the Side Panel, enforce domain policy/guardlists, and include page context in user-initiated LLM runs. |
| Authentication information | **Checked (local only)** | User-entered LLM API keys are encrypted locally in the Key Vault (`storage.local` / `storage.session`) and sent strictly as authentication headers to the user's chosen LLM endpoint. |
| Personally identifiable information / Health / Financial / Location / User activity / Personal communications | **Unchecked** | PagePilot collects no telemetry, does not track ambient browsing across unattached tabs, and scrubs sensitive fields/Luhn card numbers client-side before egress. |
| Limited Use Certification 1 (not sold to third parties) | **Checked** | Zero developer backend; data is transmitted only to the user's chosen LLM provider. |
| Limited Use Certification 2 (not used for unrelated purposes) | **Checked** | Used strictly to execute the user-initiated prompt in the Side Panel. |
| Limited Use Certification 3 (not used for creditworthiness/lending) | **Checked** | No financial profiling or lending integration exists. |

---

## 2. Microsoft Edge Add-ons

> **Edge Policy 1.1.2 Compliance:** Zero third-party browser branding strings appear in the Edge manifest, `_locales/en/messages.json`, `sidepanel.html`, or the Edge Add-ons store copy below.

### Listing Copy (Microsoft Edge Add-ons)

- **Extension Name:** `PagePilot`
- **Short Description (65 chars):**
  `Cross-browser bring-your-own-key agentic browser assistant.`
- **Category:** `Productivity`
- **Support / Website URL:** `https://github.com/jstillwa/pagepilot`
- **Privacy Policy URL:** `https://github.com/jstillwa/pagepilot/blob/main/PRIVACY.md`

#### Long Description (Microsoft Edge Add-ons)

```text
PagePilot is a privacy-first, Bring-Your-Own-Key (BYOK) agentic browser assistant built for the Microsoft Edge Side Panel. Connect directly to your own API key or local model server with zero developer proxy servers, zero subscriptions, and zero telemetry.

KEY CAPABILITIES
• Multi-Provider BYOK Streaming: Connect directly from the Microsoft Edge Side Panel to OpenAI (Responses & Chat Completions), Anthropic Claude, Google Gemini, OpenRouter, Azure AI Foundry, or local model servers (Ollama, LM Studio, llama.cpp), plus an offline Mock (Demo / Test) mode for evaluation without credentials.
• Physical Read vs. Act Mode Separation: Sessions default to Read mode, physically omitting all clicking, typing, navigation, and tab-opening tools from both the model schema and the background router until you explicitly enable Act mode.
• Modern Web Engine Inspection: Understands standard ARIA semantics, open and closed Shadow DOM, same-origin iframes, React/SPA controlled inputs, and rich-text editors using standard Manifest V3 extension APIs without attaching a debugger.
• Deterministic Action Gates & Human Takeover: Payment and checkout flows, login/MFA prompts, CAPTCHAs, and file pickers automatically require human takeover. Destructive actions, form submissions, OAuth approvals, file uploads, and cross-origin navigations require explicit confirmation in the Side Panel and live DOM re-verification immediately prior to dispatch.
• Encrypted Local Key Vault: Provider API keys are encrypted at rest in local extension storage using WebCrypto AES-256-GCM (PBKDF2-SHA256, 600,000 iterations) and held only in RAM-backed session storage while unlocked, with configurable auto-lock timers.
• Client-Side PII & Screenshot Redaction: Password, hidden, OTP, payment-card, and secret-named fields, Luhn-valid card numbers, and sensitive URL query parameters are scrubbed from snapshots and masked with opaque rectangles before viewport screenshots leave the browser.
• InPrivate Browsing & Domain Guardlists: Banking, password-manager, and identity-provider domains are blocked by default, and InPrivate tabs suppress all persistent history and checkpoints.
```

---

## 3. Mozilla Add-ons (AMO)

### Listing Copy & Technical Metadata (Mozilla AMO)

- **Add-on Name:** `PagePilot`
- **Gecko Add-on ID:** `pagepilot@jstillwa.dev`
- **Minimum Firefox Version:** `140.0`
- **Categories:** `Productivity`, `Other`
- **Summary (65 / 250 chars):**
  `Cross-browser bring-your-own-key agentic browser assistant.`
- **Homepage:** `https://github.com/jstillwa/pagepilot`
- **Support Email / URL:** `https://github.com/jstillwa/pagepilot/issues`
- **Privacy Policy:** `https://github.com/jstillwa/pagepilot/blob/main/PRIVACY.md`
- **License:** Hippocratic License 3.0 Core (`LICENSE`)
- **Reproducible Source Archive:** Upload `.output/pagepilot-[version]-sources.zip` generated by `pnpm zip:firefox` and reference `SOURCE_CODE_REVIEW.md` in Reviewer Notes.

#### Description (Mozilla AMO)

```text
PagePilot is a privacy-first, Bring-Your-Own-Key (BYOK) agentic browser assistant integrated into the Firefox Sidebar. Connect directly to your own LLM API key or local model server (Ollama, LM Studio, llama.cpp)—with zero developer proxy servers, zero analytics, and zero telemetry.

Features:
- Multi-Provider BYOK Streaming: OpenAI (Responses & Chat), Anthropic, Google Gemini, OpenRouter, Azure AI Foundry, Ollama, LM Studio, llama.cpp, Custom OpenAI-Compatible, and offline Mock (Demo / Test) mode.
- Read-Only Default: Sessions start in Read mode, physically removing mutating/navigation tools until you switch to Act mode.
- Deterministic Safety & Human Takeover: Payments, logins/MFA, CAPTCHAs, and file pickers force manual takeover; destructive, submit, OAuth, upload, and cross-origin actions require inline confirmation and live DOM TOCTOU re-verification.
- WebCrypto Key Vault: AES-256-GCM encrypted local credential storage (PBKDF2-SHA256, 600,000 iterations) with RAM-only unlocked session state and auto-lock.
- PII Redaction & Private Window Protection: Scrubs secrets, passwords, OTPs, Luhn-valid card numbers, and sensitive query parameters, masks sensitive regions in screenshots via OffscreenCanvas, and suppresses all persistent history/checkpoints in Private Browsing windows.
```

### AMO `data_collection_permissions` Answers

In `wxt.config.ts`, Firefox MV3 declares:

```json
"data_collection_permissions": {
  "required": ["websiteContent", "browsingActivity"],
  "optional": []
}
```

| AMO Consent Field | Value | Reviewer Explanation |
| --- | --- | --- |
| `required` -> `websiteContent` | Declared | When a user initiates an agent run on a granted site, PagePilot reads structured ARIA/DOM elements and optional masked viewport screenshots (`capture_view`) and sends them directly to the user's configured LLM API endpoint. |
| `required` -> `browsingActivity` | Declared | PagePilot reads the active attached tab's URL and title to display in the Sidebar, enforce domain policy guardlists, and include page context during user-initiated runs. |
| `optional` | `[]` (Empty) | PagePilot collects no optional telemetry, usage analytics, or crash diagnostics. |
| Does the add-on transmit data to developer servers? | **No** | Zero developer-operated servers exist. Egress goes strictly to the user-configured LLM provider (or nowhere in Mock mode). |

---

## 4. Permission Justifications (All Stores)

| Manifest Permission | Target Stores | Justification |
| --- | --- | --- |
| `activeTab` | CWS, Edge, AMO | Grants temporary user-invoked access to the currently active tab when the user clicks the PagePilot toolbar icon or initiates inspection without requiring broad upfront host permissions. |
| `scripting` | CWS, Edge, AMO | Injects `page-engine.js` (`entrypoints/page-engine.ts`) on demand into granted active tabs (`allFrames`) to extract structured ARIA/DOM snapshots and perform user-authorized SPA input/click/scroll actuation, plus `world: "MAIN"` dialog protection on attached tabs so `alert`/`confirm`/`prompt` cannot freeze execution. |
| `tabs` | CWS, Edge, AMO | Reads active tab URL/title/incognito status for the Side Panel/Sidebar header, enforces Private/Incognito checkpoint suppression (`INV-006`), creates/switches/closes tabs explicitly attached to an agent session in `Act` mode, and captures visible viewport screenshots (`captureVisibleTab`) for `capture_view`. |
| `webNavigation` | CWS, Edge, AMO | Enumerates child frames (`getAllFrames`) so `page-engine.js` only injects into granted frame origins, detects frame navigation completions, and provides backup URL-policy checks on `onCommitted` during active runs. |
| `declarativeNetRequest` | CWS, Edge, AMO | Enforces session-scoped block/allow domain rules during active agent runs (`INV-006`) and provides an opt-in rule that strips the extension `Origin` header on user-configured local Ollama requests (`http://localhost:11434/*`) so local model servers do not reject extension requests with `HTTP 403`. |
| `storage` | CWS, Edge, AMO | Persists user settings, Prominent Disclosure acceptance, encrypted WebCrypto Key Vault ciphertexts (`storage.local`), and ephemeral unlocked credentials / turn checkpoints (`storage.session`). Never uses `storage.sync`. |
| `alarms` | CWS, Edge, AMO | Drives the configurable Key Vault auto-lock timer (`VAULT_AUTOLOCK_ALARM`) so unlocked API keys in `storage.session` expire automatically even when the Side Panel/Sidebar is closed. |
| `sidePanel` | CWS, Edge only | Hosts the persistent assistant UI in the browser Side Panel (`sidepanel.html`), ensuring long-running LLM SSE streams do not get terminated by MV3 Service Worker idle timeouts (`INV-008`). Omitted on Firefox, which uses `sidebar_action` without a separate permission. |
| `optional_host_permissions`: `<all_urls>`, `http://localhost/*`, `http://127.0.0.1/*` | CWS, Edge, AMO | Requested strictly at runtime on user gesture when the user grants site access for a page, enables autonomous multi-site browsing, connects to a remote LLM API origin, or enables local model access (Ollama, LM Studio, `llama.cpp`). |

---

## 5. Reviewer Test Guide (Mock Mode — Zero API Key Required)

Store reviewers can test the complete PagePilot UI, permissions flow, DOM inspection, and safety gates without creating an external LLM account or providing an API key:

1. **Open PagePilot:**
   - Navigate to any standard webpage (for example, `https://example.com`).
   - Click the **PagePilot** toolbar icon to open the Side Panel (or Firefox Sidebar).
2. **Accept First-Run Prominent Disclosure:**
   - Review the **How Your Data & API Keys Are Handled** notice and click **I Understand & Continue**.
3. **Verify Read-Only Default & Grant Site Access:**
   - Confirm the top bar shows the **Read** mode toggle active (`Read` selected) and displays `example.com`.
   - Click **Grant site access** in the top bar and approve the browser's host-permission prompt for `https://example.com/*`. The badge changes to **Site OK**.
4. **Select Mock (Demo / Test) Provider:**
   - Click **Settings** in the top bar.
   - Under **Provider & Model**, set **Provider** to **Mock (Demo / Test)** (default model `mock-agent-v1`).
   - Click **Save Provider**, then click **Done**.
5. **Run a Read-Mode Page Inspection (Zero Network Egress):**
   - Enter a goal such as `Inspect this page` in the composer textarea.
   - Click **Ask (Read)**.
   - Observe:
     - A collapsible `read_page` action receipt appears in the transcript stream; click it to expand the structured element count and page metadata.
     - The assistant streams a deterministic summary response: `Mock demo completed after running "read_page".`
6. **Optional — Test Custom Mock Script, Act Mode, HITL Confirmation & Stop:**
   - Re-open **Settings** -> **Mock Script JSON (Session-Only Test/Demo)** and paste:

   ```json
   {
     "turns": [
       {
         "toolCalls": [{ "id": "t1", "name": "read_page", "arguments": {} }],
         "finishReason": "tool_calls"
       },
       {
         "toolCalls": [{ "id": "t2", "name": "navigate", "arguments": { "url": "https://example.org" } }],
         "finishReason": "tool_calls"
       },
       {
         "text": "Navigation gated as expected.",
         "finishReason": "stop"
       }
     ]
   }
   ```

   - Click **Apply Mock Script**, click **Done**, switch the mode toggle to **Act**, enter `Navigate cross-origin`, and click **Run (Act)**.
   - Observe the inline **Confirmation Required** HITL card (`CROSS_ORIGIN_NAVIGATION` to `https://example.org`) with **Reject** before **Approve**. Click **Reject** (or **Stop** during any slow run) to verify deterministic gating and instant abort.
