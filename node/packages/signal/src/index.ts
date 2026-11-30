import { cleanPath, scrub, type Props } from './pii.js'
import { uuidv7 } from './uuid.js'

export { scrub, cleanPath, type Props } from './pii.js'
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
  pageView(path?: string, props?: Record<string, unknown>): void
  /** Call when the variant renders; sent at most once per flag per session. */
  exposure(flagKey: string, variant?: string): void
  setConsent(consent: Consent): void
  identify(userId: string | null): void
  /** Sends the queue now. Never rejects. */
  flush(): Promise<void>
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

export const idOk = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128

/** False on non-prod env, a local host, an automated browser, outside a browser, or with no endpoint. */
export function isEnabled(o: Pick<SignalOptions, 'endpoint' | 'env'>): boolean {
  if (!o.endpoint || o.env !== 'prod' || typeof location === 'undefined') return false
  const h = location.hostname
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.local')) return false
  return !(typeof navigator !== 'undefined' && navigator.webdriver)
}

/** `utm_*` from the landing URL: control chars stripped, trimmed, capped at 256. Held in memory only. */
export function readUtm(search: string): Record<string, string> | undefined {
  const q = new URLSearchParams(search)
  const out: Record<string, string> = {}
  for (const k of ['source', 'medium', 'campaign', 'content', 'term']) {
    const v = (q.get(`utm_${k}`) ?? '')
      .replace(/[\x00-\x1f\x7f]/g, '')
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
): Promise<number> {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const r = await fetch(url, {
      method: 'POST',
      keepalive: true,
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

/** POST with a 2 s timeout; one jittered retry on 503, then drop. Never rejects. */
export async function deliver(url: string, headers: Record<string, string>, body: string): Promise<void> {
  if ((await post(url, headers, body, TIMEOUT_MS)) === 503) {
    await new Promise((r) => setTimeout(r, 500 + Math.random() * 1000))
    await post(url, headers, body, TIMEOUT_MS)
  }
}

const noop: Signal = {
  enabled: false,
  track() {},
  pageView() {},
  exposure() {},
  setConsent() {},
  identify() {},
  flush: () => Promise.resolve(),
}

export function createSignal(o: SignalOptions): Signal {
  if (!isEnabled(o)) return noop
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

  const take = () => {
    clearTimeout(timer)
    timer = undefined
    const events = queue
    queue = []
    return events.length ? JSON.stringify({ app: o.app, consent, sent_at: new Date().toISOString(), events }) : null
  }

  const send = (body: string) => deliver(url, { 'x-signal-key': o.publicKey }, body)

  const flush = async () => {
    const body = take()
    if (body) await send(body)
  }

  const beacon = () => {
    const body = take()
    if (!body) return
    let sent = false
    try {
      sent = navigator.sendBeacon(
        `${url}?k=${encodeURIComponent(o.publicKey)}`,
        new Blob([body], { type: 'application/json' }),
      )
    } catch {}
    if (!sent) void send(body)
  }

  const enqueue = (name: string, props?: Record<string, unknown>, path?: string) => {
    if (!NAME.test(name)) return
    const e: WireEvent = { event_id: uuidv7(), name, occurred_at: new Date().toISOString() }
    const a = anonId()
    if (userId || a) e.subject = { ...(userId && { user_id: userId }), ...(a && { anon_id: a }) }
    if (path) e.path = cleanPath(path)
    if (consent === 'granted' && utm) e.utm = utm
    const p = scrub(props)
    if (Object.keys(p).length) e.props = p
    queue.push(e)
    if (queue.length >= MAX_QUEUE) void flush()
    else timer ??= setTimeout(() => void flush(), FLUSH_MS)
  }

  globalThis.addEventListener?.('pagehide', beacon)
  globalThis.document?.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') beacon()
  })

  return {
    enabled: true,
    track: enqueue,
    pageView: (path = location.pathname, props) => enqueue('page_view', props, path),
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
  }
}
