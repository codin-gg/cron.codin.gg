import assert from 'node:assert/strict'
import test from 'node:test'
import { extractCronDirective, syncWorkflowCronDirective } from '../src/yaml-directive.js'

function mockResponse (status, body = '', headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    status,
    headers: {
      get (name) {
        return lower[name.toLowerCase()] ?? null
      }
    },
    async text () {
      return body
    }
  }
}

test('extractCronDirective parses inline and standalone # cron comments and enforces 5m floor', () => {
  assert.deepEqual(extractCronDirective(null), {
    found: false,
    raw: null,
    cron: null,
    valid: false,
    error: null
  })

  const inlineQuoted = `
name: cron
on:
  workflow_dispatch: # cron: "*/15 * * * *"
`
  assert.deepEqual(extractCronDirective(inlineQuoted), {
    found: true,
    raw: '*/15 * * * *',
    cron: '*/15 * * * *',
    valid: true,
    error: null
  })

  const standaloneSingleQuote = `
name: deploy
# cron: '0   */6 * * *'
on: [workflow_dispatch]
`
  const extracted2 = extractCronDirective(standaloneSingleQuote)
  assert.equal(extracted2.valid, true)
  assert.equal(extracted2.cron, '0 */6 * * *')

  const tooFrequent = 'on:\n  workflow_dispatch: # cron: "*/2 * * * *"\n'
  const resTooFast = extractCronDirective(tooFrequent)
  assert.equal(resTooFast.found, true)
  assert.equal(resTooFast.valid, false)
  assert.match(resTooFast.error, /below 5m floor/)

  const invalidSyntax = 'on:\n  workflow_dispatch: # cron: "bad cron"\n'
  const resInvalid = extractCronDirective(invalidSyntax)
  assert.equal(resInvalid.found, true)
  assert.equal(resInvalid.valid, false)

  const noDirective = 'name: ci\non: [push, workflow_dispatch]\n'
  assert.equal(extractCronDirective(noDirective).found, false)
})

test('syncWorkflowCronDirective handles ETag 304, 200 sync, missing directive, and transient fallbacks', async () => {
  const target = { owner: 'codin-gg', repo: 'status.codin.gg', branch: 'main' }
  const wf = { workflow: 'cron.yml', file: 'cron.yml', cron: '*/15 * * * *', syncFromYamlComment: true }

  // 1. Disabled syncFromYamlComment
  const disabled = await syncWorkflowCronDirective(
    target,
    { ...wf, syncFromYamlComment: false },
    { cachedEtag: '"e0"' }
  )
  assert.equal(disabled.status, 'disabled')
  assert.equal(disabled.cron, '*/15 * * * *')
  assert.equal(disabled.source, 'manifest')

  // 2. Numeric workflow without file path
  const missingFile = await syncWorkflowCronDirective(
    target,
    { workflow: 999, file: null, cron: '*/15 * * * *', syncFromYamlComment: true },
    { lastSyncedCron: '*/30 * * * *' }
  )
  assert.equal(missingFile.status, 'missing_file_path')
  assert.equal(missingFile.cron, '*/30 * * * *')
  assert.equal(missingFile.source, 'yaml_comment')

  // 3. 200 OK with valid directive + ETag capture
  let seenHeaders = null
  const synced = await syncWorkflowCronDirective(target, wf, {
    cachedEtag: '"old-etag"',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://raw.githubusercontent.com/codin-gg/status.codin.gg/main/.github/workflows/cron.yml')
      seenHeaders = init.headers
      return mockResponse(200, 'on:\n  workflow_dispatch: # cron: "*/10 * * * *"\n', { etag: '"new-etag"' })
    }
  })
  assert.equal(seenHeaders['if-none-match'], '"old-etag"')
  assert.equal(synced.status, 'synced')
  assert.equal(synced.cron, '*/10 * * * *')
  assert.equal(synced.source, 'yaml_comment')
  assert.equal(synced.etag, '"new-etag"')

  // 4. 304 Not Modified preserves lastSyncedCron
  const notMod = await syncWorkflowCronDirective(target, wf, {
    cachedEtag: '"new-etag"',
    lastSyncedCron: '*/10 * * * *',
    fetchImpl: async () => mockResponse(304, '', { etag: '"new-etag"' })
  })
  assert.equal(notMod.status, 'not_modified')
  assert.equal(notMod.cron, '*/10 * * * *')
  assert.equal(notMod.source, 'yaml_comment')

  // 5. 200 OK without # cron directive falls back to manifest cron
  const noDir = await syncWorkflowCronDirective(target, wf, {
    lastSyncedCron: '*/10 * * * *',
    fetchImpl: async () => mockResponse(200, 'on:\n  workflow_dispatch:\n', { etag: '"e2"' })
  })
  assert.equal(noDir.status, 'no_directive')
  assert.equal(noDir.cron, '*/15 * * * *')
  assert.equal(noDir.source, 'manifest')

  // 6. 200 OK with invalid directive falls back safely with warning
  const invalidDir = await syncWorkflowCronDirective(target, wf, {
    lastSyncedCron: 'invalid old',
    fetchImpl: async () => mockResponse(200, 'on:\n  workflow_dispatch: # cron: "* * * * *"\n', { etag: '"e3"' })
  })
  assert.equal(invalidDir.status, 'invalid_directive')
  assert.equal(invalidDir.cron, '*/15 * * * *')
  assert.equal(invalidDir.source, 'manifest')
  assert.match(invalidDir.warning, /below 5m floor/)

  // 7. HTTP 503 and network error fall back to lastSyncedCron without throwing
  const httpErr = await syncWorkflowCronDirective(target, wf, {
    cachedEtag: '"e3"',
    lastSyncedCron: '*/20 * * * *',
    fetchImpl: async () => mockResponse(503, 'Service Unavailable')
  })
  assert.equal(httpErr.status, 'http_error')
  assert.equal(httpErr.httpStatus, 503)
  assert.equal(httpErr.cron, '*/20 * * * *')
  assert.equal(httpErr.etag, '"e3"')

  const netErr = await syncWorkflowCronDirective(target, wf, {
    cachedEtag: '"e3"',
    fetchImpl: async () => { throw new Error('socket timeout') }
  })
  assert.equal(netErr.status, 'fetch_error')
  assert.equal(netErr.cron, '*/15 * * * *')
  assert.match(netErr.warning, /socket timeout/)
})
