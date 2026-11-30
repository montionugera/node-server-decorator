# @montionugera/joy-signal

Client for the joy-signal service: consent-gated product events, zero-flicker SSR flags for SvelteKit, and an
optional GA4 adapter behind the same consent gate. No runtime dependencies, and no dependency on
`@montionugera/server-decorator`. The endpoint and keys always come from the app's config; this package ships
none.

```sh
pnpm add @montionugera/joy-signal
```

## Core (`@montionugera/joy-signal`)

```ts
import { createSignal } from '@montionugera/joy-signal';

const signal = createSignal({ app: 'my-app', endpoint: env.PUBLIC_SIGNAL_URL, publicKey: env.PUBLIC_SIGNAL_KEY, env: env.PUBLIC_ENV, userId, flags: data.flags });
signal.pageView(page.route.id ?? undefined);   // pass the route template, not the concrete URL
signal.track('cta_click', { cta: 'try' });
signal.exposure('landing_hero_v2');            // when the variant renders; once per flag per session
signal.setConsent('granted');                  // from the consent store
```

- **Consent** defaults to `unknown`, treated as denied: no `anon_id`, no UTM; `user_id` is still sent. UTM read
  from the landing URL is held in memory and attached only after `setConsent('granted')`. Withdrawing consent
  forgets the anon id (`localStorage["joy-signal-anon"]`) and strips it from queued events.
- **No-op** when `env !== 'prod'`, on `localhost`/`127.0.0.1`/`*.local`, under `navigator.webdriver`, outside a
  browser, or when `endpoint` is empty (the kill switch).
- **Delivery:** queue of 20 or a 5 s flush; `pagehide`/`visibilitychange=hidden` → `sendBeacon` with `?k=`;
  otherwise `fetch(keepalive)` with a 2 s timeout; one jittered retry on 503, then drop. Nothing throws or
  rejects. `event_id` is a UUIDv7.
- **PII:** props are scrubbed before they leave (PII keys dropped, emails/phones/IPs redacted, flat values only,
  ≤ 20 keys, ≤ 256 chars); paths lose host, query and fragment. The service applies the same rules again.
- Core bundle: ≤ 3 KB gzipped (asserted in `test/contract.spec.ts`).

## SvelteKit (`@montionugera/joy-signal/sveltekit`)

```ts
// hooks.server.ts
import { signalHandle, serverTrack } from '@montionugera/joy-signal/sveltekit';
export const handle = signalHandle({
  app: 'my-app', endpoint: env.SIGNAL_INTERNAL_URL, publicKey: env.PUBLIC_SIGNAL_KEY,
  defaults: { landing_hero_v2: 'control' },
  subject: (event) => (event.locals.user ? { id: event.locals.user.id, kind: 'user' } : null),
});
export const track = serverTrack({ app: 'my-app', endpoint: env.SIGNAL_INTERNAL_URL, secret: env.SIGNAL_JWT_SECRET });
// void track('signup_completed', { userId });
```

- `signalHandle` sets `event.locals.flags` (`{ [key]: { variant, value } }`) before rendering. It waits at most
  80 ms; a timeout, error or malformed answer renders the defaults. Return an anon subject only with consent.
- `serverTrack` sends consent-free server events with an HS256 JWT (`iss=<app>`, `aud=joy-signal`, 5 min `exp`),
  minted with Web Crypto from the secret the caller passes. No endpoint or secret → no-op; never rejects.
- `consent` (and `createConsentStore()`) is a Svelte store (`$consent.choice`, `.bannerOpen`, `.focusOnOpen`;
  `sync()`, `accept()`, `reject()`, `reopen()`, `destroy()`) backed by `localStorage["analytics-consent"]`, the
  key both current apps use. Global Privacy Control, legacy `rum_optout=1` and blocked storage read as denied.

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
