import { estimateMinIntervalMinutes, parseCron, previousSlot, recentSlots, toInstant } from './cron.js'
import { buildRunsUrl, USER_AGENT } from './validate.js'

export const MAX_AUDIT_SLOTS = 96
export const ON_TIME_THRESHOLD_SECONDS = 60
export const DEFAULT_AUDIT_CONCURRENCY = 6
export const DEFAULT_HOST_SPACING_MS = 500

function defaultSleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function percentile (values, p) {
  if (!Array.isArray(values) || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  )
  return Math.round(sorted[idx])
}

function parseRunInstant (run) {
  const raw = run?.run_started_at || run?.created_at
  if (typeof raw !== 'string') return null
  try {
    return toInstant(raw)
  } catch {
    return null
  }
}

export function computeNativeScheduleBenchmark (runs, cronOrExpr, nowInstantLike) {
  if (!Array.isArray(runs) || runs.length === 0) return null
  const scheduleRuns = runs.filter(r => r && r.event === 'schedule')
  if (scheduleRuns.length === 0) return null

  const schedule = parseCron(cronOrExpr)
  const nowInstant = toInstant(nowInstantLike)
  const intervalSec = Math.min(estimateMinIntervalMinutes(schedule) * 60, 3600)

  const matchedBySlot = new Map()
  let earliestSlot = null

  for (const run of scheduleRuns) {
    const started = parseRunInstant(run)
    if (!started) continue
    const slot = previousSlot(schedule, started, { inclusive: true })
    const lagSec = Math.max(0, Math.round((started.epochMilliseconds - slot.epochMilliseconds) / 1000))
    if (lagSec > Math.max(intervalSec, 3600)) continue

    const slotIso = slot.toString()
    const existing = matchedBySlot.get(slotIso)
    if (!existing || lagSec < existing.lagSeconds) {
      matchedBySlot.set(slotIso, { slotIso, lagSeconds: lagSec, runId: run.id ?? null })
    }
    if (!earliestSlot || Temporal.Instant.compare(slot, earliestSlot) < 0) {
      earliestSlot = slot
    }
  }

  if (matchedBySlot.size === 0 || !earliestSlot) return null

  // Count expected slots between earliestSlot and latest past slot up to nowInstant
  const latestExpected = previousSlot(schedule, nowInstant, { inclusive: true })
  let expectedSlots = 0
  let cursor = latestExpected
  while (
    Temporal.Instant.compare(cursor, earliestSlot) >= 0 &&
    expectedSlots < MAX_AUDIT_SLOTS
  ) {
    expectedSlots++
    cursor = previousSlot(schedule, cursor, { inclusive: false })
  }
  expectedSlots = Math.max(expectedSlots, matchedBySlot.size)

  const lags = [...matchedBySlot.values()].map(m => m.lagSeconds)
  const deliveryRatioPct = Number(((matchedBySlot.size / expectedSlots) * 100).toFixed(1))

  return {
    observedRuns: matchedBySlot.size,
    expectedSlots,
    deliveryRatioPct,
    dropRatePct: Number((100 - deliveryRatioPct).toFixed(1)),
    p50LagSeconds: percentile(lags, 50),
    p95LagSeconds: percentile(lags, 95)
  }
}

export function buildRollingSlotCells ({
  cron,
  nowInstant,
  runs = [],
  previousCells = [],
  decision = null,
  slotCount = MAX_AUDIT_SLOTS
}) {
  const schedule = parseCron(cron)
  const now = toInstant(nowInstant)
  const intervalMinutes = estimateMinIntervalMinutes(schedule)
  const maxAttributionSec = Math.max(Math.min(intervalMinutes * 60, 3600), 900)
  const graceWindowSec = Math.min(Math.max(intervalMinutes * 60, 900), 1800)

  const expectedInstants = recentSlots(schedule, now, slotCount)
  const prevBySlot = new Map()
  for (const cell of previousCells) {
    if (cell && typeof cell.slotIso === 'string') {
      prevBySlot.set(cell.slotIso, cell)
    }
  }

  const dispatchRuns = Array.isArray(runs)
    ? runs.filter(r => r && r.event === 'workflow_dispatch')
    : []

  const matchedRunBySlot = new Map()
  for (const run of dispatchRuns) {
    const started = parseRunInstant(run)
    if (!started) continue
    const slot = previousSlot(schedule, started, { inclusive: true })
    const lagSeconds = Math.max(0, Math.round((started.epochMilliseconds - slot.epochMilliseconds) / 1000))
    if (lagSeconds > maxAttributionSec) continue

    const slotIso = slot.toString()
    const prevMatch = matchedRunBySlot.get(slotIso)
    if (!prevMatch || lagSeconds < prevMatch.lagSeconds) {
      matchedRunBySlot.set(slotIso, {
        slotIso,
        lagSeconds,
        runId: run.id ?? null,
        htmlUrl: run.html_url ?? null
      })
    }
  }

  const missedSet = new Set(decision?.evaluation?.missedSlots ?? [])
  const dueSlotIso = decision?.evaluation?.dueSlotIso ?? null
  const dispatchResult = decision?.dispatchResult ?? null

  const cells = expectedInstants.map(slotInstant => {
    const slotIso = slotInstant.toString()
    const matched = matchedRunBySlot.get(slotIso)
    if (matched) {
      return {
        slotIso,
        state: matched.lagSeconds <= ON_TIME_THRESHOLD_SECONDS ? 'on_time' : 'delayed',
        lagSeconds: matched.lagSeconds,
        runId: matched.runId,
        httpStatus: 204
      }
    }

    if (dueSlotIso === slotIso && dispatchResult) {
      if (!dispatchResult.ok) {
        return {
          slotIso,
          state: 'rejected',
          lagSeconds: null,
          runId: null,
          httpStatus: dispatchResult.status ?? null
        }
      }
      return {
        slotIso,
        state: 'pending',
        lagSeconds: null,
        runId: null,
        httpStatus: 204
      }
    }

    if (missedSet.has(slotIso)) {
      return {
        slotIso,
        state: 'missed',
        lagSeconds: null,
        runId: null,
        httpStatus: null
      }
    }

    const prior = prevBySlot.get(slotIso)
    if (prior) {
      const ageSec = Math.floor((now.epochMilliseconds - slotInstant.epochMilliseconds) / 1000)
      if (prior.state === 'pending' && ageSec > graceWindowSec) {
        return {
          slotIso,
          state: 'missed',
          lagSeconds: null,
          runId: null,
          httpStatus: prior.httpStatus ?? null
        }
      }
      return prior
    }

    return {
      slotIso,
      state: 'untracked',
      lagSeconds: null,
      runId: null,
      httpStatus: null
    }
  })

  return cells
}

