# Source Code Review & Reproducible Build Guide (AMO)

This document provides exact instructions for reproducing the **PagePilot** (`pagepilot@jstillwa.dev`, [jstillwa/pagepilot](https://github.com/jstillwa/pagepilot)) Firefox Manifest V3 extension build (`.output/firefox-mv3` and `.output/pagepilot-[version]-sources.zip`) from clean source archives for Mozilla Add-ons (AMO) review.

## Build Environment

| Component | Version / Requirement |
| --- | --- |
| Node.js | `24.x` (verified with `v24.23.0`) |
| Package manager | `pnpm@12.6.0` (Corepack or standalone `pnpm`) |
| Build framework | `wxt` (`0.21.5`) + `vite` (`8.4.0`) |
| Linter / static gate | `@biomejs/biome` (`2.6.9`) |

## Built Bundle Architecture

The compiled `.output/firefox-mv3/` package contains three JavaScript entrypoints built directly from TypeScript sources with `build.minify: false`:

| Output Artifact | Source Entrypoint | Role |
| --- | --- | --- |
| `background.js` | `entrypoints/background.ts` | Authoritative RPC router (`src/background/rpc.ts`), session `Read`/`Act` mode enforcement (`INV-003`), `ZeroCdpDriver` orchestration, vault auto-lock alarm cleanup, stale DNR session-rule cleanup, and `sidebarAction.toggle()` click handling |
| `page-engine.js` | `entrypoints/page-engine.ts` | Unlisted script injected on demand via `browser.scripting.executeScript` (`allFrames`) exposing `window.__byokPageEngine` (`distill`, `collectSensitiveLayout`, `actuate`) across open/closed Shadow DOM and frames |
| `chunks/sidepanel-[hash].js` (loaded by `sidepanel.html`) | `entrypoints/sidepanel/main.tsx` | Preact Side Panel UI, WebCrypto key vault (`src/vault/`), 4-wire SSE LLM client (`src/llm/`), orchestrator loop (`src/agent/`), deterministic HITL classifier (`src/safety/`), and `OffscreenCanvas` screenshot masker |

## Reproducible Build Steps

1. Install dependencies using the committed lockfile:

```bash
pnpm install --frozen-lockfile
```

2. Build the Firefox MV3 target (unminified output is enforced via `build.minify: false` in `wxt.config.ts`):

```bash
pnpm build:firefox
```

3. Package both the Firefox `.zip` artifact and the AMO `-sources.zip` archive:

```bash
pnpm zip:firefox
```

The built Firefox MV3 extension resides in `.output/firefox-mv3/`, and the packaged archives are emitted as `.output/pagepilot-[version]-firefox.zip` and `.output/pagepilot-[version]-sources.zip`.

## Verification & Quality Gates

Run the full verification suite from the project root:

```bash
pnpm lint
pnpm typecheck
pnpm test
node scripts/verify-builds.mjs
```

`node scripts/verify-builds.mjs` builds `chrome-mv3`, `edge-mv3`, and `firefox-mv3`, validates manifest invariants (`INV-001` zero `debugger` permission, `INV-002` zero `eval`/`new Function`/`Function()` in built bundles, Edge Policy 1.1.2 zero `"Chrome"` strings, Firefox `id: "pagepilot@jstillwa.dev"`, `strict_min_version: "140.0"`, and `data_collection_permissions`), and runs `web-ext lint` against `.output/firefox-mv3`.

## Reviewer Notes

- **Unminified bundles:** `wxt.config.ts` sets `vite: () => ({ build: { minify: false } })` so `background.js`, `page-engine.js`, and the `sidepanel` chunk remain human-readable without source-map reconstruction.
- **Strict CSP:** `content_security_policy.extension_pages` is locked to `"script-src 'self'; object-src 'self'"`.
- **No dynamic code evaluation:** Biome (`biome.json` + `plugins/no-dynamic-code.grit`) and `scripts/verify-builds.mjs` ban `eval()`, `Function()`, `new Function()`, and `dangerouslySetInnerHTML`.
- **Firefox data consent:** `browser_specific_settings.gecko.data_collection_permissions` declares `required: ["websiteContent", "browsingActivity"]` and `optional: []` with `strict_min_version: "140.0"`.
