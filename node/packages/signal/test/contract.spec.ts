import { buildSync } from 'esbuild'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import openapi from './fixtures/openapi.json'
import eventSchema from './fixtures/event.schema.json'

describe('vendored contract', () => {
  it('the OpenAPI document carries the two client endpoints', () => {
    expect(Object.keys(openapi.paths)).toEqual(expect.arrayContaining(['/v1/events', '/v1/flags/{app}']))
  })

  it('the batch limit the lib relies on (20 queued <= 100 per batch) holds', () => {
    expect(eventSchema.properties.events.maxItems).toBeGreaterThanOrEqual(20)
  })
})

describe('bundle budget (spec §4.2)', () => {
  const gz = (entry: string) => {
    const out = buildSync({
      entryPoints: [join(__dirname, '..', 'src', entry)],
      bundle: true,
      minify: true,
      format: 'esm',
      write: false,
      target: 'es2020',
    })
    return gzipSync(out.outputFiles[0].contents).length
  }

  it('core is <= 3 KB gzipped, with no runtime dependencies', () => {
    const size = gz('index.ts')
    console.log(`core bundle: ${size} B gzipped`)
    expect(size).toBeLessThanOrEqual(3072)
    expect(require('../package.json').dependencies).toBeUndefined()
  })
})
