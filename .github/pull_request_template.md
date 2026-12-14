# Pull Request

## Summary

Describe the change, why it is needed, and any architectural or UX trade-offs.

## Invariant & Store Policy Checklist

- [ ] Preserves `INV-001`..`INV-008` (zero `debugger` permission, no `eval`/`new Function`/`innerHTML`, `Read`/`Act` separation, encrypted vault isolation, HITL/TOCTOU gating, domain/incognito hygiene, PII/screenshot redaction, Side Panel streaming).
- [ ] Keeps Edge builds and Edge store strings strictly free of `"Chrome"` branding (Edge Policy 1.1.2).
- [ ] Keeps modified/new source and script files at `<= 400` LOC.
- [ ] Updates or adds tests for changed behavior.

## Verification

- [ ] `pnpm lint`
- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] `node scripts/verify-builds.mjs`
- [ ] `timeout 300 pnpm e2e:all` (if browser integration, permissions, UI, or page-engine changed)
