# @montionugera/joy-signal

Client for the joy-signal service: consent-gated product events, zero-flicker SSR flags for SvelteKit, and an
optional GA4 adapter behind the same consent gate. Node 20+ for the server parts. No runtime dependencies, and no dependency on
`@montionugera/server-decorator`. The endpoint and keys always come from the app's config; this package ships
none.

```sh
pnpm add @montionugera/joy-signal
```

## Core (`@montionugera/joy-signal`)

```ts
import { createSignal } from '@montionugera/joy-signal'

const signal = createSignal({
  app: 'my-app',
  endpoint: env.PUBLIC_SIGNAL_URL,
  publicKey: env.PUBLIC_SIGNAL_KEY,
  env: env.PUBLIC_ENV,
  userId,
  flags: data.flags,
})
signal.pageView(page.route.id) // the route template; no path is sent without one
signal.track('cta_click', { cta: 'try' })
signal.exposure('landing_hero_v2') // when the variant renders; once per flag per session
signal.setConsent('granted') // from the consent store
```

- **Consent** defaults to `unknown`, treated as denied: no `anon_id`, no UTM; `user_id` is still sent. UTM read
  from the landing URL is held in memory and attached only after `setConsent('granted')`. Withdrawing consent
  forgets the anon id (`localStorage["joy-signal-anon"]`) and strips it from queued events.
- **No-op** when `env !== 'prod'`, on `localhost`/`127.0.0.1`/`*.local`, under `navigator.webdriver`, outside a
  browser, or when `endpoint` is empty (the kill switch).
- **Delivery:** queue of 20 or a 5 s flush, in bodies of ≤ 60 KB; `pagehide`/`visibilitychange=hidden` →
  `fetch(keepalive)` (see "Beacons" below); 2 s timeout; one jittered retry on 503 (skipped if consent changed
  meanwhile), then drop. Nothing throws or rejects. A 4xx (bad key, origin, app or schema) or a non-`prod` env
  is warned about once on the console. `event_id` is a UUIDv7. `destroy()` sends the queue and detaches.
- **Beacons:** the spec asks for `navigator.sendBeacon` with `?k=`. A beacon is sent with credentials, and an
  `application/json` beacon needs a CORS preflight the service does not grant, so it would be dropped without
  an error. Until the service accepts `text/plain` bodies, page-hide uses `fetch(keepalive)` with the
  `X-Signal-Key` header.
- **PII:** props are scrubbed before they leave (PII keys dropped, emails/phones/IPs redacted, flat values only,
  ≤ 20 keys, ≤ 256 chars, keys ≤ 64 chars); UTM values and paths are redacted the same way, and paths lose
  host, query and fragment. The service applies its own rules again and stays authoritative.
- Core bundle: ≤ 3 KB gzipped (asserted in `test/contract.spec.ts`).

## SvelteKit (`@montionugera/joy-signal/sveltekit`)

```ts
// hooks.server.ts
import { signalHandle, serverTrack } from '@montionugera/joy-signal/sveltekit'
export const handle = signalHandle({
  app: 'my-app',
  endpoint: env.SIGNAL_INTERNAL_URL,
  publicKey: env.PUBLIC_SIGNAL_KEY,
  defaults: { landing_hero_v2: 'control' },
  subject: (event) => (event.locals.user ? { id: event.locals.user.id, kind: 'user' } : null),
})
export const track = serverTrack({ app: 'my-app', endpoint: env.SIGNAL_INTERNAL_URL, secret: env.SIGNAL_JWT_SECRET })
// void track('signup_completed', { userId });
```

- `signalHandle` sets `event.locals.flags` (`{ [key]: { variant, value } }`) before rendering. It waits at most
  80 ms; a timeout, error or malformed answer renders the defaults. Return an anon subject only with consent.
- `serverTrack` sends consent-free server events with an HS256 JWT (`iss=<app>`, `aud=joy-signal`, 5 min `exp`),
  minted with Web Crypto from the secret the caller passes. No endpoint or secret → no-op; never rejects.
- `consent` (and `createConsentStore()`) is a Svelte store (`$consent.choice`, `.bannerOpen`, `.focusOnOpen`;
  `sync()`, `accept()`, `reject()`, `reopen()`, `destroy()`) backed by `localStorage["analytics-consent"]`, the
  key both current apps use. A stored choice wins (as in both apps today); with none stored, Global Privacy
  Control and legacy `rum_optout=1` read as denied, and blocked storage always reads as denied.

## GA4 (`@montionugera/joy-signal/ga4`)

`createGa4({ measurementId, routeTemplate, events, cookieDomains, withUtm })` → `{ grant, revoke, pageView, track }`.
Loads gtag.js only on `grant()` (consent mode default denied, Google signals and ad personalization off),
`revoke()` sets `ga-disable-<id>` first and expires `_ga*` cookies, page fields are redacted to the route
template and the referrer's origin, and event params pass only through the app's allow-list.

## Bucketing (`@montionugera/joy-signal/bucket`)

`bucket(subject, flag)` = `xxh64(utf8(subject + ":" + flag), 0) % 10000` and `assign(rule, subject, kind)`.
The service is the evaluator; this export exists for contract parity and tests, and it matches every vector in
`contracts/v1/bucketing.golden.json`.

## Contract

`test/fixtures/` vendors joy-signal `contracts/v1` (source commit in `test/fixtures/SOURCE.md`). Every body the
lib builds is validated against `event.schema.json` in the tests.

```sh
pnpm --filter @montionugera/joy-signal test       # unit + contract + golden vectors
pnpm --filter @montionugera/joy-signal typecheck
pnpm --filter @montionugera/joy-signal build
```
