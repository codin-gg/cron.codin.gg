import assert from 'node:assert/strict'
import test from 'node:test'
import { createEmptyState, hydrateLiveState, normalizeHydratedState } from '../src/state.js'

test('normalizeHydratedState validates schemaVersion and fills defaults', () => {
  assert.throws(() => normalizeHydratedState(null), /JSON object/)
  assert.throws(() => normalizeHydratedState({ schemaVersion: 99 }), /Unsupported hydrated state schemaVersion/)

  const norm = normalizeHydratedState({
    schemaVersion: 1,
    schedules: { a: { lastOutcome: 'dispatched' } }
  }, '2026-12-14T12:00:00Z')
  assert.equal(norm.updatedAt, '2026-12-14T12:00:00Z')
  assert.deepEqual(norm.etags, { yaml: {}, runs: {} })
  assert.deepEqual(norm.incidents, [])
})

test('hydrateLiveState appends cache-buster, handles 404 cold start, retries transient 5xx, and fails closed', async () => {
  const now = Temporal.Instant.from('2026-12-14T12:00:00Z')

  // 1. HTTP 404 -> valid bootstrap cold start even with ALLOW_COLD_START=0
  let seenUrl = null
  let seenHeaders = null
  const cold404 = await hydrateLiveState({
    nowInstant: now,
    allowColdStart: false,
    fetchImpl: async (url, init) => {
      seenUrl = url
      seenHeaders = init.headers
      return { status: 404 }
    }
  })
  assert.equal(cold404.coldStart, true)
  assert.equal(cold404.reason, 'http_404')
  assert.match(seenUrl, /\?cb=1797249600000$/)
  assert.match(seenHeaders['cache-control'], /no-cache/)

  // 2. Transient 503 retries once and succeeds on 200
  let attempts = 0
  const sample = createEmptyState(now)
  sample.etags.yaml['k1'] = '"etag-1"'
  const hydrated = await hydrateLiveState({
    nowInstant: now,
    sleepFn: async () => {},
    fetchImpl: async () => {
      attempts++
      if (attempts === 1) return { status: 503 }
      return { status: 200, async json () { return sample } }
    }
  })
  assert.equal(attempts, 2)
  assert.equal(hydrated.coldStart, false)
  assert.equal(hydrated.state.etags.yaml.k1, '"etag-1"')

  // 3. Persistent 502 fails closed when allowColdStart is false
  await assert.rejects(
    () => hydrateLiveState({
      nowInstant: now,
      allowColdStart: false,
      sleepFn: async () => {},
      fetchImpl: async () => ({ status: 502 })
    }),
    /HTTP 502/
  )

  // 4. Corrupt JSON fails closed when allowColdStart is false
  await assert.rejects(
    () => hydrateLiveState({
      nowInstant: now,
      allowColdStart: false,
      fetchImpl: async () => ({
        status: 200,
        async json () { throw new Error('Unexpected token') }
      })
    }),
    /Corrupt live state JSON/
  )

  // 5. Network failure retries once and honours ALLOW_COLD_START=1 override
  let netCalls = 0
  const fallback = await hydrateLiveState({
    nowInstant: now,
    env: { ALLOW_COLD_START: '1' },
    sleepFn: async () => {},
    fetchImpl: async () => {
      netCalls++
      throw new Error('DNS ENOTFOUND')
    }
  })
  assert.equal(netCalls, 2)
  assert.equal(fallback.coldStart, true)
  assert.equal(fallback.reason, 'allow_cold_start_override')
})
