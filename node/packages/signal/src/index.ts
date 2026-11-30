import { cleanPath, redact, scrub, type Props } from './pii.js'
import { uuidv7 } from './uuid.js'

export { scrub, cleanPath, redact, type Props } from './pii.js'
export { uuidv7 } from './uuid.js'

export type Consent = 'granted' | 'denied' | 'unknown'
export type Flags = Record<string, { variant: string; value?: string }>

export interface SignalOptions {
  app: string
  /** Base URL of joy-signal (`PUBLIC_SIGNAL_URL`). Empty means the whole lib is a no-op (kill switch). */
  endpoint?: string | null
  /** The app's public write key. */
  publicKey: string
  /** Only `'prod'` sends anything. */
  env: string
  userId?: string | null
  consent?: Consent
  /** `locals.flags` from `signalHandle()`, so `exposure(flagKey)` knows the rendered variant. */
  flags?: Flags
}

export interface Signal {
  readonly enabled: boolean
  track(name: string, props?: Record<string, unknown>, path?: string): void
  /** Pass the route template (e.g. SvelteKit `page.route.id`); the concrete URL is never read. */
  pageView(path?: string | null, props?: Record<string, unknown>): void
  /** Call when the variant renders; sent at most once per flag per session. */
  exposure(flagKey: string, variant?: string): void
  setConsent(consent: Consent): void
  identify(userId: string | null): void
  /** Sends the queue now. Never rejects. */
  flush(): Promise<void>
  /** Sends what is queued and detaches the page listeners. */
  destroy(): void
}

export interface WireEvent {
  event_id: string
  name: string
  occurred_at: string
  subject?: { user_id?: string; anon_id?: string }
  path?: string
  utm?: Record<string, string>
  props?: Props
}

const ANON_KEY = 'joy-signal-anon'
export const NAME = /^([a-z][a-z0-9_]{1,63}|\$exposure)$/
const MAX_QUEUE = 20
const FLUSH_MS = 5000
const TIMEOUT_MS = 2000
const MAX_BODY = 60_000
const bytes = (s: string) => new TextEncoder().encode(s).length

/** One console warning per message, so a misconfiguration is visible without flooding the console. */
const warned = new Set<string>()
export function warnOnce(msg: string): void {
  if (warned.has(msg)) return
  warned.add(msg)
  console.warn(`[joy-signal] ${msg}`)
}

export const idOk = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128

/** False on non-prod env, a local host, an automated browser, outside a browser, or with no endpoint. */
export function isEnabled(o: Pick<SignalOptions, 'endpoint' | 'env'>): boolean {
  if (!o.endpoint || o.env !== 'prod' || typeof location === 'undefined') return false
  const h = location.hostname.replace(/\.$/, '')
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || /\.(local|localhost)$/.test(h)) return false
  return !(typeof navigator !== 'undefined' && navigator.webdriver)
}

