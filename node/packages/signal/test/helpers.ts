import Ajv2020 from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import eventSchema from './fixtures/event.schema.json'
import flagsSchema from './fixtures/flags.response.schema.json'

const ajv = new Ajv2020({ allErrors: true, strict: false })
addFormats(ajv)
const eventValidator = ajv.compile(eventSchema)
const flagsValidator = ajv.compile(flagsSchema)

export function expectValidBatch(body: unknown): void {
  const ok = eventValidator(typeof body === 'string' ? JSON.parse(body) : body)
  expect(eventValidator.errors ?? []).toEqual([])
  expect(ok).toBe(true)
}

export function expectValidFlags(body: unknown): void {
  const ok = flagsValidator(body)
  expect(flagsValidator.errors ?? []).toEqual([])
  expect(ok).toBe(true)
}

const g = globalThis as Record<string, unknown>
const saved = new Map<string, PropertyDescriptor | undefined>()

export function stub(name: string, value: unknown): void {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}

export function restore(): void {
  for (const [name, d] of saved) {
    if (d) Object.defineProperty(globalThis, name, d)
    else delete g[name]
  }
  saved.clear()
}

export interface Browser {
  fire(type: string): void
  storage: Map<string, string>
  fetch: jest.Mock
  sendBeacon: jest.Mock
  doc: { visibilityState: string }
}

export function browser(opts: { host?: string; search?: string; webdriver?: boolean; status?: number } = {}): Browser {
  const listeners = new Map<string, Array<() => void>>()
  const on = (t: string, f: () => void) => listeners.set(t, [...(listeners.get(t) ?? []), f])
  const off = (t: string, f: () => void) =>
    listeners.set(
      t,
      (listeners.get(t) ?? []).filter((x) => x !== f),
    )
  const storage = new Map<string, string>()
  const doc = {
    visibilityState: 'visible',
    addEventListener: (t: string, f: () => void) => on(`doc:${t}`, f),
    removeEventListener: (t: string, f: () => void) => off(`doc:${t}`, f),
  }
  const sendBeacon = jest.fn(() => true)
  const fetch = jest.fn(async () => ({ status: opts.status ?? 202, ok: true }))
  stub('location', { hostname: opts.host ?? 'app.example.com', pathname: '/strategies/42', search: opts.search ?? '' })
  stub('navigator', { webdriver: opts.webdriver ?? false, sendBeacon })
  stub('document', doc)
  stub('addEventListener', on)
  stub('removeEventListener', off)
  stub('fetch', fetch)
  stub('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  })
  return {
    fire: (t) => (listeners.get(t) ?? []).forEach((f) => f()),
    storage,
    fetch,
    sendBeacon,
    doc,
  }
}

export const bodyOf = (m: jest.Mock, i = 0) => JSON.parse((m.mock.calls[i] as [string, { body: string }])[1].body)