export function summarizeSlotCells (cells, lastDispatchOutcome = null, active = true) {
  if (!active) {
    return {
      evaluatedSlots: 0,
      deliveredSlots: 0,
      onTimeSlots: 0,
      delayedSlots: 0,
      rejectedSlots: 0,
      missedSlots: 0,
      deliveryRatioPct: null,
      p50LagSeconds: null,
      p95LagSeconds: null,
      health: 'inactive'
    }
  }

  let onTimeSlots = 0
  let delayedSlots = 0
  let rejectedSlots = 0
  let missedSlots = 0
  const lags = []

  for (const cell of cells) {
    if (!cell) continue
    if (cell.state === 'on_time') {
      onTimeSlots++
      if (typeof cell.lagSeconds === 'number') lags.push(cell.lagSeconds)
    } else if (cell.state === 'delayed') {
      delayedSlots++
      if (typeof cell.lagSeconds === 'number') lags.push(cell.lagSeconds)
    } else if (cell.state === 'rejected') {
      rejectedSlots++
    } else if (cell.state === 'missed') {
      missedSlots++
    }
  }

  const deliveredSlots = onTimeSlots + delayedSlots
  const evaluatedSlots = deliveredSlots + rejectedSlots + missedSlots
  const deliveryRatioPct = evaluatedSlots > 0
    ? Number(((deliveredSlots / evaluatedSlots) * 100).toFixed(1))
    : null
  const p50LagSeconds = percentile(lags, 50)
  const p95LagSeconds = percentile(lags, 95)

  let health = 'pending'
  if (
    lastDispatchOutcome === 'unauthorized' ||
    lastDispatchOutcome === 'not_found' ||
    lastDispatchOutcome === 'misconfigured_workflow'
  ) {
    health = 'failing'
  } else if (lastDispatchOutcome === 'transient_error') {
    health = 'degraded'
  } else if (deliveryRatioPct !== null) {
    if (deliveryRatioPct < 80) {
      health = 'failing'
    } else if (deliveryRatioPct < 99 || (p50LagSeconds !== null && p50LagSeconds > ON_TIME_THRESHOLD_SECONDS)) {
      health = 'degraded'
    } else {
      health = 'healthy'
    }
  } else if (lastDispatchOutcome === 'dispatched') {
    health = 'healthy'
  }

  return {
    evaluatedSlots,
    deliveredSlots,
    onTimeSlots,
    delayedSlots,
    rejectedSlots,
    missedSlots,
    deliveryRatioPct,
    p50LagSeconds,
    p95LagSeconds,
    health
  }
}

