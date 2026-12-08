export type SubjectKind = 'user' | 'anon' | 'none'

export interface Variant {
  key: string
  weight: number
}

export interface FlagRule {
  key: string
  default: string
  rollout: number
  variants: Variant[]
}

const M = (1n << 64n) - 1n
const P1 = 0x9e3779b185ebca87n
const P2 = 0xc2b2ae3d27d4eb4fn
const P3 = 0x165667b19e3779f9n
const P4 = 0x85ebca77c2b2ae63n
const P5 = 0x27d4eb2f165667c5n

const rotl = (x: bigint, r: bigint) => ((x << r) | (x >> (64n - r))) & M
const round = (acc: bigint, lane: bigint) => (rotl((acc + lane * P2) & M, 31n) * P1) & M
const merge = (h: bigint, v: bigint) => ((h ^ round(0n, v)) * P1 + P4) & M

function read(b: Uint8Array, at: number, n: number): bigint {
  let v = 0n
  for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[at + i])
  return v
}

/** XXH64 of `bytes` with the given seed, as an unsigned 64-bit bigint. */
export function xxh64(bytes: Uint8Array, seed = 0n): bigint {
  const len = bytes.length
  let p = 0
  let h: bigint
  if (len >= 32) {
    const v = [(seed + P1 + P2) & M, (seed + P2) & M, seed & M, (seed - P1) & M]
    for (; p + 32 <= len; p += 32) for (let i = 0; i < 4; i++) v[i] = round(v[i], read(bytes, p + i * 8, 8))
    h = (rotl(v[0], 1n) + rotl(v[1], 7n) + rotl(v[2], 12n) + rotl(v[3], 18n)) & M
    for (const lane of v) h = merge(h, lane)
  } else {
    h = (seed + P5) & M
  }
  h = (h + BigInt(len)) & M
  for (; p + 8 <= len; p += 8) h = (rotl(h ^ round(0n, read(bytes, p, 8)), 27n) * P1 + P4) & M
  if (p + 4 <= len) {
    h = (rotl(h ^ ((read(bytes, p, 4) * P1) & M), 23n) * P2 + P3) & M
    p += 4
  }
  for (; p < len; p++) h = (rotl(h ^ ((BigInt(bytes[p]) * P5) & M), 11n) * P1) & M
  h = ((h ^ (h >> 33n)) * P2) & M
  h = ((h ^ (h >> 29n)) * P3) & M
  return h ^ (h >> 32n)
}

/** `xxh64(utf8(subject + ":" + flag), seed 0) % 10000`, the service's bucket (spec §3.2). */
export function bucket(subject: string, flag: string): number {
  return Number(xxh64(new TextEncoder().encode(`${subject}:${flag}`)) % 10000n)
}

/** The variant the service assigns; `none` or an empty subject always gets the default. */
export function assign(flag: FlagRule, subject: string, kind: SubjectKind): string {
  if (kind === 'none' || subject === '') return flag.default
  const b = bucket(subject, flag.key)
  if (b >= flag.rollout) return flag.default
  let cumulative = 0
  for (const v of flag.variants) {
    cumulative += v.weight
    if (cumulative > b) return v.key
  }
  return flag.default
}