/** `utm_*` from the landing URL: control chars stripped, PII redacted, capped at 256. Held in memory only. */
export function readUtm(search: string): Record<string, string> | undefined {
  const q = new URLSearchParams(search)
  const out: Record<string, string> = {}
  for (const k of ['source', 'medium', 'campaign', 'content', 'term']) {
    const v = redact((q.get(`utm_${k}`) ?? '').replace(/[\x00-\x1f\x7f]/g, ''))
      .trim()
      .slice(0, 256)
    if (v) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

export async function post(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  keepalive = false,
): Promise<number> {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const r = await fetch(url, {
      method: 'POST',
      keepalive,
      headers: { 'content-type': 'application/json', ...headers },
      body,
      signal: ctl.signal,
    })
    return r.status
  } catch {
    return 0
  } finally {
    clearTimeout(t)
  }
}

/**
 * POST with a 2 s timeout; one jittered retry on 503 (only while `retry()` still allows it), then drop.
 * A 4xx other than 429 means misconfiguration (key, origin, app, schema) and is warned about once. Never rejects.
 */
export async function deliver(
  url: string,
  headers: Record<string, string>,
  body: string,
  keepalive = false,
  retry: () => boolean = () => true,
): Promise<void> {
  let status = await post(url, headers, body, TIMEOUT_MS, keepalive)
  if (status === 503 && retry()) {
    await new Promise((r) => setTimeout(r, 500 + Math.random() * 1000))
    if (retry()) status = await post(url, headers, body, TIMEOUT_MS, keepalive)
  }
  if (status >= 400 && status < 500 && status !== 429) warnOnce(`POST ${url} answered ${status}; events are dropped`)
}

const noop: Signal = {
  enabled: false,
  track() {},
  pageView() {},
  exposure() {},
  setConsent() {},
  identify() {},
  flush: () => Promise.resolve(),
  destroy() {},
}

export function createSignal(o: SignalOptions): Signal {
  if (!isEnabled(o)) {
    if (o.endpoint && o.env !== 'prod') warnOnce(`env "${o.env}" is not "prod"; nothing is sent`)
    return noop
  }
  const url = `${String(o.endpoint).replace(/\/+$/, '')}/v1/events`
  const utm = readUtm(location.search)
  const seen = new Set<string>()
  let consent: Consent = o.consent ?? 'unknown'
  let userId = idOk(o.userId) ? o.userId : null
  let anon: string | null = null
  let queue: WireEvent[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  const anonId = (): string | null => {
    if (consent !== 'granted') return null
    if (anon) return anon
    try {
      anon = localStorage.getItem(ANON_KEY)
    } catch {}
    if (!idOk(anon)) {
      anon = `a_${uuidv7()}`
      try {
        localStorage.setItem(ANON_KEY, anon)
      } catch {}
    }
    return anon
  }

  /** Drains the queue into bodies of at most ~60 KB, under the browser's 64 KB keepalive budget. */
  const take = (): string[] => {
    clearTimeout(timer)
    timer = undefined
    const bodies: string[] = []
    const head = { app: o.app, consent, sent_at: new Date().toISOString() }
    let batch: WireEvent[] = []
    for (const e of queue.splice(0)) {
      if (batch.length && bytes(JSON.stringify({ ...head, events: [...batch, e] })) > MAX_BODY) {
        bodies.push(JSON.stringify({ ...head, events: batch }))
        batch = []
      }
      batch.push(e)
    }
    if (batch.length) bodies.push(JSON.stringify({ ...head, events: batch }))
    return bodies
  }

  const send = (bodies: string[], keepalive = false) => {
    const sentWith = consent
    return Promise.all(
      // The 64 KB keepalive budget is shared by all in-flight requests, so only the first body gets it.
      bodies.map((b, i) =>
        deliver(url, { 'x-signal-key': o.publicKey }, b, keepalive && i === 0, () => consent === sentWith),
      ),
    ).then(() => {})
  }

  const flush = () => send(take())

  // shortcut: fetch(keepalive) instead of the spec's sendBeacon. A beacon carries credentials with an
  // application/json body, which the service's CORS (no allow_credentials) refuses; switch once it accepts text/plain.
  const hide = () => void send(take(), true)
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') hide()
  }

  const enqueue = (name: string, props?: Record<string, unknown>, path?: string) => {
    if (typeof name !== 'string' || !NAME.test(name)) return
    const e: WireEvent = { event_id: uuidv7(), name, occurred_at: new Date().toISOString() }
    const a = anonId()
    if (userId || a) e.subject = { ...(userId && { user_id: userId }), ...(a && { anon_id: a }) }
    if (typeof path === 'string' && path) e.path = cleanPath(path)
    if (consent === 'granted' && utm) e.utm = utm
    const p = scrub(props)
    if (Object.keys(p).length) e.props = p
    queue.push(e)
    if (queue.length >= MAX_QUEUE) void flush()
    else timer ??= setTimeout(() => void flush(), FLUSH_MS)
  }

  globalThis.addEventListener?.('pagehide', hide)
  globalThis.document?.addEventListener('visibilitychange', onVisibility)

  return {
    enabled: true,
    track: enqueue,
    pageView: (path, props) => enqueue('page_view', props, path ?? undefined),
    exposure(flagKey, variant = o.flags?.[flagKey]?.variant) {
      if (!variant || seen.has(flagKey) || !(userId || anonId())) return
      seen.add(flagKey)
      enqueue('$exposure', { experiment: flagKey, variant })
    },
    setConsent(c) {
      consent = c
      if (c === 'granted') return
      anon = null
      try {
        localStorage.removeItem(ANON_KEY)
      } catch {}
      for (const e of queue) {
        delete e.utm
        if (e.subject) delete e.subject.anon_id
        if (!e.subject?.user_id) delete e.subject
      }
    },
    identify(id) {
      userId = idOk(id) ? id : null
    },
    flush,
    destroy() {
      hide()
      globalThis.removeEventListener?.('pagehide', hide)
      globalThis.document?.removeEventListener('visibilitychange', onVisibility)
    },
  }
}
