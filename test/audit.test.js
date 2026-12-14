import assert from 'node:assert/strict'
import test from 'node:test'
import {
  auditAllSchedules,
  auditWorkflowRuns,
  buildRollingSlotCells,
  computeNativeScheduleBenchmark,
  percentile,
  summarizeSlotCells
} from '../src/audit.js'

function mockRes (status, body = {}, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    status,
    headers: { get: k => lower[k.toLowerCase()] ?? null },
    async json () { return body }
  }
}

test('percentile and computeNativeScheduleBenchmark quantify native GitHub schedule drop rates and lag', () => {
  assert.equal(percentile([], 50), null)
  assert.equal(percentile([10, 20, 30, 100], 50), 20)
  assert.equal(percentile([10, 20, 30, 100], 95), 100)

  assert.equal(computeNativeScheduleBenchmark([], '*/15 * * * *', '2026-12-14T08:00:00Z'), null)
  assert.equal(
    computeNativeScheduleBenchmark([{ event: 'workflow_dispatch', run_started_at: '2026-12-14T08:00:05Z' }], '*/15 * * * *', '2026-12-14T08:00:00Z'),
    null
  )

  // Suppose 5 expected 15m slots from 07:00 to 08:00 inclusive, but GitHub schedule only fired 2 of them!
  const bench = computeNativeScheduleBenchmark(
    [
      { id: 1, event: 'schedule', run_started_at: '2026-12-14T07:00:45Z' },
      { id: 2, event: 'schedule', run_started_at: '2026-12-14T08:04:10Z' },
      { id: 3, event: 'schedule', run_started_at: 'bad-timestamp' }
    ],
    '*/15 * * * *',
    '2026-12-14T08:05:00Z'
  )
  assert.equal(bench.observedRuns, 2)
  assert.equal(bench.expectedSlots, 5)
  assert.equal(bench.deliveryRatioPct, 40)
  assert.equal(bench.dropRatePct, 60)
  assert.equal(bench.p50LagSeconds, 45)
  assert.equal(bench.p95LagSeconds, 250)
})

test('buildRollingSlotCells and summarizeSlotCells classify on_time, delayed, rejected, missed, pending, and expiry', () => {
  const cells = buildRollingSlotCells({
    cron: '*/15 * * * *',
    nowInstant: '2026-12-14T08:00:20Z',
    slotCount: 5,
    previousCells: [
      // Stale pending slot > 15m old expires to missed
      { slotIso: '2026-12-14T07:00:00Z', state: 'pending', lagSeconds: null, runId: null, httpStatus: 204 }
    ],
    runs: [
      { id: 101, event: 'workflow_dispatch', run_started_at: '2026-12-14T07:15:12Z' },
      { id: 102, event: 'workflow_dispatch', run_started_at: '2026-12-14T07:31:30Z' }
    ],
    decision: {
      evaluation: {
        dueSlotIso: '2026-12-14T08:00:00Z',
        missedSlots: ['2026-12-14T07:45:00Z']
      },
      dispatchResult: { ok: false, status: 422, outcome: 'misconfigured_workflow' }
    }
  })

  assert.deepEqual(
    cells.map(c => ({ slot: c.slotIso, state: c.state })),
    [
      { slot: '2026-12-14T07:00:00Z', state: 'missed' },
      { slot: '2026-12-14T07:15:00Z', state: 'on_time' },
      { slot: '2026-12-14T07:30:00Z', state: 'delayed' },
      { slot: '2026-12-14T07:45:00Z', state: 'missed' },
      { slot: '2026-12-14T08:00:00Z', state: 'rejected' }
    ]
  )

  const failingSummary = summarizeSlotCells(cells, 'misconfigured_workflow', true)
  assert.equal(failingSummary.health, 'failing')
  assert.equal(failingSummary.onTimeSlots, 1)
  assert.equal(failingSummary.delayedSlots, 1)
  assert.equal(failingSummary.rejectedSlots, 1)
  assert.equal(failingSummary.missedSlots, 2)
  assert.equal(failingSummary.deliveryRatioPct, 40)

  const healthySummary = summarizeSlotCells(
    [{ slotIso: '2026-12-14T07:15:00Z', state: 'on_time', lagSeconds: 8 }],
    'dispatched',
    true
  )
  assert.equal(healthySummary.health, 'healthy')
  assert.equal(healthySummary.deliveryRatioPct, 100)

  const degradedSummary = summarizeSlotCells(
    [{ slotIso: '2026-12-14T07:15:00Z', state: 'delayed', lagSeconds: 95 }],
    'dispatched',
    true
  )
  assert.equal(degradedSummary.health, 'degraded')

  const transientSummary = summarizeSlotCells([], 'transient_error', true)
  assert.equal(transientSummary.health, 'degraded')

  const inactiveSummary = summarizeSlotCells(cells, null, false)
  assert.equal(inactiveSummary.health, 'inactive')
})

