import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateWorkflowSlot, findMissedSlots, runSchedulerTick } from '../src/scheduler.js'

test('evaluateWorkflowSlot enforces idempotency lock, skips inactive targets, and never stampede-backfills outages', () => {
  // 1. Inactive target
  const inactive = evaluateWorkflowSlot({
    active: false,
    cron: '*/15 * * * *',
    nowInstant: '2026-12-14T07:15:19Z'
  })
  assert.equal(inactive.shouldDispatch, false)
  assert.equal(inactive.reason, 'inactive_target')

  // 2. Due slot with 19s runner boot lag
  const due = evaluateWorkflowSlot({
    active: true,
    cron: '*/15 * * * *',
    previousScheduleState: { lastDispatchedSlotIso: '2026-12-14T07:00:00Z' },
    nowInstant: '2026-12-14T07:15:19Z',
    tickGranularityMinutes: 15
  })
  assert.equal(due.shouldDispatch, true)
  assert.equal(due.dueSlotIso, '2026-12-14T07:15:00Z')
  assert.equal(due.nextSlotIso, '2026-12-14T07:30:00Z')
  assert.deepEqual(due.missedSlots, [])

  // 3. Manual re-run or 5m sub-tick within same 15m window is idempotent
  const duplicate = evaluateWorkflowSlot({
    active: true,
    cron: '*/15 * * * *',
    previousScheduleState: { lastDispatchedSlotIso: '2026-12-14T07:15:00Z' },
    nowInstant: '2026-12-14T07:20:05Z',
    tickGranularityMinutes: 15
  })
  assert.equal(duplicate.shouldDispatch, false)
  assert.equal(duplicate.reason, 'already_dispatched')

  // 4. Not due in current window (hourly at :00 evaluated at 07:30)
  const notDue = evaluateWorkflowSlot({
    active: true,
    cron: '0 * * * *',
    previousScheduleState: { lastDispatchedSlotIso: '2026-12-14T07:00:00Z' },
    nowInstant: '2026-12-14T07:30:12Z',
    tickGranularityMinutes: 15
  })
  assert.equal(notDue.shouldDispatch, false)
  assert.equal(notDue.reason, 'not_due')

  // 5. 2-hour metronome outage (07:00 -> 09:00 on */15):
  // Never backfills 07:15..08:45; only dispatches 09:00 and records 7 missed slots!
  const afterOutage = evaluateWorkflowSlot({
    active: true,
    cron: '*/15 * * * *',
    previousScheduleState: { lastDispatchedSlotIso: '2026-12-14T07:00:00Z' },
    nowInstant: '2026-12-14T09:00:14Z',
    tickGranularityMinutes: 15
  })
  assert.equal(afterOutage.shouldDispatch, true)
  assert.equal(afterOutage.dueSlotIso, '2026-12-14T09:00:00Z')
  assert.deepEqual(afterOutage.missedSlots, [
    '2026-12-14T07:15:00Z',
    '2026-12-14T07:30:00Z',
    '2026-12-14T07:45:00Z',
    '2026-12-14T08:00:00Z',
    '2026-12-14T08:15:00Z',
    '2026-12-14T08:30:00Z',
    '2026-12-14T08:45:00Z'
  ])

  // 6. Permanent 422 rejection within same slot is not re-spammed on 5m sub-tick,
  // whereas transient_error IS retried on the next 5m sub-tick!
  const rejectedSameSlot = evaluateWorkflowSlot({
    active: true,
    cron: '0 * * * *',
    previousScheduleState: {
      lastAttemptedSlotIso: '2026-12-14T09:00:00Z',
      lastOutcome: 'misconfigured_workflow',
      activeCron: '0 * * * *'
    },
    nowInstant: '2026-12-14T09:05:10Z',
    tickGranularityMinutes: 15
  })
  assert.equal(rejectedSameSlot.shouldDispatch, false)
  assert.equal(rejectedSameSlot.reason, 'already_rejected_in_slot')

  const transientRetrySlot = evaluateWorkflowSlot({
    active: true,
    cron: '0 * * * *',
    previousScheduleState: {
      lastAttemptedSlotIso: '2026-12-14T09:00:00Z',
      lastOutcome: 'transient_error',
      activeCron: '0 * * * *'
    },
    nowInstant: '2026-12-14T09:05:10Z',
    tickGranularityMinutes: 15
  })
  assert.equal(transientRetrySlot.shouldDispatch, true)

  // Invalid anchor ISO in findMissedSlots degrades gracefully
  assert.deepEqual(findMissedSlots('*/15 * * * *', 'not-an-iso', Temporal.Instant.from('2026-12-14T09:00:00Z')), [])
})

test('runSchedulerTick dispatches due workflows when enabled and skips network calls in dry-run mode', async () => {
  const targets = [
    {
      id: 'codin-gg-status',
      owner: 'codin-gg',
      repo: 'status.codin.gg',
      branch: 'main',
      active: true,
      workflows: [{ key: 'codin-gg-status::cron.yml', workflow: 'cron.yml', cron: '*/15 * * * *' }]
    }
  ]

  await assert.rejects(
    () => runSchedulerTick({ targets, nowInstant: '2026-12-14T07:15:10Z', enableDispatch: true }),
    /requires dispatchFn/
  )

  const dryRun = await runSchedulerTick({
    targets,
    nowInstant: '2026-12-14T07:15:10Z',
    enableDispatch: false
  })
  assert.equal(dryRun[0].evaluation.shouldDispatch, true)
  assert.equal(dryRun[0].dispatchedAttempted, false)
  assert.equal(dryRun[0].dispatchResult, null)

  const dispatched = []
  const liveRun = await runSchedulerTick({
    targets,
    resolvedCrons: { 'codin-gg-status::cron.yml': { cron: '*/15 * * * *', source: 'yaml_comment' } },
    nowInstant: '2026-12-14T07:15:10Z',
    enableDispatch: true,
    dispatchFn: async (t, wf, slotIso) => {
      dispatched.push({ id: t.id, wf: wf.workflow, slotIso })
      return { ok: true, status: 204, outcome: 'dispatched' }
    }
  })
  assert.equal(dispatched.length, 1)
  assert.equal(liveRun[0].cronSource, 'yaml_comment')
  assert.equal(liveRun[0].dispatchedAttempted, true)
  assert.equal(liveRun[0].dispatchResult.status, 204)
})
