#!/usr/bin/env node
import crypto from 'node:crypto'
import { appendFile, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { auditAllSchedules, percentile, runBoundedPool } from './audit.js'
import { createAuthProvider } from './auth.js'
import { buildGlobalBadge, buildTargetBadge } from './badge.js'
import { toInstant } from './cron.js'
import { dispatchWorkflow } from './dispatch.js'
import { buildAtomFeed, buildJsonFeed, DEFAULT_SITE_URL, deriveIncidents } from './feeds.js'
import { renderDashboardHtml } from './render.js'
import { DEFAULT_TICK_GRANULARITY_MINUTES, runSchedulerTick } from './scheduler.js'
import { hydrateLiveState, SCHEMA_VERSION } from './state.js'
import { loadTargets } from './validate.js'
import { syncWorkflowCronDirective } from './yaml-directive.js'

export function buildStatusTargetManifest (siteUrl = DEFAULT_SITE_URL) {
  const cleanSiteUrl = siteUrl.replace(/\/+$/, '')
  const host = new URL(cleanSiteUrl).hostname
  return {
    name: host,
    description: 'Stateless Git-governed workflow_dispatch cron scheduler and lateness telemetry registry for GitHub Actions',
    url: cleanSiteUrl,
    issues: 'https://github.com/codin-gg/cron.codin.gg/issues',
    tags: ['codin.gg', 'cron', 'infra'],
    checks: [
      {
        id: 'https-landing',
        type: 'https',
        url: cleanSiteUrl,
        method: 'GET',
        expectStatus: 200,
        minTlsDays: 14,
        timeout: 5000
      },
      {
        id: 'https-state',
        type: 'https',
        url: `${cleanSiteUrl}/api/v1/state.json`,
        method: 'GET',
        expectStatus: 200,
        expectBody: '"schemaVersion"',
        minTlsDays: 14,
        timeout: 5000
      }
    ]
  }
}

export function buildSchedulesManifest (targets, resolvedCrons, updatedAtIso) {
  const entries = []
  for (const target of targets) {
    for (const wf of target.workflows) {
      const resolved = resolvedCrons[wf.key] ?? { cron: wf.cron, source: 'manifest' }
      entries.push({
        key: wf.key,
        targetId: target.id,
        owner: target.owner,
        repo: target.repo,
        branch: target.branch,
        description: target.description,
        active: target.active,
        workflow: wf.workflow,
        file: wf.file,
        cron: resolved.cron,
        manifestCron: wf.cron,
        cronSource: resolved.source,
        syncFromYamlComment: wf.syncFromYamlComment,
        inputs: wf.inputs
      })
    }
  }

  const canonicalJson = JSON.stringify(entries)
  const integritySha256 = crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex')

  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: updatedAtIso,
    totalTargets: targets.length,
    totalSchedules: entries.length,
    integritySha256,
    schedules: entries
  }
}

function computeGlobalSummary (targets, scheduleRecords) {
  const activeTargets = targets.filter(t => t.active).length
  const records = Object.values(scheduleRecords).filter(r => r.active !== false)

  let delivered = 0
  let evaluated = 0
  const p50s = []
  const p95s = []
  const nativeDeliveries = []
  const nativeP50s = []

  let hasFailing = false
  let hasDegraded = false
  let hasHealthy = false

  for (const rec of records) {
    const m = rec.metrics ?? {}
    delivered += m.deliveredSlots ?? 0
    evaluated += m.evaluatedSlots ?? 0
    if (typeof m.p50LagSeconds === 'number') p50s.push(m.p50LagSeconds)
    if (typeof m.p95LagSeconds === 'number') p95s.push(m.p95LagSeconds)

    if (rec.nativeSchedule) {
      if (typeof rec.nativeSchedule.deliveryRatioPct === 'number') {
        nativeDeliveries.push(rec.nativeSchedule.deliveryRatioPct)
      }
      if (typeof rec.nativeSchedule.p50LagSeconds === 'number') {
        nativeP50s.push(rec.nativeSchedule.p50LagSeconds)
      }
    }

    if (m.health === 'failing') hasFailing = true
    else if (m.health === 'degraded') hasDegraded = true
    else if (m.health === 'healthy') hasHealthy = true
  }

  const deliveryRatioPct = evaluated > 0
    ? Number(((delivered / evaluated) * 100).toFixed(1))
    : null

  let overallHealth = 'pending'
  if (hasFailing) overallHealth = 'failing'
  else if (hasDegraded) overallHealth = 'degraded'
  else if (hasHealthy) overallHealth = 'healthy'

  const nativeScheduleDeliveryRatioPct = nativeDeliveries.length > 0
    ? Number((nativeDeliveries.reduce((a, b) => a + b, 0) / nativeDeliveries.length).toFixed(1))
    : null

  return {
    activeTargets,
    activeSchedules: records.length,
    deliveryRatioPct,
    medianLagSeconds: percentile(p50s, 50),
    p95LagSeconds: percentile(p95s, 95),
    nativeScheduleDeliveryRatioPct,
    nativeScheduleMedianLagSeconds: percentile(nativeP50s, 50),
    overallHealth
  }
}

