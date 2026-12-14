import { toInstant } from './cron.js'
import { assertAllowedOrigin, USER_AGENT } from './validate.js'

export const SCHEMA_VERSION = 1
export const DEFAULT_LIVE_STATE_URL = 'https://cron.codin.gg/api/v1/state.json'

function defaultSleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function createEmptyState (nowInstant = Temporal.Now.instant()) {
  const iso = toInstant(nowInstant).toString()
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: iso,
    summary: {
      activeTargets: 0,
      activeSchedules: 0,
      deliveryRatioPct: null,
      medianLagSeconds: null,
      p95LagSeconds: null,
      nativeScheduleDeliveryRatioPct: null,
      nativeScheduleMedianLagSeconds: null,
      overallHealth: 'pending'
    },
    etags: {
      yaml: {},
      runs: {}
    },
    schedules: {},
    incidents: []
  }
}

export function normalizeHydratedState (raw, nowInstant = Temporal.Now.instant()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Hydrated state payload must be a JSON object')
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Unsupported hydrated state schemaVersion: ${raw.schemaVersion}`)
  }

  const base = createEmptyState(nowInstant)
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
    summary: (raw.summary && typeof raw.summary === 'object' && !Array.isArray(raw.summary))
      ? { ...base.summary, ...raw.summary }
      : base.summary,
    etags: {
      yaml: (raw.etags?.yaml && typeof raw.etags.yaml === 'object') ? { ...raw.etags.yaml } : {},
      runs: (raw.etags?.runs && typeof raw.etags.runs === 'object') ? { ...raw.etags.runs } : {}
    },
    schedules: (raw.schedules && typeof raw.schedules === 'object' && !Array.isArray(raw.schedules))
      ? { ...raw.schedules }
      : {},
    incidents: Array.isArray(raw.incidents) ? [...raw.incidents] : []
  }
}

function appendCacheBuster (urlString, epochMs, extraAllowedOrigins = []) {
  const safeBase = assertAllowedOrigin(urlString, extraAllowedOrigins)
  const parsed = new URL(safeBase)
  parsed.searchParams.set('cb', String(epochMs))
  return parsed.toString()
}

function isRetryableStatus (status) {
  return status === 429 || status === 502 || status === 503 || status === 504
}

export async function hydrateLiveState (options = {}) {
  const env = options.env ?? process.env
  const nowInstant = toInstant(options.nowInstant ?? Temporal.Now.instant())
  const stateUrl = options.stateUrl ?? env.LIVE_STATE_URL ?? DEFAULT_LIVE_STATE_URL
  const allowColdStart = options.allowColdStart !== undefined
    ? Boolean(options.allowColdStart)
    : (env.ALLOW_COLD_START === '1' || env.ALLOW_COLD_START === 'true')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 10_000
  const retryDelayMs = options.retryDelayMs ?? 1500
  const sleepFn = options.sleepFn ?? defaultSleep
  const extraAllowedOrigins = options.extraAllowedOrigins ?? []

  const requestUrl = appendCacheBuster(stateUrl, nowInstant.epochMilliseconds, extraAllowedOrigins)

  let lastError = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res
    try {
      res = await fetchImpl(requestUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          accept: 'application/json',
          'cache-control': 'no-cache, no-store, max-age=0',
          pragma: 'no-cache',
          'user-agent': options.userAgent ?? USER_AGENT
        }
      })
    } catch (err) {
      lastError = new Error(`Live state hydration network error: ${err?.message || 'request failed'}`)
      if (attempt === 1) {
        await sleepFn(retryDelayMs)
        continue
      }
      break
    }

    if (res.status === 404) {
      return {
        coldStart: true,
        reason: 'http_404',
        state: createEmptyState(nowInstant)
      }
    }

    if (res.status === 200) {
      let parsed
      try {
        parsed = await res.json()
        const normalized = normalizeHydratedState(parsed, nowInstant)
        return {
          coldStart: false,
          reason: 'hydrated_live',
          state: normalized
        }
      } catch (err) {
        lastError = new Error(`Corrupt live state JSON from ${stateUrl}: ${err.message}`)
        break
      }
    }

    if (isRetryableStatus(res.status) && attempt === 1) {
      await sleepFn(retryDelayMs)
      continue
    }

    lastError = new Error(`Live state hydration failed with HTTP ${res.status} from ${stateUrl}`)
    break
  }

  if (allowColdStart) {
    return {
      coldStart: true,
      reason: 'allow_cold_start_override',
      warning: lastError?.message ?? 'Fallback cold start',
      state: createEmptyState(nowInstant)
    }
  }

  throw lastError ?? new Error(`Live state hydration failed from ${stateUrl}`)
}
