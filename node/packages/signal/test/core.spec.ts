import { createSignal, isEnabled, readUtm, uuidv7, type SignalOptions } from '../src/index'
import { cleanPath, scrub } from '../src/pii'
import { bodyOf, browser, expectValidBatch, restore, stub } from './helpers'

const opts: SignalOptions = {
  app: 'quant-fe',
  endpoint: 'https://signal.example.com/',
  publicKey: 'pk_test',
  env: 'prod',
}
const LANDING = '?utm_source=facebook&utm_medium=social&utm_campaign=launch&x=1'

afterEach(() => {
  jest.useRealTimers()
  restore()
})

describe('auto-disable and kill switch', () => {
  it.each([
    ['non-prod env', {}, { env: 'dev' }],
    ['empty endpoint', {}, { endpoint: '' }],
    ['null endpoint', {}, { endpoint: null }],
    ['localhost', { host: 'localhost' }, {}],
    ['127.0.0.1', { host: '127.0.0.1' }, {}],
    ['*.local', { host: 'quant.orb.local' }, {}],
    ['*.localhost', { host: 'app.localhost' }, {}],
    ['localhost.', { host: 'localhost.' }, {}],
    ['webdriver', { webdriver: true }, {}],
  ])('%s sends nothing', async (_n, b, o) => {
    const env = browser(b)
    const s = createSignal({ ...opts, ...o, userId: 'u_1' })
    expect(s.enabled).toBe(false)
    s.track('page_view')
    s.pageView()
    s.exposure('f', 'b')
    s.setConsent('granted')
    s.identify('u_2')
    await s.flush()
    env.fire('pagehide')
    expect(env.fetch).not.toHaveBeenCalled()
    expect(env.sendBeacon).not.toHaveBeenCalled()
  })

  it('is off outside a browser', () => {
    expect(isEnabled({ endpoint: 'https://x', env: 'prod' })).toBe(false)
  })
})

describe('consent', () => {
  it('unknown: user_id only, no anon_id, no utm', async () => {
    const env = browser({ search: LANDING })
    const s = createSignal({ ...opts, userId: 'u_1' })
    s.track('cta_click', { cta: 'try' })
    await s.flush()
    const [url, init] = env.fetch.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }]
    expect(url).toBe('https://signal.example.com/v1/events')
    expect(init.headers['x-signal-key']).toBe('pk_test')
    expect(init.keepalive).toBe(false)
    const body = bodyOf(env.fetch)
    expectValidBatch(body)
    expect(body).toMatchObject({ app: 'quant-fe', consent: 'unknown' })
    expect(body.events[0].subject).toEqual({ user_id: 'u_1' })
    expect(body.events[0].utm).toBeUndefined()
    expect(env.storage.size).toBe(0)
  })

  it('no subject at all when anonymous and not consented', async () => {
    const env = browser()
    const s = createSignal(opts)
    s.pageView('/strategies/[id]?id=1#x')
    await s.flush()
    const e = bodyOf(env.fetch).events[0]
    expect(e.subject).toBeUndefined()
    expect(e.path).toBe('/strategies/[id]')
  })

  it('granted later: landing UTM (memory only) and a persisted anon_id are attached', async () => {
    const env = browser({ search: LANDING })
    const s = createSignal(opts)
    s.setConsent('granted')
    s.track('page_view')
    s.track('cta_click')
    await s.flush()
    const body = bodyOf(env.fetch)
    expectValidBatch(body)
    expect(body.consent).toBe('granted')
    const [a, b] = body.events
    expect(a.utm).toEqual({ source: 'facebook', medium: 'social', campaign: 'launch' })
    expect(a.subject.anon_id).toMatch(/^a_[0-9a-f-]{36}$/)
    expect(b.subject.anon_id).toBe(a.subject.anon_id)
    expect(env.storage.get('joy-signal-anon')).toBe(a.subject.anon_id)
    expect([...env.storage.values()].join()).not.toContain('facebook')
  })

  it('reuses a stored anon_id and replaces a tampered one', async () => {
    const env = browser()
    env.storage.set('joy-signal-anon', 'a_keep')
    const s = createSignal({ ...opts, consent: 'granted' })
    s.track('page_view')
    await s.flush()
    expect(bodyOf(env.fetch).events[0].subject.anon_id).toBe('a_keep')
    const env2 = browser()
    env2.storage.set('joy-signal-anon', 'x'.repeat(200))
    const s2 = createSignal({ ...opts, consent: 'granted' })
    s2.track('page_view')
    await s2.flush()
    expect(bodyOf(env2.fetch).events[0].subject.anon_id).toMatch(/^a_/)
  })

  it('withdrawing consent forgets the anon_id and strips queued events', async () => {
    const env = browser({ search: LANDING })
    const s = createSignal({ ...opts, consent: 'granted' })
    s.track('page_view')
    s.identify('u_9')
    s.track('cta_click')
    s.setConsent('denied')
    await s.flush()
    const body = bodyOf(env.fetch)
    expectValidBatch(body)
    expect(body.consent).toBe('denied')
    expect(body.events[0].subject).toBeUndefined()
    expect(body.events[0].utm).toBeUndefined()
    expect(body.events[1].subject).toEqual({ user_id: 'u_9' })
    expect(env.storage.has('joy-signal-anon')).toBe(false)
  })

  it('survives blocked storage', async () => {
    const env = browser()
    const boom = () => {
      throw new Error('blocked')
    }
    stub('localStorage', { getItem: boom, setItem: boom, removeItem: boom })
    const s = createSignal({ ...opts, consent: 'granted' })
    s.track('page_view')
    s.setConsent('denied')
    s.setConsent('granted')
    s.track('page_view')
    await s.flush()
    expect(bodyOf(env.fetch).events[1].subject.anon_id).toMatch(/^a_/)
  })
})