test('auditWorkflowRuns and auditAllSchedules support ETag 304, auth headers, graceful failures, and host spacing', async () => {
  const target = { id: 'codin-gg-status', owner: 'codin-gg', repo: 'status.codin.gg', branch: 'main', active: true }
  const wf = { key: 'codin-gg-status::cron.yml', workflow: 'cron.yml', cron: '*/15 * * * *' }
  const authProvider = {
    async getTokenForRepo () { return { ok: true, token: 'ghs_audit' } }
  }

  // 1. Inactive target skips fetch
  const skipped = await auditWorkflowRuns({
    target: { ...target, active: false },
    workflowEntry: wf,
    activeCron: wf.cron,
    fetchImpl: async () => { throw new Error('should not call') }
  })
  assert.equal(skipped.auditStatus, 'skipped_inactive')

  // 2. 200 OK with runs + ETag
  let seenHeaders = null
  const okAudit = await auditWorkflowRuns({
    target,
    workflowEntry: wf,
    activeCron: wf.cron,
    cachedEtag: '"r-old"',
    authProvider,
    nowInstant: '2026-12-14T08:00:25Z',
    decision: {
      evaluation: { dueSlotIso: '2026-12-14T08:00:00Z', missedSlots: [] },
      dispatchResult: { ok: true, status: 204, outcome: 'dispatched' }
    },
    fetchImpl: async (_url, init) => {
      seenHeaders = init.headers
      return mockRes(
        200,
        {
          workflow_runs: [
            { id: 500, event: 'workflow_dispatch', run_started_at: '2026-12-14T07:45:10Z' }
          ]
        },
        { etag: '"r-new"' }
      )
    }
  })
  assert.equal(seenHeaders.authorization, 'Bearer ghs_audit')
  assert.equal(seenHeaders['if-none-match'], '"r-old"')
  assert.equal(okAudit.auditStatus, 'ok')
  assert.equal(okAudit.etag, '"r-new"')
  assert.equal(okAudit.cells.at(-1).state, 'pending')
  assert.equal(okAudit.metrics.health, 'healthy')

  // 3. 304 Not Modified reuses prior cells cleanly
  const notMod = await auditWorkflowRuns({
    target,
    workflowEntry: wf,
    activeCron: wf.cron,
    previousScheduleState: { cells: okAudit.cells, lastOutcome: 'dispatched' },
    cachedEtag: '"r-new"',
    nowInstant: '2026-12-14T08:01:00Z',
    fetchImpl: async () => mockRes(304, {}, { etag: '"r-new"' })
  })
  assert.equal(notMod.auditStatus, 'not_modified')
  assert.equal(notMod.metrics.deliveredSlots, 1)

  // 4. 404 and network errors do not throw
  const err404 = await auditWorkflowRuns({
    target,
    workflowEntry: wf,
    activeCron: wf.cron,
    nowInstant: '2026-12-14T08:01:00Z',
    fetchImpl: async () => mockRes(404)
  })
  assert.equal(err404.auditStatus, 'http_404')

  const errNet = await auditWorkflowRuns({
    target,
    workflowEntry: wf,
    activeCron: wf.cron,
    nowInstant: '2026-12-14T08:01:00Z',
    fetchImpl: async () => { throw new Error('socket closed') }
  })
  assert.equal(errNet.auditStatus, 'fetch_error')

  // 5. auditAllSchedules enforces hostSpacingMs across multiple schedules
  const sleeps = []
  const targets = [
    { ...target, workflows: [wf, { key: 'codin-gg-status::ci.yml', workflow: 'ci.yml', cron: '0 * * * *' }] }
  ]
  const all = await auditAllSchedules({
    targets,
    nowInstant: '2026-12-14T08:01:00Z',
    hostSpacingMs: 500,
    sleepFn: async ms => sleeps.push(ms),
    fetchImpl: async () => mockRes(200, { workflow_runs: [] }, { etag: '"e"' })
  })
  assert.ok(all['codin-gg-status::cron.yml'])
  assert.ok(all['codin-gg-status::ci.yml'])
  assert.deepEqual(sleeps, [500])
})
