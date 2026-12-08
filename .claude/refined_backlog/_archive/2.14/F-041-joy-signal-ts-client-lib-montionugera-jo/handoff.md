# F-041 handoff: joy-signal client lib (Phase 2 → Phase 3)

Built `@montionugera/joy-signal` at `node/packages/signal` (version 2.0.29, lockstep). Not published: promote = publish.

## Spec deviations (deliberate, documented in the package README)
1. **Page-hide uses `fetch(keepalive)` + `X-Signal-Key`, not `navigator.sendBeacon(?k=)`.** A beacon is credentialed and an
   `application/json` body needs a CORS preflight; joy-signal's `CorsLayer` has no `allow_credentials`, so the beacon would be
   dropped silently. Switch back once the service accepts `text/plain` bodies (`Bytes` + `serde_json`) on `POST /v1/events`.
2. **`./bucket` re-implements bucketing in TS** (spec §3.2 says the TS lib never does). The Phase 2 brief requires golden
   parity; the export is for contract parity/tests only, the browser never evaluates flags.
3. **`exposure(flagKey, variant?)`**: variant defaults to `flags[flagKey].variant` from `createSignal({ flags })`.
4. **Consent store** is a Svelte store contract (`$consent.choice`, `'unknown'` instead of `null`), not a runes class:
   apps change `consent.choice` → `$consent.choice` and `=== null` → `=== 'unknown'`.
5. **`serverTrack` mints the JWT from a secret** (`SIGNAL_JWT_SECRET` passed by the app), 5-minute `exp`.
6. Node >= 20 for this package (global Web Crypto); the workspace still declares >= 18.

## Needed in joy-signal (not edited here)
- `GET /v1/flags` response omits `app`, but `contracts/v1/flags.response.schema.json` requires it. Fix one side; the client
  accepts both.
- Accept `text/plain` beacon bodies (see deviation 1).
- One shared `SIGNAL_JWT_SECRET` lets any app holding it mint `role: analyst` for `/v1/experiments/summary`.
- `/v1/flags?subject=<user_id>` puts user ids in access logs (contract shape).

## Phase 3
- App migrations: `quant-fe` (`$lib/rum/*`, 28 importers) and `joymify-portal` (`$lib/analytics/*`, 9 importers), behind
  `PUBLIC_SIGNAL_URL`; port the apps' route/event allow-lists into `createGa4({ routeTemplate, events })`.
- Promote/publish decision (`ci-node.yml` publishes every `node/packages/*` on push to `main`, this one included).
- npmjs.com mirror: add a trusted publisher for `@montionugera/joy-signal` before its first mirror publish.

## Deferred review items
- Consent store does not expose whether the choice was persisted (`accept()` with full storage reads as denied silently).
- Non-keepalive bodies started on page-hide may be cancelled by unload (best effort; only the first ≤ 60 KB body is guaranteed).
- Real-browser check of page-hide delivery was not run (jest + mocks only).