describe('batching and delivery', () => {
  it('the 20th event flushes at once', async () => {
    const env = browser()
    const s = createSignal(opts)
    for (let i = 0; i < 19; i++) s.track('page_view')
    expect(env.fetch).not.toHaveBeenCalled()
    s.track('page_view')
    await Promise.resolve()
    expect(env.fetch).toHaveBeenCalledTimes(1)
    expect(bodyOf(env.fetch).events).toHaveLength(20)
    expectValidBatch(bodyOf(env.fetch))
  })

  it('the 5 s timer flushes', async () => {
    jest.useFakeTimers()
    const env = browser()
    const s = createSignal(opts)
    s.track('page_view')
    s.track('page_view')
    await jest.advanceTimersByTimeAsync(4999)
    expect(env.fetch).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(env.fetch).toHaveBeenCalledTimes(1)
    expect(bodyOf(env.fetch).events).toHaveLength(2)
  })

  it('flush with an empty queue sends nothing', async () => {
    const env = browser()
    await createSignal(opts).flush()
    expect(env.fetch).not.toHaveBeenCalled()
  })

  it('pagehide sends the queue with fetch(keepalive) and the key header, once', async () => {
    const env = browser()
    const s = createSignal({ ...opts, userId: 'u_1' })
    s.track('page_view')
    env.fire('pagehide')
    env.fire('pagehide')
    await Promise.resolve()
    expect(env.sendBeacon).not.toHaveBeenCalled()
    expect(env.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = env.fetch.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }]
    expect(url).toBe('https://signal.example.com/v1/events')
    expect(init.keepalive).toBe(true)
    expect(init.headers['x-signal-key']).toBe('pk_test')
    expectValidBatch(bodyOf(env.fetch))
  })

  it('visibilitychange=hidden sends; visible does not', async () => {
    const env = browser()
    const s = createSignal(opts)
    s.track('page_view')
    env.fire('doc:visibilitychange')
    expect(env.fetch).not.toHaveBeenCalled()
    env.doc.visibilityState = 'hidden'
    env.fire('doc:visibilitychange')
    await Promise.resolve()
    expect(env.fetch).toHaveBeenCalledTimes(1)
  })

  it('destroy sends the queue and detaches the page listeners', async () => {
    const env = browser()
    const s = createSignal(opts)
    s.track('page_view')
    s.destroy()
    await Promise.resolve()
    createSignal({ ...opts, env: 'dev' }).destroy()
    expect(env.fetch).toHaveBeenCalledTimes(1)
    s.track('page_view')
    env.doc.visibilityState = 'hidden'
    env.fire('pagehide')
    env.fire('doc:visibilitychange')
    expect(env.fetch).toHaveBeenCalledTimes(1)
  })

  it('splits a large queue into bodies under 60 KB of bytes; only the first gets keepalive on hide', async () => {
    const env = browser()
    const s = createSignal(opts)
    const big = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, 'ไทย'.repeat(85)]))
    for (let i = 0; i < 19; i++) s.track('page_view', big)
    env.fire('pagehide')
    await Promise.resolve()
    const calls = env.fetch.mock.calls as [string, { body: string; keepalive: boolean }][]
    expect(calls.length).toBeGreaterThan(1)
    let total = 0
    calls.forEach(([, init], i) => {
      expect(new TextEncoder().encode(init.body).length).toBeLessThanOrEqual(60_000)
      expect(init.keepalive).toBe(i === 0)
      expectValidBatch(init.body)
      total += JSON.parse(init.body).events.length
    })
    expect(total).toBe(19)
  })

  it('a 503 is retried once with the same body, then dropped', async () => {
    jest.useFakeTimers()
    const env = browser({ status: 503 })
    const s = createSignal(opts)
    s.track('page_view')
    const done = s.flush()
    await jest.advanceTimersByTimeAsync(1500)
    await done
    expect(env.fetch).toHaveBeenCalledTimes(2)
    expect(bodyOf(env.fetch, 1)).toEqual(bodyOf(env.fetch, 0))
  })

  it('other errors are not retried; a network failure never rejects', async () => {
    const env = browser({ status: 500 })
    const s = createSignal(opts)
    s.track('page_view')
    await s.flush()
    expect(env.fetch).toHaveBeenCalledTimes(1)
    env.fetch.mockRejectedValueOnce(new TypeError('offline'))
    s.track('page_view')
    await expect(s.flush()).resolves.toBeUndefined()
  })

  it('aborts a hung request after 2 s', async () => {
    jest.useFakeTimers()
    const env = browser()
    let aborted = false
    env.fetch.mockImplementation(
      (_u: string, init: { signal: AbortSignal }) =>
        new Promise((_r, reject) =>
          init.signal.addEventListener('abort', () => {
            aborted = true
            reject(new Error('aborted'))
          }),
        ),
    )
    const s = createSignal(opts)
    s.track('page_view')
    const done = s.flush()
    await jest.advanceTimersByTimeAsync(2000)
    await expect(done).resolves.toBeUndefined()
    expect(aborted).toBe(true)
  })
})

