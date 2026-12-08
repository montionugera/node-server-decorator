import { createGa4, sanitizeUtmValue, type Ga4Options } from '../src/ga4'

const ID = 'G-TEST123456'
const ORIGIN = 'https://app.example.com'

interface Env {
  cookies: string[]
  jar: string
  scripts: { src: string }[]
  win: Record<string, unknown> & {
    dataLayer?: IArguments[]
    gtag?: (...a: unknown[]) => void
  }
  loc: { origin: string; hostname: string; search: string; pathname: string }
  doc: { referrer: string; head: { appendChild: jest.Mock } }
}
let env: Env
const g = globalThis as Record<string, unknown>

const routes = new Set(['/', '/about', '/not-found'])
const base = (over: Partial<Ga4Options> = {}): Ga4Options => ({
  measurementId: ID,
  routeTemplate: (r) => (r && routes.has(r) ? r : null),
  ...over,
})
const dl = () => (env.win.dataLayer ?? []).map((a) => Array.from(a))
const events = () => dl().filter((a) => a[0] === 'event')

beforeEach(() => {
  const written: string[] = []
  const scripts: { src: string }[] = []
  env = {
    cookies: written,
    jar: '_ga=1; _ga_ABC=2; other=3; _ga=dup',
    scripts,
    win: {},
    loc: {
      origin: ORIGIN,
      hostname: 'app.example.com',
      search: '',
      pathname: '/about',
    },
    doc: {
      referrer: '',
      head: { appendChild: jest.fn((s: { src: string }) => scripts.push(s)) },
    },
  }
  const doc = {
    ...env.doc,
    createElement: () => ({ src: '', async: false }),
    get cookie() {
      return env.jar
    },
    set cookie(v: string) {
      written.push(v)
    },
  }
  Object.defineProperty(doc, 'referrer', { get: () => env.doc.referrer })
  g.window = env.win
  g.document = doc
  g.location = env.loc
})

afterEach(() => {
  delete g.window
  delete g.document
  delete g.location
})

describe('off / SSR', () => {
  it.each([undefined, null, '', 'UA-123', 'G-abc', 'G-TOOLONGTOOLONGX'])('is off for id %p', (id) => {
    const ga = createGa4(base({ measurementId: id as string }))
    expect(ga.enabled).toBe(false)
    ga.grant('/about')
    ga.pageView('/about')
    ga.track('x')
    ga.revoke()
    expect(env.win.dataLayer).toBeUndefined()
    expect(env.scripts).toHaveLength(0)
    expect(env.cookies).toHaveLength(0)
  })

  it('is a no-op without window', () => {
    delete g.window
    delete g.document
    delete g.location
    const ga = createGa4(base())
    expect(ga.enabled).toBe(true)
    expect(() => {
      ga.grant('/')
      ga.pageView('/')
      ga.track('x')
      ga.revoke()
    }).not.toThrow()
  })
})