export async function runBoundedPool (tasks, concurrency = DEFAULT_AUDIT_CONCURRENCY) {
  const limit = Math.max(1, Math.min(concurrency, 8))
  const results = new Array(tasks.length)
  let nextIndex = 0

  async function worker () {
    while (nextIndex < tasks.length) {
      const idx = nextIndex++
      results[idx] = await tasks[idx]()
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker())
  await Promise.all(workers)
  return results
}

export async function auditWorkflowRuns ({
  target,
  workflowEntry,
  activeCron,
  decision = null,
  previousScheduleState = {},
  cachedEtag = null,
  authProvider = null,
  fetchImpl = globalThis.fetch,
  nowInstant = Temporal.Now.instant(),
  timeoutMs = 10_000,
  userAgent = USER_AGENT
}) {
  const now = toInstant(nowInstant)
  const previousCells = Array.isArray(previousScheduleState.cells) ? previousScheduleState.cells : []
  const lastDispatchOutcome = decision?.dispatchResult?.outcome ?? previousScheduleState.lastOutcome ?? null

  if (!target.active) {
    const metrics = summarizeSlotCells([], null, false)
    return {
      auditStatus: 'skipped_inactive',
      etag: cachedEtag,
      cells: previousCells.slice(-MAX_AUDIT_SLOTS),
      metrics,
      nativeSchedule: previousScheduleState.nativeSchedule ?? null
    }
  }

  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': userAgent
  }

  if (authProvider && typeof authProvider.getTokenForRepo === 'function') {
    const authRes = await authProvider.getTokenForRepo({ owner: target.owner, repo: target.repo })
    if (authRes.ok) {
      headers.authorization = `Bearer ${authRes.token}`
    }
  }

  if (cachedEtag) {
    headers['if-none-match'] = cachedEtag
  }

  const url = buildRunsUrl({
    owner: target.owner,
    repo: target.repo,
    workflow: workflowEntry.workflow,
    perPage: 30
  })

  let res
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (err) {
    const cells = buildRollingSlotCells({
      cron: activeCron,
      nowInstant: now,
      runs: [],
      previousCells,
      decision
    })
    return {
      auditStatus: 'fetch_error',
      warning: err?.message || 'Runs API request failed',
      etag: cachedEtag,
      cells,
      metrics: summarizeSlotCells(cells, lastDispatchOutcome, true),
      nativeSchedule: previousScheduleState.nativeSchedule ?? null
    }
  }

  const nextEtag = res.headers?.get?.('etag') || cachedEtag

  if (res.status === 304) {
    const cells = buildRollingSlotCells({
      cron: activeCron,
      nowInstant: now,
      runs: [],
      previousCells,
      decision
    })
    return {
      auditStatus: 'not_modified',
      etag: nextEtag,
      cells,
      metrics: summarizeSlotCells(cells, lastDispatchOutcome, true),
      nativeSchedule: previousScheduleState.nativeSchedule ?? null
    }
  }

  if (res.status !== 200) {
    const cells = buildRollingSlotCells({
      cron: activeCron,
      nowInstant: now,
      runs: [],
      previousCells,
      decision
    })
    return {
      auditStatus: `http_${res.status}`,
      etag: cachedEtag,
      cells,
      metrics: summarizeSlotCells(cells, lastDispatchOutcome, true),
      nativeSchedule: previousScheduleState.nativeSchedule ?? null
    }
  }

  const payload = await res.json()
  const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : []
  const cells = buildRollingSlotCells({
    cron: activeCron,
    nowInstant: now,
    runs,
    previousCells,
    decision
  })

  const nativeSchedule = computeNativeScheduleBenchmark(runs, activeCron, now) ??
    previousScheduleState.nativeSchedule ??
    null

  return {
    auditStatus: 'ok',
    etag: nextEtag,
    cells,
    metrics: summarizeSlotCells(cells, lastDispatchOutcome, true),
    nativeSchedule
  }
}

export async function auditAllSchedules ({
  targets,
  decisionsByKey = {},
  previousState = {},
  authProvider = null,
  fetchImpl = globalThis.fetch,
  nowInstant = Temporal.Now.instant(),
  concurrency = DEFAULT_AUDIT_CONCURRENCY,
  hostSpacingMs = DEFAULT_HOST_SPACING_MS,
  sleepFn = defaultSleep
}) {
  const now = toInstant(nowInstant)
  const priorSchedules = previousState.schedules ?? {}
  const priorRunsEtags = previousState.etags?.runs ?? {}

  // Enforce polite >= 500ms spacing against api.github.com across pooled requests
  let nextAllowedEpochMs = 0
  let clockOffsetMs = 0
  async function politeFetch (url, init) {
    if (hostSpacingMs > 0) {
      const waitMs = Math.max(0, nextAllowedEpochMs - clockOffsetMs)
      nextAllowedEpochMs = Math.max(nextAllowedEpochMs, clockOffsetMs) + hostSpacingMs
      if (waitMs > 0) {
        await sleepFn(waitMs)
        clockOffsetMs += waitMs
      }
    }
    return fetchImpl(url, init)
  }

  const items = []
  for (const target of targets) {
    for (const wf of target.workflows) {
      items.push({ target, wf })
    }
  }

  const tasks = items.map(({ target, wf }) => async () => {
    const decision = decisionsByKey[wf.key] ?? null
    const activeCron = decision?.cron ?? wf.cron
    const audit = await auditWorkflowRuns({
      target,
      workflowEntry: wf,
      activeCron,
      decision,
      previousScheduleState: priorSchedules[wf.key] ?? {},
      cachedEtag: priorRunsEtags[wf.key] ?? null,
      authProvider,
      fetchImpl: politeFetch,
      nowInstant: now
    })
    return { key: wf.key, audit }
  })

  const results = await runBoundedPool(tasks, Math.min(concurrency, DEFAULT_AUDIT_CONCURRENCY))
  return Object.fromEntries(results.map(r => [r.key, r.audit]))
}
