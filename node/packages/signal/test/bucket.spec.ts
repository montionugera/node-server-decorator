import golden from './fixtures/bucketing.golden.json'
import { assign, bucket, xxh64, type FlagRule, type SubjectKind } from '../src/bucket'

const flags = new Map<string, FlagRule>(golden.flags.map((f) => [f.key, f]))

describe('bucketing golden vectors (contracts/v1/bucketing.golden.json)', () => {
  it('has the vectors the contract promises (>= 50)', () => {
    expect(golden.vectors.length).toBeGreaterThanOrEqual(50)
  })

  it.each(golden.vectors.map((v) => [`${v.flag} ${JSON.stringify(v.subject)} ${v.subject_kind}`, v]))(
    '%s',
    (_name, v) => {
      expect(bucket(v.subject, v.flag)).toBe(v.bucket)
      expect(assign(flags.get(v.flag)!, v.subject, v.subject_kind as SubjectKind)).toBe(v.variant)
    },
  )

  it(`matches every vector`, () => {
    const matched = golden.vectors.filter(
      (v) =>
        bucket(v.subject, v.flag) === v.bucket &&
        assign(flags.get(v.flag)!, v.subject, v.subject_kind as SubjectKind) === v.variant,
    ).length
    console.log(`golden parity: ${matched}/${golden.vectors.length}`)
    expect(matched).toBe(golden.vectors.length)
  })
})

describe('xxh64 reference values', () => {
  const enc = (s: string) => new TextEncoder().encode(s)
  it.each([
    ['', 0xef46db3751d8e999n],
    ['a', 0xd24ec4f1a98c6e5bn],
    ['abc', 0x44bc2cf5ad770999n],
    ['Nobody inspects the spammish repetition', 0xfbcea83c8a378bf1n],
  ])('xxh64(%j)', (s, want) => {
    expect(xxh64(enc(s))).toBe(want)
  })

  it('separator keeps ("ab","c") and ("a","bc") apart', () => {
    expect(bucket('ab', 'c')).not.toBe(bucket('a', 'bc'))
  })

  it('falls back to the default when weights do not reach the bucket', () => {
    const f: FlagRule = { key: 'k', default: 'd', rollout: 10000, variants: [{ key: 'x', weight: 0 }] }
    expect(assign(f, 'u_1', 'user')).toBe('d')
  })
})
