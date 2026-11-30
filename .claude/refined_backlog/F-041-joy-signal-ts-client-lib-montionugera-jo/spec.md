---
title: "joy-signal TS client lib (@montionugera/joy-signal) at node/packages/signal"
id: F-041
status: refined
from_idea: I-046
---

# joy-signal TS client lib (@montionugera/joy-signal) at node/packages/signal

Source of truth: joy-signal spec v1.1 §0, §3.2, §4, §6 G2/G5, §10 (`~/OpenBot/Shared/platform/joy-signal-v1-spec.md`)
and the Phase 1 contracts `joy-signal/contracts/v1/*` at commit `436b04f` (branch `feat/phase-1-workspace`).
Approved by the user 2026-11-30 (Phase 2 brief `~/OpenBot/Shared/platform/joy-signal-phase2-brief.md`).

## Problem

quant-fe (`$lib/rum`) and joymify-portal (`$lib/analytics`) each carry their own GA4 + consent + redact + UTM
code. The new joy-signal service (Phase 1) needs one shared client that speaks its wire contract, keeps the
consent/PII rules in one place, and gives SvelteKit apps zero-flicker SSR flags.

## Why now

Phase 1 (service + contracts) is done; the app migrations (Phase 3) are blocked on this package.

## Sketch

New pnpm workspace package `node/packages/signal` → `@montionugera/joy-signal`, ESM, version lockstep with the
workspace, no runtime dependencies, no dependency on `@montionugera/server-decorator`.

- `.`: `createSignal({ app, endpoint, publicKey, env, userId?, flags? })` →
  `{ track, pageView, exposure, setConsent, identify, flush }`. Consent default `unknown` (= denied): no
  `anon_id`, no UTM; `user_id` still sent. UTM read from the landing URL into memory only, attached once
  consent is `granted`. No-op when `env !== 'prod'`, host is `localhost`/`127.0.0.1`/`*.local`,
  `navigator.webdriver`, or the endpoint is empty (kill switch). Queue ≤ 20 or 5 s flush; `pagehide` /
  `visibilitychange=hidden` → `sendBeacon` with `?k=`; else `fetch(keepalive)` with a 2 s timeout; one
  jittered retry on 503, then drop. UUIDv7 `event_id`. `exposure(flagKey)` once per session. Client-side
  PII scrub mirrors the service rules (the service stays authoritative).
- `./sveltekit`: `signalHandle()` (SSR flags into `locals.flags`, 80 ms timeout, defaults on any failure),
  `serverTrack()` (server events, HS256 JWT minted from a caller-supplied secret, 2 s, never throws), and a
  `consent` store (svelte store contract, `localStorage["analytics-consent"]`, GPC/blocked storage = denied).
- `./ga4`: optional GA4 adapter behind the same consent gate (consent mode, `ga-disable-*` kill switch,
  `_ga*` cookie expiry, redacted page fields, allow-listed event params), ported from both apps.
- `./bucket`: `xxh64(subject + ":" + flag) % 10000` + variant assignment, golden-vector parity only
  (the service is the evaluator; the browser never re-evaluates flags).

## Acceptance criteria

- [ ] `pnpm --filter @montionugera/joy-signal test` passes; every vector in the vendored `bucketing.golden.json` matches (bucket and variant), N/N reported.
- [ ] Every request body the lib builds (client batch, beacon, server event) validates against the vendored `event.schema.json`; flags responses used by tests validate against `flags.response.schema.json`.
- [ ] Consent `unknown`/`denied` sends no `anon_id` and no `utm`; `user_id` is still sent; UTM captured on landing is attached only after `setConsent('granted')`.
- [ ] Non-prod env, local hosts, `navigator.webdriver`, or an empty endpoint send nothing.
- [ ] Batching: the 20th event or the 5 s timer flushes; `pagehide` uses `sendBeacon` with `?k=<publicKey>`; a 503 is retried once, then dropped; no call throws or rejects.
- [ ] `signalHandle` sets `locals.flags` from the service, and falls back to the defaults on timeout (80 ms), error or a malformed body.
- [ ] `serverTrack` sends `Authorization: Bearer <HS256 JWT>` with `iss=<app>`, `aud=joy-signal`, `exp`; it is a no-op without endpoint or secret and never rejects.
- [ ] Core bundle (minified, gzipped) ≤ 3 KB, asserted in a test.
- [ ] No keys, tokens, internal URLs or secrets in code, fixtures or docs (PUBLIC repo).
- [ ] Package typecheck + build pass; workspace `pnpm -r test:unit`, `scripts/check-versions.sh` and Gate 1 (`psrw ship`) pass.

## Out of scope

Publishing (promote = publish on `main`), app migrations, npmjs trusted publisher, mobile SDKs.