describe('events', () => {
  it('exposure: rendered variant, once per flag, needs a subject', async () => {
    const env = browser()
    const s = createSignal({ ...opts, flags: { landing_hero_v2: { variant: 'b', value: 'b' } } })
    s.exposure('landing_hero_v2')
    s.identify('u_1')
    s.exposure('landing_hero_v2')
    s.exposure('landing_hero_v2')
    s.exposure('unknown_flag')
    s.exposure('other', 'control')
    await s.flush()
    const body = bodyOf(env.fetch)
    expectValidBatch(body)
    expect(body.events.map((e: { props: unknown }) => e.props)).toEqual([
      { experiment: 'landing_hero_v2', variant: 'b' },
      { experiment: 'other', variant: 'control' },
    ])
    expect(body.events[0].name).toBe('$exposure')
  })

  it('drops invalid names and invalid user ids', async () => {
    const env = browser()
    const s = createSignal({ ...opts, userId: 'x'.repeat(129) })
    s.track('Bad Name')
    s.track(undefined as unknown as string)
    s.track(null as unknown as string)
    s.track('a')
    s.track('ok_event')
    s.identify('')
    s.pageView()
    s.pageView(null)
    s.track('odd_path', null as unknown as Record<string, unknown>, 42 as unknown as string)
    await s.flush()
    const body = bodyOf(env.fetch)
    expectValidBatch(body)
    expect(body.events.map((e: { name: string }) => e.name)).toEqual(['ok_event', 'page_view', 'page_view', 'odd_path'])
    expect(body.events.every((e: { path?: string; props?: unknown }) => !e.path && !e.props)).toBe(true)
    expect(body.events.every((e: { subject?: unknown }) => !e.subject)).toBe(true)
  })

  it('scrubs PII from props before they leave the browser', async () => {
    const env = browser()
    const s = createSignal(opts)
    s.track('form_submit', {
      email: 'a@b.co',
      user_email: 'a@b.co',
      note: 'mail jane@x.com or call 0812345678 / +66812345678',
      nested: { a: 1 },
      list: [1],
      n: 1,
      nan: NaN,
      ok: true,
      none: null,
      long: 'y'.repeat(300),
    })
    await s.flush()
    const body = bodyOf(env.fetch)
    expectValidBatch(body)
    expect(body.events[0].props).toEqual({
      note: 'mail [redacted] or call [redacted] / [redacted]',
      n: 1,
      ok: true,
      none: null,
      long: 'y'.repeat(256),
    })
  })
})