describe('consent gate', () => {
  it('sends nothing before grant', () => {
    const ga = createGa4(base({ events: { ping: {} } }))
    ga.pageView('/about')
    ga.track('ping')
    expect(env.win.dataLayer).toBeUndefined()
    expect(env.scripts).toHaveLength(0)
  })

  it('grant injects one script, consent default denied then update granted, as Arguments objects', () => {
    const ga = createGa4(base())
    ga.grant('/about')
    ga.grant('/about')
    expect(env.scripts).toHaveLength(1)
    expect(env.scripts[0].src).toBe(`https://www.googletagmanager.com/gtag/js?id=${ID}`)
    const layer = env.win.dataLayer!
    expect(Object.prototype.toString.call(layer[0])).toBe('[object Arguments]')
    const d = dl()
    expect(d[0]).toEqual([
      'consent',
      'default',
      expect.objectContaining({
        analytics_storage: 'denied',
        ad_storage: 'denied',
      }),
    ])
    expect(d[1]).toEqual(['consent', 'update', { analytics_storage: 'granted' }])
    expect(d[3]).toEqual([
      'config',
      ID,
      {
        send_page_view: false,
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
        cookie_domain: 'app.example.com',
        page_location: `${ORIGIN}/about`,
        page_title: '/about',
        page_referrer: '',
      },
    ])
  })

  it('grant without a route falls back to the current pathname', () => {
    createGa4(base()).grant()
    expect(dl()[3][2]).toMatchObject({ page_location: `${ORIGIN}/about` })
  })

  it('does not load when the origin is not http(s)', () => {
    env.loc.origin = 'null'
    createGa4(base()).grant('/about')
    expect(env.scripts).toHaveLength(0)
    expect(env.win.dataLayer).toBeUndefined()
  })

  it('re-grant after revoke updates consent without a second script', () => {
    const ga = createGa4(base())
    ga.grant('/about')
    ga.revoke()
    ga.grant('/about')
    expect(env.scripts).toHaveLength(1)
    expect(env.win[`ga-disable-${ID}`]).toBeUndefined()
    const updates = dl().filter((a) => a[0] === 'consent' && a[1] === 'update')
    expect(updates.map((u) => u[2])).toEqual([
      { analytics_storage: 'granted' },
      { analytics_storage: 'denied' },
      { analytics_storage: 'granted' },
    ])
    ga.grant('/about')
    expect(dl().filter((a) => a[0] === 'consent' && a[1] === 'update')).toHaveLength(3)
  })

  it('revoke sets the disable flag before the consent update and expires _ga cookies', () => {
    const ga = createGa4(base({ cookieDomains: ['.example.com'] }))
    ga.grant('/about')
    let flagAtUpdate: unknown
    const original = env.win.gtag!
    env.win.gtag = (...a: unknown[]) => {
      flagAtUpdate = env.win[`ga-disable-${ID}`]
      original(...a)
    }
    ga.revoke()
    expect(flagAtUpdate).toBe(true)
    expect(dl().at(-1)).toEqual(['consent', 'update', { analytics_storage: 'denied' }])
    const gaCookies = env.cookies.filter((c) => c.startsWith('_ga='))
    expect(gaCookies).toHaveLength(3)
    expect(gaCookies.some((c) => c.endsWith('domain=app.example.com'))).toBe(true)
    expect(gaCookies.some((c) => c.endsWith('domain=.example.com'))).toBe(true)
    expect(env.cookies.some((c) => c.startsWith('_ga_ABC='))).toBe(true)
    expect(env.cookies.some((c) => c.startsWith('other='))).toBe(false)
    ga.pageView('/about')
    expect(events()).toHaveLength(0)
  })

  it('revoke before load only sets the flag and expires cookies', () => {
    const ga = createGa4(base())
    ga.revoke()
    expect(env.win[`ga-disable-${ID}`]).toBe(true)
    expect(env.win.dataLayer).toBeUndefined()
  })

  it('survives cookie access throwing', () => {
    const ga = createGa4(base())
    Object.defineProperty(g.document, 'cookie', {
      get() {
        throw new Error('blocked')
      },
    })
    expect(() => ga.revoke()).not.toThrow()
  })
})

describe('page_view redaction', () => {
  const view = (ga: ReturnType<typeof createGa4>, r: string | null | undefined) => {
    ga.pageView(r)
    return events().at(-1)![2] as Record<string, string>
  }

  it('drops query and hash, keeps origin + template', () => {
    env.loc.search = '?email=a@b.com&token=secret'
    const ga = createGa4(base())
    ga.grant('/')
    expect(view(ga, '/about')).toEqual({
      page_location: `${ORIGIN}/about`,
      page_title: '/about',
      page_referrer: '',
    })
  })

  it.each(['/users/jane.doe@mail.com', '/orders/12345', null, undefined])(
    'maps unknown route %p to /not-found',
    (r) => {
      const ga = createGa4(base())
      ga.grant('/')
      expect(view(ga, r)).toMatchObject({
        page_location: `${ORIGIN}/not-found`,
        page_title: '/not-found',
      })
    },
  )

  it('maps a template that is not a clean path to /not-found', () => {
    const ga = createGa4(base({ routeTemplate: () => '/a?b=1' }))
    ga.grant('/')
    expect(view(ga, '/x').page_title).toBe('/not-found')
    const ga2 = createGa4(base({ routeTemplate: () => 5 as unknown as string }))
    ga2.grant('/')
    expect(view(ga2, '/x').page_title).toBe('/not-found')
  })

  it('reduces the referrer to its origin only', () => {
    env.doc.referrer = 'https://search.example.org/results?q=secret#frag'
    const ga = createGa4(base())
    ga.grant('/')
    expect(view(ga, '/about').page_referrer).toBe('https://search.example.org')
    expect(dl()[3][2]).toMatchObject({
      page_referrer: 'https://search.example.org',
    })
  })

  it.each(['not a url', 'javascript:alert(1)', 'ftp://x.example.org/a'])('drops referrer %p', (ref) => {
    env.doc.referrer = ref
    const ga = createGa4(base())
    ga.grant('/')
    expect(view(ga, '/about').page_referrer).toBe('')
  })

  it('appends allow-listed sanitized utm only with withUtm', () => {
    env.loc.search =
      '?utm_source=news&utm_medium=%07mail %20&utm_term=&email=a@b.com&utm_bogus=1&utm_campaign=a&utm_campaign=b'
    const off = createGa4(base())
    off.grant('/')
    expect(view(off, '/about').page_location).toBe(`${ORIGIN}/about`)

    const on = createGa4(base({ withUtm: true }))
    on.grant('/')
    const loc = view(on, '/about')
    expect(loc.page_location).toBe(`${ORIGIN}/about?utm_source=news&utm_medium=mail&utm_campaign=a`)
    expect(loc.page_title).toBe('/about')
  })

  it('adds no utm query when none are present', () => {
    env.loc.search = '?foo=1'
    const ga = createGa4(base({ withUtm: true }))
    ga.grant('/')
    expect(view(ga, '/about').page_location).toBe(`${ORIGIN}/about`)
  })

  it('sends nothing when the origin is invalid', () => {
    const ga = createGa4(base())
    ga.grant('/')
    env.loc.origin = 'null'
    ga.pageView('/about')
    expect(events()).toHaveLength(0)
  })
})

