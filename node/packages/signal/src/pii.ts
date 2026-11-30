// Best-effort mirror of joy-signal ingest/pii.rs; the service stays the authoritative gate.
const PII_KEY =
  /^(email|e_mail|phone|tel|name|first_name|last_name|address|password|passwd|token|secret|ssn|card|iban|ip|ua|user_agent|useragent)$|(^|_)(ip|email|e_mail|phone|passw[a-z]*|token|secret)(_|$)/i
const PII_VALUE =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}|\+[1-9][0-9]{7,14}|\b0[689][0-9][- ]?[0-9]{3}[- ]?[0-9]{4}\b|\b(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){3}\b/g

export type Props = Record<string, string | number | boolean | null>

const redact = (s: string) => s.replace(PII_VALUE, '[redacted]')

/** Flat props only: PII keys dropped, PII-looking strings redacted, values capped at 256 chars, at most 20 keys. */
export function scrub(props: Record<string, unknown> = {}): Props {
  const out: Props = {}
  let n = 0
  for (const [k, v] of Object.entries(props)) {
    if (n >= 20 || PII_KEY.test(k) || redact(k) !== k) continue
    if (typeof v === 'string') out[k.slice(0, 64)] = redact(v).slice(0, 256)
    else if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)))
      out[k.slice(0, 64)] = v
    else continue
    n++
  }
  return out
}

/** A route path: no scheme/host, no query, no fragment, PII redacted, at most 512 chars. */
export function cleanPath(path: string): string {
  let p = path.split(/[?#]/)[0]
  const m = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/[^/]*/.exec(p)
  if (m) p = p.slice(m[0].length) || '/'
  return redact(p).slice(0, 512)
}
