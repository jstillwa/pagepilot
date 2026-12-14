# Contributing to PagePilot

Thank you for contributing to PagePilot (`jstillwa/pagepilot`). Every contribution is licensed under the Hippocratic License 3.0 Core in [LICENSE](LICENSE).

## Development Prerequisites

| Tool | Requirement | Notes |
| --- | --- | --- |
| Node.js | `24.x` (verified `v24.23.0`) | Required for build scripts and WebCrypto test parity |
| pnpm | `12.6.0` | Enforced via `packageManager` in `package.json` |
| Linux E2E tools | `Xvfb`, `xdotool`, Chrome, Edge, Firefox `140+` | Needed only for live `pnpm e2e:*` browser suites |

Install dependencies strictly from the lockfile:

```bash
pnpm install --frozen-lockfile
```

## Architecture & Security Invariants

All changes MUST preserve the eight platform-enforceable invariants (`INV-001`..`INV-008`) documented in [SECURITY.md](SECURITY.md):

1. **Zero-CDP (`INV-001`):** Never add `debugger` to `permissions` or `optional_permissions`.
2. **No dynamic code (`INV-002`):** Never introduce `eval()`, `Function()`, `new Function()`, or `dangerouslySetInnerHTML` / `innerHTML` (enforced by `biome.json` and `plugins/no-dynamic-code.grit`).
3. **Physical `Read`/`Act` separation (`INV-003`):** Mutating tools remain excluded in `Read` mode and rejected by `src/background/rpc.ts`.
4. **Vault isolation (`INV-004`):** Never write credentials to `storage.sync`, logs, snapshots, or URL query parameters.
5. **Deterministic HITL & TOCTOU (`INV-005`):** Payment, login/MFA, CAPTCHA, and file picker flows force human takeover; destructive, submit, OAuth, upload, and cross-origin actions require confirmation and live DOM re-verification.
6. **Domain policy & Incognito hygiene (`INV-006`):** Enforce canonical domain/DNR rules and suppress all persistent writes when `incognito === true`.
7. **Client-side redaction (`INV-007`):** Scrub secrets/PII/Luhn numbers and mask screenshot rects via `OffscreenCanvas`.
8. **Side-Panel streaming (`INV-008`):** Keep LLM streams and agent loops in the Side Panel document, never in the background Service Worker.

## Code & File Discipline

- **File size limit:** Keep all source and script files at `<= 400` lines of code. Split cohesive modules early rather than growing monoliths.
- **Formatting & lint:** Run `pnpm lint` (`biome check .`) and fix all warnings/errors before committing.
- **Zero Chrome branding in Edge:** Edge builds must contain zero `"Chrome"` strings in `manifest.json`, `_locales/`, or `sidepanel.html` (Edge Policy 1.1.2).
- **Markdown compliance:** Follow compact table pipes (`| col | col |`), blank lines around blocks, fenced code language tags, and explicit link syntax.

## Verification Gates

Run the full verification suite before opening a pull request:

```bash
pnpm lint
pnpm typecheck
pnpm test
node scripts/verify-builds.mjs
```

When modifying browser integration, UI, permissions, or injected page-engine code, also run the live cross-browser E2E suites:

```bash
timeout 300 pnpm e2e:all
```

## Commit & Pull Request Conventions

Follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):

```text
<type>(<scope>): <concise summary>
```

Common types: `feat`, `fix`, `docs`, `refactor`, `test`, `ci`, `chore`, `security`.

Every PR should target `main`, complete the checklist in `.github/pull_request_template.md`, and pass the GitHub CI workflow.