export function computeShouldDeploy ({
  forceDeploy = false,
  coldStart = false,
  anyDispatchAttempted = false,
  anyHealthTransition = false,
  anyCronChanged = false,
  anyNewIncident = false,
  previousUpdatedAt = null,
  nowInstant = Temporal.Now.instant()
}) {
  if (
    forceDeploy ||
    coldStart ||
    anyDispatchAttempted ||
    anyHealthTransition ||
    anyCronChanged ||
    anyNewIncident
  ) {
    return true
  }

  const nowZdt = toInstant(nowInstant).toZonedDateTimeISO('UTC')
  if (nowZdt.minute === 0) {
    return true
  }

  // Catch hourly rollup even if runner startup crossed into minute 01..04
  if (nowZdt.minute < 5 && typeof previousUpdatedAt === 'string') {
    try {
      const prevZdt = toInstant(previousUpdatedAt).toZonedDateTimeISO('UTC')
      if (
        prevZdt.year !== nowZdt.year ||
        prevZdt.month !== nowZdt.month ||
        prevZdt.day !== nowZdt.day ||
        prevZdt.hour !== nowZdt.hour
      ) {
        return true
      }
    } catch {
      return true
    }
  }

  return false
}

async function writeJson (filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

const SAFE_CNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

async function resolveDefaultSiteUrl (publicDir) {
  try {
    const rawCname = (await readFile(path.join(publicDir, 'CNAME'), 'utf8')).trim().toLowerCase()
    if (
      rawCname &&
      SAFE_CNAME_RE.test(rawCname) &&
      !rawCname.endsWith('.localhost') &&
      !rawCname.endsWith('.local') &&
      !rawCname.endsWith('.internal') &&
      !/^\d+$/.test(rawCname.split('.').at(-1))
    ) {
      return `https://${rawCname}`
    }
  } catch {
    // Fall back to DEFAULT_SITE_URL when CNAME is absent
  }
  return DEFAULT_SITE_URL
}

export async function runBuild (options = {}) {
  const env = options.env ?? process.env
  const rootDir = options.rootDir ?? path.resolve(import.meta.dirname, '..')
  const targetsDir = options.targetsDir ?? path.join(rootDir, 'targets')
  const publicDir = options.publicDir ?? path.join(rootDir, 'public')
  const distDir = options.distDir ?? path.join(rootDir, 'dist')
  const cnameSiteUrl = await resolveDefaultSiteUrl(publicDir)
  const siteUrl = (options.siteUrl ?? env.SITE_URL ?? cnameSiteUrl).replace(/\/+$/, '')
  const siteOrigin = new URL(siteUrl).origin
  const nowInstant = toInstant(options.nowInstant ?? Temporal.Now.instant())
  const nowIso = nowInstant.toString()

  const enableDispatch = options.enableDispatch !== undefined
    ? Boolean(options.enableDispatch)
    : (env.ENABLE_DISPATCH === '1' || env.ENABLE_DISPATCH === 'true')
  const forceDeploy = options.forceDeploy !== undefined
    ? Boolean(options.forceDeploy)
    : (env.FORCE_DEPLOY === '1' || env.FORCE_DEPLOY === 'true' || env.GITHUB_EVENT_NAME === 'push')
  const tickGranularityMinutes = options.tickGranularityMinutes ??
    (env.TICK_WINDOW_MINUTES ? Number.parseInt(env.TICK_WINDOW_MINUTES, 10) : DEFAULT_TICK_GRANULARITY_MINUTES)

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const sleepFn = options.sleepFn
  const hostSpacingMs = options.hostSpacingMs

  // 1. Validate allowlisted targets/*.json manifests
  const targets = await loadTargets(targetsDir, options)

  // 2. Initialize auth provider (GitHub App RS256 -> PAT -> none)
  const authProvider = options.authProvider ?? createAuthProvider({
    env,
    fetchImpl,
    nowInstant
  })

  // 3. Hydrate previous state from live HTTPS GitHub Pages
  const hydrated = await hydrateLiveState({
    env,
    stateUrl: options.stateUrl ?? env.LIVE_STATE_URL ?? `${siteUrl}/api/v1/state.json`,
    allowColdStart: options.allowColdStart,
    fetchImpl,
    sleepFn,
    nowInstant,
    extraAllowedOrigins: [siteOrigin, ...(options.extraAllowedOrigins ?? [])]
  })
  const previousState = hydrated.state

  // 4. Sync optional `# cron: "..."` comments from raw workflow YAMLs with ETag caching
  const nextYamlEtags = {}
  const resolvedCrons = {}
  let anyCronChanged = false

  const yamlTasks = []
  for (const target of targets) {
    for (const wf of target.workflows) {
      yamlTasks.push(async () => {
        const prevSched = previousState.schedules?.[wf.key] ?? {}
        if (!target.active) {
          resolvedCrons[wf.key] = { cron: wf.cron, source: 'manifest', status: 'inactive' }
          if (previousState.etags?.yaml?.[wf.key]) {
            nextYamlEtags[wf.key] = previousState.etags.yaml[wf.key]
          }
          return
        }
        const synced = await syncWorkflowCronDirective(target, wf, {
          fetchImpl,
          cachedEtag: previousState.etags?.yaml?.[wf.key] ?? null,
          lastSyncedCron: prevSched.cronSource === 'yaml_comment' ? prevSched.activeCron : null
        })
        resolvedCrons[wf.key] = synced
        if (synced.etag) {
          nextYamlEtags[wf.key] = synced.etag
        }
        if (prevSched.activeCron && prevSched.activeCron !== synced.cron) {
          anyCronChanged = true
        }
      })
    }
  }
  await runBoundedPool(yamlTasks, 6)

  // 5. Evaluate current UTC slot window & fan out workflow_dispatch calls (when enabled)
  const decisions = await runSchedulerTick({
    targets,
    previousState,
    resolvedCrons,
    enableDispatch,
    nowInstant,
    tickGranularityMinutes,
    dispatchFn: (target, wf) => dispatchWorkflow(target, wf, {
      authProvider,
      fetchImpl,
      sleepFn
    })
  })
  const decisionsByKey = Object.fromEntries(decisions.map(d => [d.key, d]))

  // 6. Audit upstream Workflow Runs delivery & runner lag with ETag caching
  const auditsByKey = await auditAllSchedules({
    targets,
    decisionsByKey,
    previousState,
    authProvider,
    fetchImpl,
    nowInstant,
    hostSpacingMs,
    sleepFn
  })

  // 7. Compile updated schedule ledger & detect transitions
  const nextRunsEtags = {}
  const nextSchedules = {}
  let anyDispatchAttempted = false
  let anyHealthTransition = Object.keys(previousState.schedules ?? {}).length !== decisions.length

  for (const target of targets) {
    for (const wf of target.workflows) {
      const decision = decisionsByKey[wf.key]
      const audit = auditsByKey[wf.key]
      const prev = previousState.schedules?.[wf.key] ?? {}

      if (audit?.etag) {
        nextRunsEtags[wf.key] = audit.etag
      }

      if (decision.dispatchedAttempted) {
        anyDispatchAttempted = true
      }

      const disp = decision.dispatchResult
      const lastDispatchedSlotIso = disp?.ok
        ? decision.evaluation.dueSlotIso
        : (prev.lastDispatchedSlotIso ?? null)
      const lastAttemptedSlotIso = disp
        ? decision.evaluation.dueSlotIso
        : (prev.lastAttemptedSlotIso ?? null)
      const lastOutcome = disp ? disp.outcome : (prev.lastOutcome ?? null)
      const lastBadgeLabel = disp ? disp.badgeLabel : (prev.lastBadgeLabel ?? null)
      const lastMessage = disp ? disp.message : (prev.lastMessage ?? null)
      const lastHttpStatus = disp ? disp.status : (prev.lastHttpStatus ?? null)

      const prevHealth = prev.metrics?.health ?? null
      const nextHealth = audit.metrics?.health ?? 'pending'
      if (prevHealth !== null && prevHealth !== nextHealth) {
        anyHealthTransition = true
      }

      const prevMissed = new Set(prev.recordedMissedSlots ?? [])
      const newlyMissedSlots = (decision.evaluation.missedSlots ?? []).filter(s => !prevMissed.has(s))

      nextSchedules[wf.key] = {
        key: wf.key,
        targetId: target.id,
        owner: target.owner,
        repo: target.repo,
        branch: target.branch,
        description: target.description,
        workflow: wf.workflow,
        file: wf.file,
        active: target.active,
        cron: decision.cron,
        activeCron: decision.cron,
        cronSource: decision.cronSource,
        nextSlotIso: decision.evaluation.nextSlotIso,
        lastEvaluatedSlotIso: decision.evaluation.dueSlotIso ?? prev.lastEvaluatedSlotIso ?? null,
        lastDispatchedSlotIso,
        lastAttemptedSlotIso,
        lastOutcome,
        lastHttpStatus,
        lastBadgeLabel,
        lastMessage,
        dispatchedThisTick: decision.dispatchedAttempted,
        newlyMissedSlots,
        recordedMissedSlots: [...prevMissed, ...newlyMissedSlots].slice(-96),
        auditStatus: audit.auditStatus,
        metrics: audit.metrics,
        nativeSchedule: audit.nativeSchedule,
        cells: audit.cells
      }
    }
  }

  const incidents = deriveIncidents({
    previousIncidents: previousState.incidents ?? [],
    previousSchedules: previousState.schedules ?? {},
    nextSchedules,
    nowInstant,
    siteUrl
  })
  const prevTopIncidentId = previousState.incidents?.[0]?.id ?? null
  const nextTopIncidentId = incidents[0]?.id ?? null
  const anyNewIncident = nextTopIncidentId !== null && nextTopIncidentId !== prevTopIncidentId

  // Strip transient tick-only helper fields before persisting state.json
  const persistedSchedules = {}
  for (const [key, rec] of Object.entries(nextSchedules)) {
    const { dispatchedThisTick, newlyMissedSlots, ...cleanRecord } = rec
    persistedSchedules[key] = cleanRecord
  }

  const summary = computeGlobalSummary(targets, persistedSchedules)
  const nextState = {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: nowIso,
    summary,
    etags: {
      yaml: nextYamlEtags,
      runs: nextRunsEtags
    },
    schedules: persistedSchedules,
    incidents
  }

  const schedulesManifest = buildSchedulesManifest(targets, resolvedCrons, nowIso)
  const statusTargetManifest = buildStatusTargetManifest(siteUrl)

  const shouldDeploy = computeShouldDeploy({
    forceDeploy,
    coldStart: hydrated.coldStart,
    anyDispatchAttempted,
    anyHealthTransition,
    anyCronChanged,
    anyNewIncident,
    previousUpdatedAt: hydrated.coldStart ? null : previousState.updatedAt,
    nowInstant
  })

  // 8. Clean dist/ and emit deterministic static artifacts
  await rm(distDir, { recursive: true, force: true })
  await mkdir(path.join(distDir, 'api', 'v1', 'targets'), { recursive: true })
  await mkdir(path.join(distDir, 'badge'), { recursive: true })

  await writeFile(path.join(distDir, '.nojekyll'), '', 'utf8')
  for (const asset of ['CNAME', 'favicon.svg', 'favicon-32x32.png', 'style.css', 'app.js']) {
    await copyFile(path.join(publicDir, asset), path.join(distDir, asset))
  }

  await writeJson(path.join(distDir, 'api', 'v1', 'schedules.json'), schedulesManifest)
  await writeJson(path.join(distDir, 'api', 'v1', 'state.json'), nextState)
  await writeJson(path.join(distDir, 'api', 'v1', 'status-target.json'), statusTargetManifest)

  // Group schedule telemetry per target for /api/v1/targets/<id>.json and /badge/<id>.svg
  for (const target of targets) {
    const targetSchedules = target.workflows.map(wf => persistedSchedules[wf.key])
    const primaryRecord = targetSchedules[0]
    await writeJson(path.join(distDir, 'api', 'v1', 'targets', `${target.id}.json`), {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: nowIso,
      id: target.id,
      owner: target.owner,
      repo: target.repo,
      branch: target.branch,
      description: target.description,
      active: target.active,
      schedules: targetSchedules
    })
    await writeFile(
      path.join(distDir, 'badge', `${target.id}.svg`),
      buildTargetBadge(primaryRecord),
      'utf8'
    )
  }

  await writeFile(
    path.join(distDir, 'badge', 'global.svg'),
    buildGlobalBadge(summary),
    'utf8'
  )

  await writeFile(
    path.join(distDir, 'feed.xml'),
    buildAtomFeed(incidents, { siteUrl, updatedAt: nowIso }),
    'utf8'
  )
  await writeJson(
    path.join(distDir, 'feed.json'),
    buildJsonFeed(incidents, { siteUrl })
  )

  const indexHtml = renderDashboardHtml({ state: nextState, siteUrl })
  await writeFile(path.join(distDir, 'index.html'), indexHtml, 'utf8')

  const githubOutputPath = options.githubOutputPath ?? env.GITHUB_OUTPUT
  if (githubOutputPath) {
    await appendFile(githubOutputPath, `should_deploy=${shouldDeploy ? 'true' : 'false'}\n`, 'utf8')
  }

  return {
    distDir,
    coldStart: hydrated.coldStart,
    shouldDeploy,
    summary,
    schedulesManifest,
    statusTargetManifest,
    state: nextState
  }
}

/* node:coverage disable */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBuild()
    .then(res => {
      console.log(
        `Built cron.codin.gg dist/ (${res.summary.activeTargets} active targets, should_deploy=${res.shouldDeploy}, cold_start=${res.coldStart}).`
      )
    })
    .catch(err => {
      console.error(`Build failed: ${err.message}`)
      process.exitCode = 1
    })
}
/* node:coverage enable */
