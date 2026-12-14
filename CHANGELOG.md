# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-14

### Added

- `scripts/capture-screenshots.mjs` (`pnpm screenshots`) and 6 live-captured PagePilot screenshots in `docs/screenshots/` (light/dark Side Panel views and exact `1280x800` Chrome Web Store, Edge Add-ons, and Firefox AMO promo pack).
- `.agent/project/REF/REF-PagePilot-Extension-Gotchas.md` — Repo-specific MV3, Gecko, Preact, streaming, and security lessons learned.
- `.project/Reports/REPORT-2026-12-14-PagePilot-v0-1-0-End-to-End-Delivery.md` — End-to-end build, audit, refactoring, and release conclusion report.

### Changed

- Polished `README.md` with PagePilot branding, Hippocratic License 3.0 / MV3 / Zero-CDP badges, embedded live screenshots, 11-provider table, security invariants summary, and release doc links.

## [0.1.0] - 2026-12-11

### Added

- Cross-browser Manifest V3 WebExtension built with WXT, TypeScript, and Preact for Google Chrome, Microsoft Edge, and Mozilla Firefox (140+, `pagepilot@jstillwa.dev`).
- Zero-CDP page inspection and actuation (`INV-001`) via `entrypoints/page-engine.ts` (`distiller`, `actuator`, `dialog-guard`) across open/closed Shadow DOM, same-origin iframes, React/SPA controlled inputs, `contenteditable`, `<select>`, keyboard dispatch, scrolling, and `DataTransfer` file uploads.
- Thin custom 4-wire SSE streaming client (`eventsource-parser`) supporting `openai-responses`, `openai-chat`, `anthropic`, `gemini`, `openrouter`, `azure-foundry`, `ollama`, `lmstudio`, `llamacpp`, `custom-openai`, and offline `mock` demo mode.
- Passphrase-locked WebCrypto API key vault (`AES-256-GCM`, `PBKDF2-SHA256` with 600,000 iterations) with auto-lock alarm, session-only RAM mode, and explicit opt-in convenience mode.
- Preact Side Panel workspace with first-run Prominent Disclosure, `Read`/`Act` mode toggle, site permission controls, safe Markdown renderer (zero `innerHTML`, zero remote images), collapsible tool receipts, inline HITL confirmation/takeover cards, and local Ollama `declarativeNetRequest` `Origin`-strip helper.
- Multi-target build verification (`scripts/verify-builds.mjs` with `web-ext lint`), 208 unit/integration tests, and live headless Xvfb E2E smoke suites for Chrome, Edge, and Firefox.
- Hippocratic License 3.0 Core (`LICENSE`), privacy policy (`PRIVACY.md`), security policy (`SECURITY.md`), contributing guide (`CONTRIBUTING.md`), AMO reproducible build guide (`SOURCE_CODE_REVIEW.md`), store submission pack (`docs/STORE_LISTING.md`), and GitHub CI/Release automation.

### Security

- Enforced `INV-001` through `INV-008`: physical `Read`/`Act` tool separation (`INV-003`), deterministic action gating and live DOM TOCTOU re-verification (`INV-005`), WHATWG domain canonicalization with default banking/password-manager/IdP guardlists and session DNR blocking (`INV-006`), incognito persistence suppression, client-side PII/Luhn/`OffscreenCanvas` screenshot redaction (`INV-007`), and cryptographic session-nonce prompt framing.

[Unreleased]: https://github.com/jstillwa/pagepilot/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/jstillwa/pagepilot/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/jstillwa/pagepilot/releases/tag/v0.1.0