describe('helpers', () => {
  it('scrub keeps at most 20 props and drops PII-looking keys', () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]))
    expect(Object.keys(scrub(many))).toHaveLength(20)
    expect(scrub({ 'jane@x.com': 1, token_count_x: 2, secretary: 3 })).toEqual({ secretary: 3 })
    expect(scrub()).toEqual({})
  })

  it('cleanPath strips host, query, fragment and PII', () => {
    expect(cleanPath('https://app.example.com/a/b?q=1#h')).toBe('/a/b')
    expect(cleanPath('//cdn.example.com')).toBe('/')
    expect(cleanPath('/u/jane@x.com/edit')).toBe('/u/[redacted]/edit')
  })

  it('readUtm sanitizes and caps', () => {
    expect(readUtm('?utm_source=%20fb%0A&utm_term=' + 'z'.repeat(300))).toEqual({ source: 'fb', term: 'z'.repeat(256) })
    expect(readUtm('?utm_source=%20')).toBeUndefined()
  })

  it('uuidv7 is RFC 9562 v7 and time-ordered', () => {
    const a = uuidv7(1_700_000_000_000)
    const b = uuidv7(1_700_000_000_001)
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(a.slice(0, 13) < b.slice(0, 13)).toBe(true)
    expect(parseInt(a.replace(/-/g, '').slice(0, 12), 16)).toBe(1_700_000_000_000)
  })
})

describe('review fixes', () => {
  it('skips the 503 retry when consent changed in between', async () => {
    jest.useFakeTimers()
    const env = browser({ status: 503 })
    const s = createSignal({ ...opts, consent: 'granted' })
    s.track('page_view')
    const done = s.flush()
    s.setConsent('denied')
    await jest.advanceTimersByTimeAsync(1500)
    await done
    expect(env.fetch).toHaveBeenCalledTimes(1)
  })

  it('warns once on a 4xx (misconfiguration), not on 429, and once on a non-prod env', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const env = browser({ status: 403 })
    const s = createSignal(opts)
    s.track('page_view')
    await s.flush()
    s.track('page_view')
    await s.flush()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('403')
    env.fetch.mockResolvedValue({ status: 429, ok: false })
    s.track('page_view')
    await s.flush()
    createSignal({ ...opts, env: 'staging' })
    createSignal({ ...opts, env: 'staging' })
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('redacts PII in landing UTM values', () => {
    expect(readUtm('?utm_content=jane%40example.com&utm_source=mail')).toEqual({
      content: '[redacted]',
      source: 'mail',
    })
  })

  it('redacts IPv6 and IPv4 like the service', () => {
    expect(scrub({ a: 'from 2001:db8::1 and 10.0.0.1' })).toEqual({ a: 'from [redacted] and [redacted]' })
  })

  it('drops keys longer than 64 chars', () => {
    expect(scrub({ ['k'.repeat(65)]: 1, ok: 2 })).toEqual({ ok: 2 })
  })

  it('stays fast on hostile long strings (no regex blow-up)', () => {
    const t = Date.now()
    scrub({ q: 'a@' + 'a.'.repeat(32_000), r: 'a'.repeat(64_000) })
    cleanPath('/' + 'a@a.'.repeat(20_000))
    expect(Date.now() - t).toBeLessThan(200)
  })
})
