import assert from 'node:assert/strict'
import test from 'node:test'
import worker, { triggerBrainDispatch } from '../src/worker.js'

test('triggerBrainDispatch posts workflow_dispatch to codin-gg/cron.codin.gg and logs non-204 failures', async () => {
  await assert.rejects(() => triggerBrainDispatch({}), /Missing CRON_PING_TOKEN/)

  let seen = null
  const res204 = await triggerBrainDispatch(
    { CRON_PING_TOKEN: 'ghp_ping_secret' },
    async (url, init) => {
      seen = { url, init }
      return { status: 204, async text () { return '' } }
    }
  )
  assert.deepEqual(res204, { ok: true, status: 204 })
  assert.equal(
    seen.url,
    'https://api.github.com/repos/codin-gg/cron.codin.gg/actions/workflows/deploy.yml/dispatches'
  )
  assert.deepEqual(JSON.parse(seen.init.body), { ref: 'main' })

  const origErr = console.error
  const errLogs = []
  console.error = msg => errLogs.push(msg)
  try {
    const res403 = await triggerBrainDispatch(
      {
        CRON_PING_TOKEN: 'ghp_expired',
        GH_OWNER: 'alice',
        GH_REPO: 'cron-fork',
        GH_WORKFLOW: 'tick.yml',
        GH_REF: 'prod'
      },
      async () => ({ status: 403, async text () { return 'Bad credentials' } })
    )
    assert.equal(res403.ok, false)
    assert.equal(res403.status, 403)
    assert.match(errLogs[0], /HTTP 403: Bad credentials/)
  } finally {
    console.error = origErr
  }
})

test('worker.scheduled wires ctx.waitUntil cleanly', async () => {
  const origFetch = globalThis.fetch
  let waited = false
  globalThis.fetch = async () => ({ status: 204, async text () { return '' } })
  try {
    const out = await worker.scheduled(
      {},
      { CRON_PING_TOKEN: 'ghp_ok' },
      { waitUntil (p) { waited = p instanceof Promise } }
    )
    assert.equal(waited, true)
    assert.equal(out.ok, true)
  } finally {
    globalThis.fetch = origFetch
  }
})
