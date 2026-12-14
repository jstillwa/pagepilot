# Security Policy — PagePilot

## Supported Versions

| Version | Supported | Notes |
| --- | --- | --- |
| `0.1.x` | Yes | Current release series |
| `< 0.1.0` | No | Pre-release / unbranded alpha builds |

## Threat Model

PagePilot executes LLM-driven browser inspection and actuation inside a user's authenticated browser session. Its design specifically addresses the following threat classes:

1. **Indirect Prompt Injection & the "Lethal Trifecta":** Untrusted web pages (hidden DOM text, ARIA labels, URLs, titles, and `alert`/`confirm`/`prompt` dialogs) can attempt to hijack an agent that has access to authenticated tabs and external network egress. PagePilot enforces physical `Read` vs. `Act` tool separation, per-session cryptographic nonce framing (`PromptFramer`), default domain guardlists, and deterministic action classification.
2. **DOM TOCTOU (Time-of-Check to Time-of-Use) Mutation:** A malicious page could swap a benign button label (`"Preview"`) for a dangerous action (`"Pay now"`) between confirmation and execution. PagePilot snapshots target metadata (`accessibleName`, `recordFingerprint`, `formAction`, `formMethod`, `role`, `tagName`, `inputType`, `targetUrl`) and re-verifies it against the live DOM immediately prior to dispatch, aborting with `TARGET_CHANGED` on drift or risk escalation.
3. **Credential & PII Leakage:** API keys, passwords, OTPs, payment card numbers, private keys, and sensitive query parameters must never leak into DOM snapshots, LLM prompts, viewport screenshots, tool receipts, logs, or `storage.sync`.
4. **Side Panel XSS & Markdown Exfiltration:** Model output rendered in the Side Panel could contain malicious HTML, `javascript:` links, or tracking image URLs (`![](https://attacker.example/...)`). `SafeMarkdown` renders pure Preact elements with zero `innerHTML`, blocks remote images, and blocks non-`http(s)` links, backed by strict extension CSP (`script-src 'self'; object-src 'self'`).
5. **Untrusted Sender & Extension Surface Abuse:** Background tool/control RPCs validate sender identity (`sender.id === browser.runtime.id`, matching extension origin URL, no `sender.tab` context) and enforce authoritative session mode in background state rather than trusting caller parameters.

## Platform-Enforceable Invariants (`INV-001`..`INV-008`)

| ID | Invariant Summary | Primary Enforcement |
| --- | --- | --- |
| `INV-001` | Zero-CDP parity: No `debugger` permission in any target; all control uses standard MV3 APIs (`activeTab`, `scripting`, `tabs`, `webNavigation`, `declarativeNetRequest`, `storage`, `alarms`, `sidePanel`/`sidebarAction`) | `wxt.config.ts`, `scripts/verify-builds.mjs`, `src/driver/zero-cdp-driver.ts` |
| `INV-002` | Bounded local tools: Fixed compiled tool allowlist only; zero `eval()`, `Function()`, `new Function()`, or `dangerouslySetInnerHTML` | `src/agent/tools.ts`, `src/background/rpc.ts`, `biome.json`, `plugins/no-dynamic-code.grit` |
| `INV-003` | Physical `Read` vs. `Act` separation: Mutating, navigating, and tab-opening tools are omitted in `Read` mode and rejected by background RPC | `src/agent/orchestrator.ts`, `src/background/rpc.ts` |
| `INV-004` | Secret and vault isolation: AES-256-GCM encrypted vault (`PBKDF2-SHA256`, 600,000 iterations) in `storage.local`; unlocked keys in RAM-only `storage.session`; zero `storage.sync` usage | `src/vault/crypto.ts`, `src/vault/vault-store.ts` |
| `INV-005` | Deterministic action gating & TOCTOU: Payments, auth/MFA, CAPTCHAs, and file pickers force human takeover; destructive, submit, OAuth, upload, and cross-origin actions require confirmation and live re-verification | `src/safety/action-classifier.ts`, `src/agent/hitl-gate.ts`, `src/injected/actuator/` |
| `INV-006` | Domain policy & private browsing hygiene: Privileged schemes, metadata hosts, and banking/IdP/password-manager guardlists blocked; DNR session rules active during runs; zero persistent storage for `incognito` tabs | `src/safety/domain-policy.ts`, `src/safety/dnr-policy.ts`, `src/agent/session-store.ts` |
| `INV-007` | Client-side PII & secret redaction: Sensitive fields, Luhn-valid card numbers, private keys, and sensitive query parameters redacted; `OffscreenCanvas` opaque masking on screenshots | `src/safety/redactor.ts`, `src/driver/screenshot.ts` |
| `INV-008` | SW-resilient streaming & checkpointing: LLM SSE streams execute in the Side Panel document with turn checkpointing to `storage.session` and IndexedDB | `entrypoints/sidepanel/`, `src/agent/orchestrator.ts`, `src/agent/session-store.ts` |

## Reporting a Vulnerability

Do **not** report security vulnerabilities through public GitHub issues. Submit private vulnerability reports via GitHub Security Advisories:

- <https://github.com/jstillwa/pagepilot/security/advisories/new>

Please include:

1. Affected PagePilot version and target browser (Chrome, Edge, or Firefox version).
2. Minimal reproduction steps, proof-of-concept page or mock script, and expected vs. observed behavior.
3. Assessment of which invariant (`INV-001`..`INV-008`) or security boundary is bypassed.

We will acknowledge reports and coordinate remediation and disclosure before publishing details.
