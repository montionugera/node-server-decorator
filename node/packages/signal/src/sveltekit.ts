import { cleanPath, deliver, idOk, NAME, scrub, uuidv7, warnOnce, type Consent, type Flags } from './index.js'

export type { Consent, Flags } from './index.js'

export interface Subject {
  id: string
  kind: 'user' | 'anon'
}

export interface FlagsOptions {
  app: string
  /** Base URL of joy-signal as seen from the app server. Empty means defaults only. */
  endpoint?: string | null
  publicKey: string
  /** Flag key -> default variant, used when the service is slow, down or answers badly. */
  defaults?: Record<string, string>
  /** Default 80 ms (spec §3.2). */
  timeoutMs?: number
}

export interface HandleOptions<E> extends FlagsOptions {
  /** Return a user id, or an anon id only when the visitor consented; null evaluates as `none` (always default). */
  subject?: (event: E) => Subject | null | undefined
}

type Resolve<E> = (event: E, opts?: never) => Response | Promise<Response>

const asFlags = (d: Record<string, string> = {}): Flags =>
  Object.fromEntries(Object.entries(d).map(([k, v]) => [k, { variant: v, value: v }]))

const base = (endpoint: unknown) => String(endpoint).replace(/\/+$/, '')

/** `GET /v1/flags` for one subject, bounded by `timeoutMs`; any failure returns the defaults. Never rejects. */
export async function fetchFlags(o: FlagsOptions, subject?: Subject | null): Promise<Flags> {
  const fallback = asFlags(o.defaults)
  if (!o.endpoint) return fallback
  const q = new URLSearchParams({ app: o.app, subject: subject?.id ?? '', subject_kind: subject?.kind ?? 'none' })
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), o.timeoutMs ?? 80)
  try {
    const r = await fetch(`${base(o.endpoint)}/v1/flags?${q}`, {
      headers: { 'x-signal-key': o.publicKey },
      signal: ctl.signal,
    })
    if (!r.ok) {
      warnOnce(`GET /v1/flags answered ${r.status}; rendering defaults`)
      return fallback
    }
    const flags: unknown = (await r.json())?.flags
    if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
      warnOnce('GET /v1/flags returned no flags map; rendering defaults')
      return fallback
    }
    const out = { ...fallback }
    for (const [k, v] of Object.entries(flags as Record<string, { variant?: unknown; value?: unknown }>)) {
      if (typeof v?.variant === 'string')
        out[k] = { variant: v.variant, value: typeof v.value === 'string' ? v.value : v.variant }
    }
    return out
  } catch (e) {
    warnOnce(`GET /v1/flags failed (${ctl.signal.aborted ? 'timeout' : String(e)}); rendering defaults`)
    return fallback
  } finally {
    clearTimeout(t)
  }
}

/** SvelteKit `handle`: puts the evaluated flags on `event.locals.flags` before rendering, so SSR never flickers. */
export function signalHandle<E extends { locals: object }>(o: HandleOptions<E>) {
  return async ({ event, resolve }: { event: E; resolve: Resolve<E> }): Promise<Response> => {
    let subject: Subject | null | undefined
    try {
      subject = o.subject?.(event)
    } catch (e) {
      warnOnce(`signalHandle subject() threw (${String(e)}); evaluating as none`)
      subject = null
    }
    ;(event.locals as { flags?: Flags }).flags = await fetchFlags(o, subject && idOk(subject.id) ? subject : null)
    return resolve(event)
  }
}

export interface ServerTrackOptions {
  app: string
  endpoint?: string | null
  /** The shared HS256 secret, read by the caller from its env. Never hard-code it. */
  secret?: string | null
  /** Token lifetime, default 300 s. */
  ttlSeconds?: number
}

