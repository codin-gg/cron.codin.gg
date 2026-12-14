import { latestSlotInWindow, nextSlot, parseCron, toInstant } from './cron.js'

export const DEFAULT_TICK_GRANULARITY_MINUTES = 15
const MAX_MISSED_BACKTRACK_SLOTS = 96

export function findMissedSlots (cronOrExpr, lastRecordedSlotIso, windowStartInstant) {
  if (!lastRecordedSlotIso) return []
  let lastInstant
  try {
    lastInstant = toInstant(lastRecordedSlotIso)
  } catch {
    return []
  }

  const schedule = parseCron(cronOrExpr)
  const missed = []
  let cursor = nextSlot(schedule, lastInstant)

  while (
    Temporal.Instant.compare(cursor, windowStartInstant) <= 0 &&
    missed.length < MAX_MISSED_BACKTRACK_SLOTS
  ) {
    missed.push(cursor.toString())
    cursor = nextSlot(schedule, cursor)
  }

  return missed
}

export function evaluateWorkflowSlot ({
  active = true,
  cron,
  previousScheduleState = {},
  nowInstant = Temporal.Now.instant(),
  tickGranularityMinutes = DEFAULT_TICK_GRANULARITY_MINUTES
}) {
  const now = toInstant(nowInstant)
  const schedule = parseCron(cron)
  const windowStart = now.subtract({ minutes: tickGranularityMinutes })
  const upcomingSlot = nextSlot(schedule, now).toString()

  if (!active) {
    return {
      shouldDispatch: false,
      reason: 'inactive_target',
      dueSlotIso: null,
      nextSlotIso: upcomingSlot,
      missedSlots: []
    }
  }

  const anchorIso = previousScheduleState.lastDispatchedSlotIso ||
    previousScheduleState.lastAttemptedSlotIso ||
    previousScheduleState.lastEvaluatedSlotIso ||
    null

  const missedSlots = findMissedSlots(schedule, anchorIso, windowStart)
  const dueSlot = latestSlotInWindow(schedule, now, tickGranularityMinutes)

  if (!dueSlot) {
    return {
      shouldDispatch: false,
      reason: 'not_due',
      dueSlotIso: null,
      nextSlotIso: upcomingSlot,
      missedSlots
    }
  }

  const dueSlotIso = dueSlot.toString()

  if (previousScheduleState.lastDispatchedSlotIso) {
    const prevDispatched = toInstant(previousScheduleState.lastDispatchedSlotIso)
    if (Temporal.Instant.compare(dueSlot, prevDispatched) <= 0) {
      return {
        shouldDispatch: false,
        reason: 'already_dispatched',
        dueSlotIso,
        nextSlotIso: upcomingSlot,
        missedSlots
      }
    }
  }

  // Avoid hammering GitHub with duplicate permanent 4xx rejections within the same slot window
  // unless the effective cron expression changed since the rejected attempt.
  if (
    previousScheduleState.lastAttemptedSlotIso &&
    previousScheduleState.lastOutcome &&
    previousScheduleState.lastOutcome !== 'transient_error' &&
    previousScheduleState.lastOutcome !== 'dispatched' &&
    previousScheduleState.activeCron === schedule.expression
  ) {
    const prevAttempted = toInstant(previousScheduleState.lastAttemptedSlotIso)
    if (Temporal.Instant.compare(dueSlot, prevAttempted) <= 0) {
      return {
        shouldDispatch: false,
        reason: 'already_rejected_in_slot',
        dueSlotIso,
        nextSlotIso: upcomingSlot,
        missedSlots
      }
    }
  }

  return {
    shouldDispatch: true,
    reason: 'due',
    dueSlotIso,
    nextSlotIso: upcomingSlot,
    missedSlots
  }
}

export async function runSchedulerTick ({
  targets,
  previousState = {},
  resolvedCrons = {},
  enableDispatch = true,
  nowInstant = Temporal.Now.instant(),
  tickGranularityMinutes = DEFAULT_TICK_GRANULARITY_MINUTES,
  dispatchFn
}) {
  const now = toInstant(nowInstant)
  const priorSchedules = previousState.schedules ?? {}
  const decisions = []

  for (const target of targets) {
    for (const wf of target.workflows) {
      const resolved = resolvedCrons[wf.key] ?? { cron: wf.cron, source: 'manifest' }
      const prevEntry = priorSchedules[wf.key] ?? {}
      const evaluation = evaluateWorkflowSlot({
        active: target.active,
        cron: resolved.cron,
        previousScheduleState: prevEntry,
        nowInstant: now,
        tickGranularityMinutes
      })

      let dispatchResult = null
      if (evaluation.shouldDispatch && enableDispatch) {
        if (typeof dispatchFn !== 'function') {
          throw new Error('runSchedulerTick requires dispatchFn when enableDispatch is true')
        }
        dispatchResult = await dispatchFn(target, wf, evaluation.dueSlotIso)
      }

      decisions.push({
        key: wf.key,
        targetId: target.id,
        owner: target.owner,
        repo: target.repo,
        branch: target.branch,
        workflow: wf.workflow,
        active: target.active,
        cron: resolved.cron,
        cronSource: resolved.source,
        evaluation,
        dispatchedAttempted: Boolean(evaluation.shouldDispatch && enableDispatch),
        dispatchResult
      })
    }
  }

  return decisions
}
