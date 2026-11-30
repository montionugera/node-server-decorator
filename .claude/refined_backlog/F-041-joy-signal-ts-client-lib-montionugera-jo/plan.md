# F-041 joy-signal TS client lib — Implementation Plan

Goal (verbatim): build `@montionugera/joy-signal` at `node/packages/signal` per spec v1.1 and the Phase 1
contracts in `joy-signal/contracts/v1` (golden vectors must match N/N). Stop after `psrw ship`.

1. Scaffold `node/packages/signal` (ESM, lockstep version, no runtime deps; devDeps already in the lockfile:
   ajv, ajv-formats, esbuild, jest, ts-jest, typescript). Vendor `contracts/v1/*` into `test/fixtures/`
   with `SOURCE.md` (commit `436b04f`).
2. `src/bucket.ts` (xxh64 + assign) + golden test (N/N).
3. Core `src/index.ts` + `src/pii.ts` + `src/uuid.ts`: consent, auto-disable, batching, beacon, retry, exposure.
   Tests: behavior + every built body validates against `event.schema.json`; bundle ≤ 3 KB gz.
4. `src/sveltekit.ts`: `signalHandle`, `serverTrack`, `consent` store. Tests incl. JWT verification and schema checks.
5. `src/ga4.ts`: consent-gated GA4 adapter ported from quant-fe `$lib/rum` + joymify-portal `$lib/analytics`.
6. Verify: package test/typecheck/build, `pnpm -r test:unit`, `scripts/check-versions.sh`, README; review
   (typescript-reviewer + security-reviewer + silent-failures); fix round; `psrw ship --no-deploy`.