describe('sanitizeUtmValue', () => {
  it('strips control chars, trims, caps, rejects non-strings and blanks', () => {
    expect(sanitizeUtmValue('  a\u0000b\u007f  ')).toBe('ab')
    expect(sanitizeUtmValue('x'.repeat(300))).toHaveLength(200)
    expect(sanitizeUtmValue(`${'x'.repeat(199)}  y`)).toBe('x'.repeat(199))
    expect(sanitizeUtmValue('\u0001 ')).toBeNull()
    expect(sanitizeUtmValue(5)).toBeNull()
  })
})

describe('track', () => {
  const isStr = (v: unknown) => typeof v === 'string' && ['a', 'b'].includes(v)
  const isStatus = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 400 && v <= 599
  const opts = () => base({ events: { cta: { which: isStr }, err: { status: isStatus } } })

  it('drops unknown events, including prototype keys', () => {
    const ga = createGa4(opts())
    ga.grant('/')
    ga.track('nope', { which: 'a' })
    ga.track('toString')
    ga.track('constructor')
    expect(events()).toHaveLength(0)
  })

  it('drops events when no allow-list is configured', () => {
    const ga = createGa4(base())
    ga.grant('/')
    ga.track('cta', { which: 'a' })
    expect(events()).toHaveLength(0)
  })

  it('keeps only valid allow-listed params', () => {
    const ga = createGa4(opts())
    ga.grant('/')
    ga.track('cta', { which: 'a', email: 'a@b.com' })
    ga.track('cta', { which: 'zzz' })
    ga.track('cta')
    ga.track('err', { status: 404.5 })
    ga.track('err', { status: 503 })
    expect(events().map((e) => [e[1], e[2]])).toEqual([
      ['cta', { which: 'a' }],
      ['cta', {}],
      ['cta', {}],
      ['err', {}],
      ['err', { status: 503 }],
    ])
  })

  it('ignores inherited params', () => {
    const ga = createGa4(opts())
    ga.grant('/')
    ga.track('cta', Object.create({ which: 'a' }))
    expect(events()[0][2]).toEqual({})
  })
})

describe('review fixes', () => {
  it('a throwing routeTemplate maps to /not-found instead of throwing', () => {
    const ga = createGa4(
      base({
        routeTemplate: () => {
          throw new Error('x')
        },
      }),
    )
    expect(() => ga.grant('/')).not.toThrow()
    ga.pageView('/x')
    expect((events().at(-1)![2] as Record<string, string>).page_title).toBe('/not-found')
  })

  it('a throwing or non-boolean validator drops the param', () => {
    const ga = createGa4(
      base({
        events: {
          cta: {
            a: () => {
              throw new Error('x')
            },
            b: () => 1 as unknown as boolean,
            c: () => true,
          },
        },
      }),
    )
    ga.grant('/')
    expect(() => ga.track('cta', { a: 1, b: 2, c: 3 })).not.toThrow()
    expect(events().at(-1)![2]).toEqual({ c: 3 })
    expect(() => ga.track('cta', null as unknown as Record<string, unknown>)).not.toThrow()
    expect(events().at(-1)![2]).toEqual({})
  })

  it('UTM values that carry PII never reach page_location', () => {
    expect(sanitizeUtmValue('jane@example.com')).toBeNull()
    expect(sanitizeUtmValue('call +66812345678')).toBeNull()
    expect(sanitizeUtmValue('spring_sale')).toBe('spring_sale')
  })
})
