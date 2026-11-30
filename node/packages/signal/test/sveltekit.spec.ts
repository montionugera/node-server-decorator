import { createHmac } from 'node:crypto'
import {
  createConsentStore,
  fetchFlags,
  readStoredConsent,
  serverTrack,
  signalHandle,
  signJwt,
  type ConsentState,
} from '../src/sveltekit'
import { bodyOf, expectValidBatch, expectValidFlags, restore, stub } from './helpers'

const flagOpts = {
  app: 'quant-fe',
  endpoint: 'http://signal.example.test/',
  publicKey: 'pk_test',
  defaults: { landing_hero_v2: 'control', pricing_copy: 'a' },
}
const DEFAULTS = {
  landing_hero_v2: { variant: 'control', value: 'control' },
  pricing_copy: { variant: 'a', value: 'a' },
}

const respond = (body: unknown, status = 200) =>
  jest.fn(async () => ({ ok: status < 300, status, json: async () => body }))

afterEach(() => {
  jest.useRealTimers()
  restore()
})

describe('signalHandle / fetchFlags (SSR flags)', () => {
  it('puts the service flags on locals.flags, over the defaults', async () => {
    const body = {
      app: 'quant-fe',
      rules_version: 'a1b2c3',
      ttl: 60,
      flags: { landing_hero_v2: { variant: 'b', value: 'b' } },
    }
    expectValidFlags(body)
    const fetch = respond(body)
    stub('fetch', fetch)
    const handle = signalHandle<{ locals: Record<string, unknown>; uid: string }>({
      ...flagOpts,
      subject: (e) => ({ id: e.uid, kind: 'user' }),
    })
    const event = { locals: {} as Record<string, unknown>, uid: 'u_123' }
    const resolve = jest.fn(async () => new Response('ok'))
    await handle({ event, resolve })
    expect(event.locals.flags).toEqual({ ...DEFAULTS, landing_hero_v2: { variant: 'b', value: 'b' } })
    expect(resolve).toHaveBeenCalledWith(event)
    const [url, init] = fetch.mock.calls[0] as unknown as [string, { headers: Record<string, string> }]
    expect(url).toBe('http://signal.example.test/v1/flags?app=quant-fe&subject=u_123&subject_kind=user')
    expect(init.headers['x-signal-key']).toBe('pk_test')
  })

  it('accepts the body the service sends today (no `app`) and fills a missing value', async () => {
    stub(
      'fetch',
      respond({ rules_version: 'v', ttl: 60, flags: { pricing_copy: { variant: 'c' }, junk: { variant: 1 } } }),
    )
    expect(await fetchFlags(flagOpts)).toEqual({ ...DEFAULTS, pricing_copy: { variant: 'c', value: 'c' } })
  })

  it('no subject, a throwing subject() or an invalid id evaluates as `none`', async () => {
    const fetch = respond({ flags: {} })
    stub('fetch', fetch)
    const ev = () => ({ locals: {} as Record<string, unknown> })
    await signalHandle(flagOpts)({ event: ev(), resolve: async () => new Response() })
    await signalHandle({
      ...flagOpts,
      subject: () => {
        throw new Error('x')
      },
    })({ event: ev(), resolve: async () => new Response() })
    await signalHandle({ ...flagOpts, subject: () => ({ id: '', kind: 'anon' }) })({
      event: ev(),
      resolve: async () => new Response(),
    })
    for (const [url] of fetch.mock.calls as unknown as [string][]) expect(url).toContain('subject=&subject_kind=none')
  })

  it.each([
    ['a non-2xx answer', respond({}, 503)],
    ['a flags array', respond({ flags: [] })],
    ['a null body', respond(null)],
    [
      'a bad JSON body',
      jest.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('x')
        },
      })),
    ],
    [
      'a network error',
      jest.fn(async () => {
        throw new TypeError('down')
      }),
    ],
  ])('falls back to the defaults on %s', async (_n, fetch) => {
    stub('fetch', fetch)
    expect(await fetchFlags(flagOpts, { id: 'u_1', kind: 'user' })).toEqual(DEFAULTS)
  })

  it('gives up after 80 ms and renders the defaults', async () => {
    jest.useFakeTimers()
    stub(
      'fetch',
      jest.fn(
        (_u: string, init: { signal: AbortSignal }) =>
          new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('abort')))),
      ),
    )
    const p = fetchFlags(flagOpts)
    await jest.advanceTimersByTimeAsync(80)
    expect(await p).toEqual(DEFAULTS)
  })

  it('an empty endpoint (kill switch) never calls the service', async () => {
    const fetch = respond({})
    stub('fetch', fetch)
    expect(await fetchFlags({ ...flagOpts, endpoint: '' })).toEqual(DEFAULTS)
    expect(await fetchFlags({ app: 'x', publicKey: 'k' })).toEqual({})
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('serverTrack', () => {
  const SECRET = 'test-only-secret'
  const verify = (token: string) => {
    const [h, p, sig] = token.split('.')
    const want = createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')
    expect(sig).toBe(want)
    return {
      header: JSON.parse(Buffer.from(h, 'base64url').toString()),
      claims: JSON.parse(Buffer.from(p, 'base64url').toString()),
    }
  }

  it('sends a schema-valid server event with an HS256 bearer token', async () => {
    const fetch = respond({}, 202)
    stub('fetch', fetch)
    const track = serverTrack({ app: 'quant-fe', endpoint: 'http://signal.example.test', secret: SECRET })
    await track('first_backtest_submitted', {
      userId: 'u_1',
      props: { email: 'a@b.co', plan: 'pro' },
      path: '/backtests/9?x=1',
      occurredAt: new Date('2026-12-01T10:00:00Z'),
    })
    const [url, init] = fetch.mock.calls[0] as unknown as [string, { headers: Record<string, string> }]
    expect(url).toBe('http://signal.example.test/v1/events')
    const { header, claims } = verify(init.headers.authorization.replace(/^Bearer /, ''))
    expect(header).toEqual({ alg: 'HS256', typ: 'JWT' })
    expect(claims).toMatchObject({ iss: 'quant-fe', aud: 'joy-signal' })
    expect(claims.exp - claims.iat).toBe(300)
    const body = bodyOf(fetch as unknown as jest.Mock)
    expectValidBatch(body)
    expect(body.events[0]).toMatchObject({
      name: 'first_backtest_submitted',
      subject: { user_id: 'u_1' },
      path: '/backtests/9',
      props: { plan: 'pro' },
      occurred_at: '2026-12-01T10:00:00.000Z',
    })
  })

  it('signJwt handles non-ASCII-safe base64url characters', async () => {
    const t = await signJwt(SECRET, { iss: '??>>', n: 'ÿÿÿ' })
    expect(t).not.toMatch(/[+/=]/)
    verify(t)
  })

  it('is a no-op without endpoint or secret, and for bad names or user ids', async () => {
    const fetch = respond({}, 202)
    stub('fetch', fetch)
    await serverTrack({ app: 'quant-fe', endpoint: '', secret: SECRET })('user_created', { userId: 'u_1' })
    await serverTrack({ app: 'quant-fe', endpoint: 'http://x.test', secret: '' })('user_created', { userId: 'u_1' })
    const track = serverTrack({ app: 'quant-fe', endpoint: 'http://x.test', secret: SECRET })
    await track('Bad', { userId: 'u_1' })
    await track('user_created', { userId: '' })
    await track(undefined as unknown as string, { userId: 'u_1' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('never rejects, even when the network or crypto fails', async () => {
    stub(
      'fetch',
      jest.fn(async () => {
        throw new TypeError('down')
      }),
    )
    const track = serverTrack({ app: 'quant-fe', endpoint: 'http://x.test', secret: SECRET })
    await expect(track('user_created', { userId: 'u_1' })).resolves.toBeUndefined()
    stub('crypto', {
      getRandomValues: () => {
        throw new Error('no crypto')
      },
    })
    await expect(track('user_created', { userId: 'u_1' })).resolves.toBeUndefined()
  })
})

describe('consent store', () => {
  const storage = new Map<string, string>()
  let listeners: Array<(e: { key: string | null }) => void>
  beforeEach(() => {
    storage.clear()
    listeners = []
    stub('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    })
    stub('navigator', {})
    stub('window', {
      addEventListener: (_t: string, f: (e: { key: string | null }) => void) => listeners.push(f),
      removeEventListener: (_t: string, f: unknown) => (listeners = listeners.filter((l) => l !== f)),
    })
  })

  it('starts closed and unknown (SSR safe), then sync() opens the banner', () => {
    const c = createConsentStore()
    const seen: ConsentState[] = []
    const off = c.subscribe((s) => seen.push(s))
    expect(seen[0]).toEqual({ choice: 'unknown', bannerOpen: false, focusOnOpen: false })
    c.sync()
    expect(c.get()).toMatchObject({ choice: 'unknown', bannerOpen: true })
    off()
    c.accept()
    expect(seen).toHaveLength(2)
  })

  it('accept/reject persist under analytics-consent', () => {
    const c = createConsentStore()
    c.sync()
    c.accept()
    expect(c.get()).toMatchObject({ choice: 'granted', bannerOpen: false })
    expect(storage.get('analytics-consent')).toBe('granted')
    c.reject()
    expect(c.get().choice).toBe('denied')
    expect(storage.get('analytics-consent')).toBe('denied')
  })

  it('accept with blocked storage reads as denied', () => {
    const c = createConsentStore()
    stub('localStorage', {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    })
    c.accept()
    expect(c.get().choice).toBe('denied')
    c.reject()
    expect(c.get().choice).toBe('denied')
  })

  it.each([
    ['a stored grant', () => storage.set('analytics-consent', 'granted'), 'granted'],
    ['legacy rum_optout', () => storage.set('rum_optout', '1'), 'denied'],
    ['Global Privacy Control', () => stub('navigator', { globalPrivacyControl: true }), 'denied'],
    ['no choice', () => {}, 'unknown'],
    [
      'blocked storage',
      () =>
        stub('localStorage', {
          getItem: () => {
            throw new Error('blocked')
          },
        }),
      'denied',
    ],
  ])('readStoredConsent: %s', (_n, setup, want) => {
    setup()
    expect(readStoredConsent()).toBe(want)
  })

  it('reopen only when analytics is available; follows other tabs; destroy detaches', () => {
    const c = createConsentStore()
    c.sync(false)
    expect(c.get().bannerOpen).toBe(false)
    c.reopen()
    expect(c.get().bannerOpen).toBe(false)
    c.sync(true)
    c.reject()
    c.reopen()
    expect(c.get()).toMatchObject({ bannerOpen: true, focusOnOpen: true, choice: 'denied' })
    expect(listeners).toHaveLength(1)
    storage.set('analytics-consent', 'granted')
    listeners[0]({ key: 'other' })
    expect(c.get().choice).toBe('denied')
    listeners[0]({ key: 'analytics-consent' })
    expect(c.get().choice).toBe('granted')
    c.destroy()
    c.destroy()
    expect(listeners).toHaveLength(0)
  })

  it('sync is a no-op on the server', () => {
    restore()
    const c = createConsentStore()
    c.sync()
    expect(c.get().bannerOpen).toBe(false)
  })
})

describe('review fixes: failures are visible once', () => {
  // warnOnce state is module-wide, so each case loads a fresh copy of the module.
  const fresh = async () => {
    let mod!: typeof import('../src/sveltekit')
    await jest.isolateModulesAsync(async () => {
      mod = await import('../src/sveltekit')
    })
    return mod
  }

  it('warns on a non-2xx and a throwing subject(), without echoing the error text', async () => {
    const m = await fresh()
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    stub('fetch', respond({}, 418))
    await m.fetchFlags(flagOpts)
    await m.signalHandle({
      ...flagOpts,
      endpoint: '',
      subject: () => {
        throw new Error('boom-subject u_123')
      },
    })({ event: { locals: {} }, resolve: async () => new Response() })
    const msgs = warn.mock.calls.map((c) => String(c[0]))
    expect(msgs.some((m) => m.includes('418'))).toBe(true)
    expect(msgs.some((m) => m.includes('subject() threw'))).toBe(true)
    expect(msgs.join()).not.toContain('u_123')
    warn.mockRestore()
  })

  it('warns once when serverTrack cannot send', async () => {
    const m = await fresh()
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    stub('crypto', {
      getRandomValues: () => {
        throw new Error('no-crypto-here')
      },
      subtle: crypto.subtle,
    })
    const track = m.serverTrack({ app: 'quant-fe', endpoint: 'http://x.test', secret: 's' })
    await track('user_created', { userId: 'u_1' })
    await track('user_created', { userId: 'u_1' })
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('could not sign or send'))).toHaveLength(1)
    warn.mockRestore()
  })
})

it('serverTrack retries a 503 once', async () => {
  const rnd = jest.spyOn(Math, 'random').mockReturnValue(0)
  const fetch = respond({}, 503)
  stub('fetch', fetch)
  const p = serverTrack({ app: 'quant-fe', endpoint: 'http://x.test', secret: 's' })('user_created', { userId: 'u_1' })
  await p
  expect(fetch).toHaveBeenCalledTimes(2)
  rnd.mockRestore()
})