export interface ServerEvent {
  userId: string
  props?: Record<string, unknown>
  path?: string
  occurredAt?: Date
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')

/** A compact HS256 JWT (Web Crypto, so it runs on Node 20+ and edge runtimes). */
export async function signJwt(secret: string, claims: Record<string, unknown>): Promise<string> {
  const enc = new TextEncoder()
  const part = (v: object) => b64url(enc.encode(JSON.stringify(v)))
  const data = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}`
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  return `${data}.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data))))}`
}

/**
 * A sender for consent-free server events (`source=server`, `subject_kind=user`, spec §4.4).
 * Fire-and-forget: the returned promise never rejects, so `void track(...)` is safe on any request path.
 */
export function serverTrack(o: ServerTrackOptions): (name: string, e: ServerEvent) => Promise<void> {
  const { endpoint, secret } = o
  if (!endpoint || !secret) return () => Promise.resolve()
  const url = `${base(endpoint)}/v1/events`
  return async (name, e) => {
    if (!NAME.test(name) || !idOk(e.userId)) return
    try {
      const iat = Math.floor(Date.now() / 1000)
      const token = await signJwt(secret, { iss: o.app, aud: 'joy-signal', iat, exp: iat + (o.ttlSeconds ?? 300) })
      const props = scrub(e.props)
      const event = {
        event_id: uuidv7(),
        name,
        occurred_at: (e.occurredAt ?? new Date()).toISOString(),
        subject: { user_id: e.userId },
        ...(e.path && { path: cleanPath(e.path) }),
        ...(Object.keys(props).length && { props }),
      }
      const body = JSON.stringify({
        app: o.app,
        consent: 'unknown',
        sent_at: new Date().toISOString(),
        events: [event],
      })
      await deliver(url, { authorization: `Bearer ${token}` }, body)
    } catch (e) {
      warnOnce(`serverTrack failed (${String(e)}); event dropped`)
    }
  }
}

export const CONSENT_KEY = 'analytics-consent'
const LEGACY_OPTOUT_KEY = 'rum_optout'

/** A stored choice wins; legacy `rum_optout=1`, Global Privacy Control and blocked storage read as denied. */
export function readStoredConsent(key = CONSENT_KEY): Consent {
  try {
    const v = localStorage.getItem(key)
    if (v === 'granted' || v === 'denied') return v
    if (localStorage.getItem(LEGACY_OPTOUT_KEY) === '1') return 'denied'
  } catch {
    return 'denied'
  }
  return (globalThis.navigator as { globalPrivacyControl?: boolean } | undefined)?.globalPrivacyControl === true
    ? 'denied'
    : 'unknown'
}

export interface ConsentState {
  choice: Consent
  bannerOpen: boolean
  /** Set by `reopen()`: the banner should take focus once it mounts. */
  focusOnOpen: boolean
}

export interface ConsentStore {
  subscribe(run: (s: ConsentState) => void): () => void
  get(): ConsentState
  /** Browser only: read the stored choice and follow other tabs. `available` = analytics is configured. */
  sync(available?: boolean): void
  accept(): void
  reject(): void
  reopen(): void
  destroy(): void
}

/** Svelte store contract (`$consent.choice`), backed by `localStorage["analytics-consent"]`; SSR starts closed. */
export function createConsentStore(key = CONSENT_KEY): ConsentStore {
  let state: ConsentState = { choice: 'unknown', bannerOpen: false, focusOnOpen: false }
  let available = false
  const subs = new Set<(s: ConsentState) => void>()
  const set = (patch: Partial<ConsentState>) => {
    state = { ...state, ...patch }
    for (const run of subs) run(state)
  }
  const write = (v: 'granted' | 'denied') => {
    try {
      localStorage.setItem(key, v)
      return true
    } catch {
      return false
    }
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === key) store.sync(available)
  }
  let listening = false
  const store: ConsentStore = {
    subscribe(run) {
      subs.add(run)
      run(state)
      return () => subs.delete(run)
    },
    get: () => state,
    sync(av = true) {
      if (typeof window === 'undefined') return
      available = av
      const choice = readStoredConsent(key)
      set({ choice, bannerOpen: choice === 'unknown' && av })
      if (!listening) {
        window.addEventListener('storage', onStorage)
        listening = true
      }
    },
    accept() {
      const stored = write('granted') && readStoredConsent(key) === 'granted'
      set({ choice: stored ? 'granted' : 'denied', bannerOpen: false })
    },
    reject() {
      write('denied')
      set({ choice: 'denied', bannerOpen: false })
    },
    reopen() {
      if (available) set({ bannerOpen: true, focusOnOpen: true })
    },
    destroy() {
      if (listening) window.removeEventListener('storage', onStorage)
      listening = false
    },
  }
  return store
}

export const consent = createConsentStore()
