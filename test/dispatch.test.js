import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyDispatchStatus, dispatchWorkflow } from '../src/dispatch.js'

const target = {
  id: 'codin-gg-status',
  owner: 'codin-gg',
  repo: 'status.codin.gg',
  branch: 'main'
}
const wf = {
  workflow: 'cron.yml',
  inputs: { mode: 'full' }
}
const okAuth = {
  async getTokenForRepo () {
    return { ok: true, token: 'ghs_test_token', mode: 'github_app' }
  }
}

test('classifyDispatchStatus covers 204, 401/403, 404, 422, 429/5xx, null timeout, and unexpected 4xx', () => {
  assert.equal(classifyDispatchStatus(204).outcome, 'dispatched')
  assert.equal(classifyDispatchStatus(401).outcome, 'unauthorized')
  assert.equal(classifyDispatchStatus(403).outcome, 'unauthorized')
  assert.equal(classifyDispatchStatus(404).outcome, 'not_found')
  assert.match(classifyDispatchStatus(404).message, /numeric workflow ID/)
  assert.equal(classifyDispatchStatus(422).outcome, 'misconfigured_workflow')
  assert.equal(classifyDispatchStatus(429).retryable, true)
  assert.equal(classifyDispatchStatus(502).retryable, true)
  assert.equal(classifyDispatchStatus(null).badgeLabel, 'TIMEOUT')
  assert.equal(classifyDispatchStatus(400).badgeLabel, '400 REJECTED')
})

test('dispatchWorkflow sends workflow_dispatch payload, classifies 4xx without retry, and retries 5xx/timeouts once', async () => {
  await assert.rejects(() => dispatchWorkflow(target, wf, {}), /requires an authProvider/)

  // Auth failures map cleanly without calling fetch
  const notFoundAuthRes = await dispatchWorkflow(target, wf, {
    authProvider: { async getTokenForRepo () { return { ok: false, status: 404, category: 'not_found', message: 'not installed' } } }
  })
  assert.equal(notFoundAuthRes.outcome, 'not_found')

  const transientAuthRes = await dispatchWorkflow(target, wf, {
    authProvider: { async getTokenForRepo () { return { ok: false, status: null, category: 'transient_error', message: 'net err' } } }
  })
  assert.equal(transientAuthRes.outcome, 'transient_error')
  assert.equal(transientAuthRes.badgeLabel, 'TIMEOUT')

  const unauthRes = await dispatchWorkflow(target, wf, {
    authProvider: { async getTokenForRepo () { return { ok: false, status: null, category: 'unconfigured', message: 'no token' } } }
  })
  assert.equal(unauthRes.outcome, 'unauthorized')
  assert.equal(unauthRes.badgeLabel, 'NO AUTH')

  // 204 OK on first attempt
  let captured = null
  const okRes = await dispatchWorkflow(target, wf, {
    authProvider: okAuth,
    fetchImpl: async (url, init) => {
      captured = { url, init }
      return { status: 204 }
    }
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.outcome, 'dispatched')
  assert.equal(okRes.attempts, 1)
  assert.equal(captured.url, 'https://api.github.com/repos/codin-gg/status.codin.gg/actions/workflows/cron.yml/dispatches')
  assert.deepEqual(JSON.parse(captured.init.body), { ref: 'main', inputs: { mode: 'full' } })

  // 422 does not retry
  let calls422 = 0
  const res422 = await dispatchWorkflow(target, wf, {
    authProvider: okAuth,
    fetchImpl: async () => {
      calls422++
      return { status: 422 }
    }
  })
  assert.equal(calls422, 1)
  assert.equal(res422.outcome, 'misconfigured_workflow')

  // 503 retries once and recovers on 204
  let calls503 = 0
  let slept = 0
  const recovered = await dispatchWorkflow(target, wf, {
    authProvider: okAuth,
    sleepFn: async ms => { slept += ms },
    retryDelayMs: 10,
    fetchImpl: async () => {
      calls503++
      return { status: calls503 === 1 ? 503 : 204 }
    }
  })
  assert.equal(calls503, 2)
  assert.equal(slept, 10)
  assert.equal(recovered.ok, true)
  assert.equal(recovered.attempts, 2)

  // Persistent network timeout fails cleanly after 2 attempts
  let timeoutCalls = 0
  const timedOut = await dispatchWorkflow(target, wf, {
    authProvider: okAuth,
    sleepFn: async () => {},
    fetchImpl: async () => {
      timeoutCalls++
      throw new Error('AbortError: timed out')
    }
  })
  assert.equal(timeoutCalls, 2)
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.outcome, 'transient_error')
  assert.equal(timedOut.badgeLabel, 'TIMEOUT')
})
