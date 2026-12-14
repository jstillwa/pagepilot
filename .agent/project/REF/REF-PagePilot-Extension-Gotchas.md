# PagePilot Extension Engineering Gotchas

Repo-specific browser, MV3, Preact, and streaming invariants learned while building, auditing, and testing PagePilot across Chrome 155, Edge 159, and Firefox 162.

## Lessons Learned

### Declare a top-level `action` entry alongside `sidebar_action` and `side_panel`

Declaring only `sidebar_action` (Firefox) and `side_panel` (Chrome/Edge) without a top-level `"action"` block in `manifest.json` leaves the extension greyed out and non-clickable in Firefox's Extensions toolbar menu, forcing users into the Sidebar switcher. (Observed 2026-12-11, `herdr-rmwi`)

Rule: Keep `"action"` with explicit `16/32/48/128px` PNG icons in `wxt.config.ts`, call `browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })` on Chromium, and call `browser.sidebarAction.toggle()` inside `browser.action.onClicked` on Firefox.

### Keep WXT unlisted page-engine scripts `void`, leading-slash, and `ISOLATED`-world only

`browser.scripting.executeScript({ files: ['/page-engine.js'] })` requires a leading slash to satisfy WXT's `ScriptPublicPath[]` type, and `defineUnlistedScript(() => { ... })` must return `undefined` (block body) because Firefox MV3 throws `DataCloneError` when structured-cloning a non-cloneable completion value. Meanwhile, `src/injected/dialog-guard.ts` must stay separate in `world: 'MAIN'` (`injectImmediately: true`) to wrap `window.alert`/`confirm`/`prompt`. (Observed 2026-12-11, `herdr-6lrn.4`)

Rule: Register page inspection and actuation exclusively inside `entrypoints/page-engine.ts` (`world: 'ISOLATED'`, static `switch (op)` dispatcher) with a `void` block body, and never merge `dialog-guard.ts` into the isolated bundle.

### Guard `getScrollMetrics` against Firefox Gecko `display:inline` zero-client boxes

Firefox 162 (Gecko) reports non-zero `scrollHeight`/`scrollWidth` with `clientHeight === 0` and `clientWidth === 0` on `display:inline` elements (such as `<label>` and custom-element hosts like `<closed-widget>`), which causes false scroll-container classifications and ref collisions in `distiller`. (Observed 2026-12-11, `herdr-gt98`)

Rule: Require non-inline display and positive `clientHeight`/`clientWidth` in `src/injected/distiller/metrics.ts` before marking an element as a scroll container.

### Re-check `signal?.aborted` immediately after `await reader.read()`

Per the WHATWG Streams specification (reproduced in Node 24 against `TextDecoderStream` + `EventSourceParserStream`), calling `reader.cancel()` from an `AbortSignal` listener while `await reader.read()` is pending resolves `{ value: undefined, done: true }` instead of rejecting. Hitting `if (done) break;` silently turns a mid-stream Stop into a normal `done` event with truncated text or partial tool calls. (Observed 2026-12-11, `herdr-cj8o.3`)

Rule: Check `if (signal?.aborted) throw createAbortedError(...)` immediately after `await reader.read()` and before `if (done) break;` in `src/llm/sse-transport.ts`.

### Restore dialog focus inside `useEffect` strictly after clearing `inert`

In Preact 11, `useEffect` flushes post-paint (`requestAnimationFrame` → `setTimeout`), strictly after microtasks. Calling `settingsTriggerRef.current.focus()` inside `queueMicrotask` or a drawer unmount cleanup runs while `#panel-shell` still carries `inert`, causing Chrome, Edge, and Firefox to ignore `.focus()` and drop focus to `document.body`. (Observed 2026-12-11, `herdr-cj8o.7` / `33114cb`)

Rule: Restore `settingsTriggerRef.current?.focus()` inside the `settingsOpen` `useEffect` `else` branch in `entrypoints/sidepanel/App.tsx` strictly after `shell.inert = false; shell.removeAttribute('inert')`, and clear the ref afterward.

### Scope Ollama `Origin`-strip DNR rules to `condition.initiatorDomains`

Omitting `condition.initiatorDomains` on a `declarativeNetRequest` `modifyHeaders` rule that strips `Origin` for `http://localhost:11434/*` strips `Origin` for arbitrary web pages too, weakening Ollama's `OLLAMA_ORIGINS` CSRF boundary. Live testing on Firefox 162 (`pnpm e2e:firefox` Test 5) confirmed that scoping `initiatorDomains` to `[extensionHost]` strips `Origin` on extension-initiated `moz-extension://` `fetch()` calls (`Origin=null`, HTTP `200`). (Observed 2026-12-11, `herdr-cj8o.2`, `herdr-gt98`)

Rule: Always set `condition.initiatorDomains` to the extension's own host in `src/permissions/ollama-dnr.ts` and keep `OLLAMA_ORIGINS` fallback guidance available on HTTP `403`.

### Defang prompt-framing delimiters and nonces before redaction and avoid overlapping quantifiers

`DELIMITER_LOOKALIKE_RE` with overlapping whitespace quantifiers (`(?:\s+[^>]*)?\s*>>>`) exhibits cubic $O(n^3)$ ReDoS on long whitespace runs, and running `redactText()` before literal nonce stripping corrupts random hex nonces that happen to start with a 16-digit Luhn-valid decimal prefix (e.g., `1965477939049038ba6ea414eda2af01`). (Observed 2026-12-11, `herdr-bjf2`, `herdr-6lrn.1`)

Rule: Keep `DELIMITER_LOOKALIKE_RE` linear (`(?:\s[^>]*)?>>>`) and strip delimiter lookalikes and literal session nonces before calling `redactText()` or `redactUrl()` in `src/safety/prompt-framing.ts`.
