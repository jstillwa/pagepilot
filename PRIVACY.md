# Privacy Policy — PagePilot

- **Effective Date:** 2026-12-11
- **Extension:** PagePilot (`pagepilot@jstillwa.dev`)
- **Author:** John Stillwagen
- **Repository:** <https://github.com/jstillwa/pagepilot>

## Summary

PagePilot is a Bring-Your-Own-Key (BYOK) cross-browser Manifest V3 assistant for Google Chrome, Microsoft Edge, and Mozilla Firefox (140+). PagePilot operates **zero developer-owned backend servers**, collects **zero telemetry, analytics, or crash reports**, and never sells, rents, or monetizes user data.

All page data and screenshots are processed locally in your browser and transmitted **only** to the LLM API endpoint you explicitly configure (cloud provider or local model server) when you initiate a task.

## What Data PagePilot Accesses and Why

| Data Category | When Accessed | Purpose | Where Sent |
| --- | --- | --- | --- |
| Active tab DOM & ARIA structure (`websiteContent`) | Only when you start a run or resume a session on an attached tab | Builds a structured element map so the assistant can inspect or interact with the active page | Directly from the Side Panel to your configured LLM provider |
| Active tab URL & title (`browsingActivity`) | Displayed in the Side Panel top bar and included in run context | Identifies the active page, enforces domain allow/block/guardlist rules, and frames context for the assistant | Locally in the Side Panel; included in LLM prompts only during active runs |
| Masked viewport screenshots (`websiteContent`) | Only when `capture_view` is invoked during a run | Provides visual context for layout inspection after opaque sensitive-region masking | Directly to your configured LLM provider (older screenshots are elided from history) |
| Provider API keys & settings | When saved in Settings & Key Vault | Authenticates requests to your chosen LLM provider | Stored locally; sent only as auth headers to your configured provider URL |

## Direct BYOK Egress & Mock Mode

- **Direct browser-to-provider requests:** LLM requests (`openai-responses`, `openai-chat`, `anthropic`, `gemini`, `openrouter`, `azure-foundry`, `ollama`, `lmstudio`, `llamacpp`, and `custom-openai`) are issued directly from the PagePilot Side Panel to the provider base URL you configure.
- **No developer proxy:** No intermediate PagePilot server, relay, or logging endpoint sits between your browser and your chosen model provider.
- **Offline Mock mode:** Selecting **Mock (Demo / Test)** runs deterministic local scripts inside the extension with zero external network requests.

## Client-Side PII, Secret & Screenshot Redaction

Before page snapshots, tool receipts, logs, or screenshots leave the browser (`INV-007`):

- Password fields, hidden inputs, file inputs, OTP (`one-time-code`) fields, credit-card (`cc-*`) fields, and secret-named fields have their values replaced with `[REDACTED]`.
- 13–19 digit Luhn-valid payment card numbers, private key PEM blocks, bearer/API tokens, and sensitive URL query parameters (`token`, `key`, `secret`, `auth`, `code`, `password`, `session`, `sig`, and related parameters) are scrubbed from text, URLs, and receipts.
- Viewport screenshots captured via `capture_view` are downscaled with `OffscreenCanvas` and masked with opaque `#111827` rectangles over detected sensitive element bounds before encoding.

## Encrypted Local Key Vault & Storage Hygiene

API keys are never written to `browser.storage.sync`, content scripts, page worlds, DOM snapshots, tool receipts, or logs (`INV-004`):

- **Encrypted Vault mode (default):** Credentials are encrypted at rest in `browser.storage.local` using WebCrypto `AES-256-GCM` with keys derived via `PBKDF2-SHA256` (600,000 iterations, random 16-byte salt, fresh 96-bit IV per write). Decrypted keys exist only in RAM-backed `browser.storage.session` (`TRUSTED_CONTEXTS`) while unlocked and are cleared automatically on lock or auto-lock alarm expiration.
- **Session-only mode:** Credentials exist exclusively in `browser.storage.session` and are cleared when the browser session closes.
- **Convenience mode (explicit opt-in):** Stores credentials unencrypted in `browser.storage.local` only after explicit user opt-in and warnings.

## Private / Incognito Browsing Protection

When any tab attached to a PagePilot session is in Private / Incognito mode (`incognito: true`), PagePilot suppresses all persistent checkpoint and transcript history writes to `browser.storage.session` and IndexedDB and purges any prior persisted checkpoint for that session (`INV-006`).

## Default Domain Guardlists & Restricted Surfaces

By default, PagePilot blocks privileged browser schemes (`chrome://`, `edge://`, `about:`, `*-extension://`, `file://`, `javascript:`, `data:`), browser extension stores, cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`), and a built-in guardlist of banking, payment, password-manager, and identity-provider domains. During active runs, disallowed navigation and subresource requests are enforced via session-scoped `declarativeNetRequest` rules.

## Store Policy Disclosures

### Chrome Web Store Limited Use Compliance

PagePilot's use of information received from browser APIs adheres to the Chrome Web Store User Data Policy, including the Limited Use requirements:

1. Data accessed from web pages and tabs is used solely to provide and execute user-initiated browser-assistant actions in the Side Panel.
2. PagePilot never sells user data, never transfers data to third parties other than the LLM endpoint explicitly configured by the user, and never uses data for advertising, profiling, creditworthiness, or unrelated purposes.
3. No human reads user page content or API keys; there is no developer telemetry or remote logging infrastructure.

### Microsoft Edge Add-ons Privacy Compliance

PagePilot collects no personal data, browsing telemetry, or usage analytics on developer servers. All page inspection, vault encryption, and redaction occur locally in Microsoft Edge, and model requests go strictly to the provider endpoint configured by the user.

### Mozilla Add-ons (AMO) `data_collection_permissions`

In the Firefox Manifest V3 manifest (`browser_specific_settings.gecko.data_collection_permissions`), PagePilot declares:

- `required: ["websiteContent", "browsingActivity"]` — reflects that during user-initiated runs, PagePilot reads active-tab DOM snapshots / masked viewport screenshots (`websiteContent`) and active-tab URLs / titles (`browsingActivity`) locally and transmits run context to the user-configured LLM provider.
- `optional: []` — no optional telemetry or secondary data collection exists.

## User Control & Deletion

You control all locally stored data at any time:

- **Lock or remove API keys:** Open **Settings & Key Vault** in the Side Panel to lock the vault, clear stored credentials (`Clear Key`), or switch to **Session RAM** mode.
- **Revoke host access:** Revoke site permissions via the browser's extension permissions UI (`granted` site origins or optional `<all_urls>`).
- **Delete all local data:** Removing or uninstalling PagePilot deletes all `browser.storage.local`, `browser.storage.session`, and IndexedDB checkpoints (`byok-agent-sessions`).

## Contact

For privacy questions or security reports:

- Security advisories: <https://github.com/jstillwa/pagepilot/security/advisories/new>
- Public issue tracker: <https://github.com/jstillwa/pagepilot/issues>
