import { redact } from './pii.js'

export interface Ga4Options {
  measurementId: string | null | undefined
  routeTemplate: (routeIdOrPath: string | null | undefined) => string | null
  events?: Record<string, Record<string, (v: unknown) => boolean>>
  cookieDomains?: string[]
  withUtm?: boolean
}

export interface Ga4 {
  readonly enabled: boolean
  grant(routeId?: string | null): void
  revoke(): void
  pageView(routeId: string | null | undefined): void
  track(name: string, params?: Record<string, unknown>): void
}

type Primitive = string | number | boolean
type GtagWindow = {
  dataLayer?: unknown[]
  gtag?: (...args: unknown[]) => void
} & Record<string, unknown>

const ID_RE = /^G-[A-Z0-9]{6,12}$/
const NOT_FOUND = '/not-found'
const TEMPLATE_RE = /^\/[^?#\s]*$/
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']
const MAX_UTM_LEN = 200
const EPOCH = 'Thu, 01 Jan 1970 00:00:00 GMT'

const safe = (valid: (v: unknown) => boolean, v: unknown) => {
  try {
    return valid(v) === true
  } catch {
    return false
  }
}
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)
const hasWindow = () => typeof window !== 'undefined' && typeof document !== 'undefined'

function httpOrigin(v: string): string | null {
  try {
    const u = new URL(v)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null
  } catch {
    return null
  }
}

export function sanitizeUtmValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  // eslint-disable-next-line no-control-regex
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_UTM_LEN)
    .trim()
  return cleaned && redact(cleaned) === cleaned ? cleaned : null
}

function utmSearch(search: string): string {
  const src = new URLSearchParams(search)
  const out = new URLSearchParams()
  for (const key of UTM_KEYS) {
    for (const raw of src.getAll(key)) {
      const val = sanitizeUtmValue(raw)
      if (val) {
        out.set(key, val)
        break
      }
    }
  }
  const qs = out.toString()
  return qs ? `?${qs}` : ''
}

export function createGa4(o: Ga4Options): Ga4 {
  const id = typeof o.measurementId === 'string' && ID_RE.test(o.measurementId) ? o.measurementId : null
  const disableKey = `ga-disable-${id}`
  let loaded = false
  let granted = false

  const win = () => window as unknown as GtagWindow
  const active = () => id !== null && hasWindow()

  const pageTriple = (routeId: string | null | undefined): Record<string, string> | null => {
    const origin = httpOrigin(location.origin)
    if (!origin || origin !== location.origin) return null
    let raw: unknown
    try {
      raw = o.routeTemplate(routeId)
    } catch {}
    const template = typeof raw === 'string' && TEMPLATE_RE.test(raw) ? raw : NOT_FOUND
    const utm = o.withUtm ? utmSearch(location.search) : ''
    return {
      page_location: origin + template + utm,
      page_title: template,
      page_referrer: httpOrigin(document.referrer) ?? '',
    }
  }

  const send = (...args: unknown[]) => {
    if (granted && loaded) win().gtag?.(...args)
  }

  const expireCookies = () => {
    try {
      const domains = [location.hostname, ...(o.cookieDomains ?? [])]
      const seen = new Set<string>()
      for (const pair of document.cookie.split(';')) {
        const name = pair.split('=')[0].trim()
        if (!name.startsWith('_ga') || seen.has(name)) continue
        seen.add(name)
        const expire = `${name}=; expires=${EPOCH}; max-age=0; path=/`
        document.cookie = expire
        for (const d of domains) document.cookie = `${expire}; domain=${d}`
      }
    } catch {
      // cookies unavailable: nothing to delete
    }
  }

  const inject = (page: Record<string, string>) => {
    const w = win()
    w.dataLayer = w.dataLayer || []
    // gtag.js only processes `Arguments` objects; a rest array pushed onto dataLayer is silently dropped
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    function gtag(..._args: unknown[]): void {
      // eslint-disable-next-line prefer-rest-params
      w.dataLayer!.push(arguments)
    }
    w.gtag = gtag
    gtag('consent', 'default', {
      analytics_storage: 'denied',
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      wait_for_update: 500,
    })
    gtag('consent', 'update', { analytics_storage: 'granted' })
    gtag('js', new Date())
    gtag('config', id, {
      send_page_view: false,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
      cookie_domain: location.hostname,
      page_location: page.page_location,
      page_title: page.page_title,
      page_referrer: page.page_referrer,
    })
    const s = document.createElement('script')
    s.async = true
    s.src = `https://www.googletagmanager.com/gtag/js?id=${id}`
    document.head.appendChild(s)
  }

  return {
    enabled: id !== null,

    grant(routeId) {
      if (!active()) return
      const w = win()
      delete w[disableKey]
      if (loaded) {
        if (!granted) {
          granted = true
          w.gtag?.('consent', 'update', { analytics_storage: 'granted' })
        }
        return
      }
      const page = pageTriple(routeId ?? location.pathname)
      if (!page) return
      loaded = true
      granted = true
      inject(page)
    },

    revoke() {
      if (!active()) return
      win()[disableKey] = true
      if (loaded && granted) win().gtag?.('consent', 'update', { analytics_storage: 'denied' })
      granted = false
      expireCookies()
    },

    pageView(routeId) {
      if (!active() || !granted || !loaded) return
      const page = pageTriple(routeId)
      if (page) send('event', 'page_view', page)
    },

    track(name, params) {
      if (!active() || !granted || !loaded) return
      const spec = o.events && has(o.events, name) ? o.events[name] : null
      if (!spec) return
      const out: Record<string, Primitive> = {}
      for (const [key, valid] of Object.entries(spec)) {
        const v = params && typeof params === 'object' && has(params, key) ? params[key] : undefined
        if (safe(valid, v)) out[key] = v as Primitive
      }
      send('event', name, out)
    },
  }
}
