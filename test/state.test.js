import assert from 'node:assert/strict'
import test from 'node:test'
import { createEmptyState, detectUnbootstrappedPages, hydrateLiveState, normalizeHydratedState } from '../src/state.js'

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
  sample.etags.yaml.k1 = '"etag-1"'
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
      env: {},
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
      env: {},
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
      const err = new TypeError('fetch failed')
      err.cause = { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND cron.codin.gg' }
      throw err
    }
  })
  assert.equal(netCalls, 2)
  assert.equal(fallback.coldStart, true)
  assert.equal(fallback.reason, 'allow_cold_start_override')
  assert.match(fallback.warning, /ENOTFOUND/)
})

test('hydrateLiveState auto-detects first-deploy cold start and pending custom-domain TLS, then fails closed once live', async () => {
  const now = Temporal.Instant.from('2026-12-14T12:00:00Z')

  assert.equal(await detectUnbootstrappedPages({ githubRepository: '' }), null)

  // Case A: First-ever push (0 github-pages deployments) -> automatic cold start!
  const firstPush = await hydrateLiveState({
    nowInstant: now,
    allowColdStart: false,
    env: {
      GITHUB_REPOSITORY: 'codin-gg/cron.codin.gg',
      GITHUB_TOKEN: 'ghs_actions_tok'
    },
    sleepFn: async () => {},
    fetchImpl: async url => {
      if (url.startsWith('https://cron.codin.gg/')) {
        const err = new TypeError('fetch failed')
        err.cause = { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }
        throw err
      }
      if (url.includes('/deployments?environment=github-pages')) {
        return { status: 200, async json () { return [] } }
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
  })
  assert.equal(firstPush.coldStart, true)
  assert.equal(firstPush.reason, 'no_pages_deployments_yet')

  // Case B: First deployment exists, but Let's Encrypt TLS cert is still pending approval -> automatic cold start!
  const pendingTls = await hydrateLiveState({
    nowInstant: now,
    allowColdStart: false,
    env: {
      GITHUB_REPOSITORY: 'codin-gg/cron.codin.gg',
      GITHUB_TOKEN: 'ghs_actions_tok'
    },
    sleepFn: async () => {},
    fetchImpl: async url => {
      if (url.startsWith('https://cron.codin.gg/')) {
        throw new TypeError('fetch failed')
      }
      if (url.includes('/deployments?environment=github-pages')) {
        return { status: 200, async json () { return [{ id: 1 }] } }
      }
      if (url.endsWith('/repos/codin-gg/cron.codin.gg/pages')) {
        return {
          status: 200,
          async json () {
            return {
              cname: 'cron.codin.gg',
              https_certificate: { state: 'pending' }
            }
          }
        }
      }
      if (url.startsWith('https://codin-gg.github.io/')) {
        return { status: 301 }
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
  })
  assert.equal(pendingTls.coldStart, true)
  assert.equal(pendingTls.reason, 'pages_tls_provisioning')

  // Case B2: Custom domain not yet entered in repo Settings (cname: null), hydrates real state from github.io!
  const sampleLiveState = createEmptyState(now)
  sampleLiveState.etags.yaml.k1 = '"from-gh-io"'
  const ghIoFallback = await hydrateLiveState({
    nowInstant: now,
    allowColdStart: false,
    env: {
      GITHUB_REPOSITORY: 'codin-gg/cron.codin.gg',
      GITHUB_TOKEN: 'ghs_actions_tok'
    },
    sleepFn: async () => {},
    fetchImpl: async url => {
      if (url.startsWith('https://cron.codin.gg/')) {
        const err = new TypeError('fetch failed')
        err.cause = { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }
        throw err
      }
      if (url.includes('/deployments?environment=github-pages')) {
        return { status: 200, async json () { return [{ id: 1 }] } }
      }
      if (url.endsWith('/repos/codin-gg/cron.codin.gg/pages')) {
        return { status: 200, async json () { return { cname: null } } }
      }
      if (url.startsWith('https://codin-gg.github.io/cron.codin.gg/api/v1/state.json')) {
        return { status: 200, async json () { return sampleLiveState } }
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
  })
  assert.equal(ghIoFallback.coldStart, false)
  assert.equal(ghIoFallback.reason, 'hydrated_github_io_fallback')
  assert.equal(ghIoFallback.state.etags.yaml.k1, '"from-gh-io"')

  // Case C: Pages not enabled yet (404 on /pages) -> cold start
  const pages404 = await detectUnbootstrappedPages({
    githubRepository: 'alice/cron.codin.gg',
    fetchImpl: async url => (
      url.includes('/deployments')
        ? { status: 403 }
        : { status: 404 }
    )
  })
  assert.equal(pages404?.reason, 'pages_not_provisioned')

  // Case D: Site IS already deployed AND TLS cert IS approved -> MUST fail closed on network outage!
  await assert.rejects(
    () => hydrateLiveState({
      nowInstant: now,
      allowColdStart: false,
      env: {
        GITHUB_REPOSITORY: 'codin-gg/cron.codin.gg',
        GITHUB_TOKEN: 'ghs_actions_tok'
      },
      sleepFn: async () => {},
      fetchImpl: async url => {
        if (url.startsWith('https://cron.codin.gg/')) {
          const err = new TypeError('fetch failed')
          err.cause = { code: 'ETIMEDOUT' }
          throw err
        }
        if (url.includes('/deployments?environment=github-pages')) {
          return { status: 200, async json () { return [{ id: 1 }] } }
        }
        if (url.endsWith('/repos/codin-gg/cron.codin.gg/pages')) {
          return {
            status: 200,
            async json () {
              return {
                cname: 'cron.codin.gg',
                https_certificate: { state: 'approved' }
              }
            }
          }
        }
        throw new Error(`Unexpected URL: ${url}`)
      }
    }),
    /ETIMEDOUT/
  )
})
