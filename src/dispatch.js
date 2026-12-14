import { buildDispatchUrl, USER_AGENT } from './validate.js'

function defaultSleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function classifyDispatchStatus (status) {
  if (status === 204) {
    return {
      ok: true,
      status: 204,
      outcome: 'dispatched',
      badgeLabel: '204 OK',
      retryable: false,
      message: 'Dispatched into GitHub Actions active webhook queue'
    }
  }

  if (status === 401 || status === 403) {
    return {
      ok: false,
      status,
      outcome: 'unauthorized',
      badgeLabel: `${status} AUTH`,
      retryable: false,
      message: 'GitHub App uninstalled or suspended, or token missing Actions: write permission'
    }
  }

  if (status === 404) {
    return {
      ok: false,
      status: 404,
      outcome: 'not_found',
      badgeLabel: '404 MISSING',
      retryable: false,
      message: 'Repository or workflow file not found, or App not installed on this repo (tip: use a numeric workflow ID to survive YAML renames)'
    }
  }

  if (status === 422) {
    return {
      ok: false,
      status: 422,
      outcome: 'misconfigured_workflow',
      badgeLabel: '422 YAML',
      retryable: false,
      message: 'Target branch missing, invalid workflow YAML syntax, or missing on: workflow_dispatch trigger/inputs'
    }
  }

  if (status === 429 || (typeof status === 'number' && status >= 500)) {
    return {
      ok: false,
      status,
      outcome: 'transient_error',
      badgeLabel: `${status} ERR`,
      retryable: true,
      message: `Upstream GitHub API returned transient HTTP ${status}`
    }
  }

  if (status === null || status === undefined) {
    return {
      ok: false,
      status: null,
      outcome: 'transient_error',
      badgeLabel: 'TIMEOUT',
      retryable: true,
      message: 'Network timeout or transport error contacting api.github.com'
    }
  }

  return {
    ok: false,
    status,
    outcome: 'misconfigured_workflow',
    badgeLabel: `${status} REJECTED`,
    retryable: false,
    message: `Unexpected HTTP ${status} response from workflow_dispatch endpoint`
  }
}

function mapAuthFailureToDispatch (authResult) {
  if (authResult.category === 'not_found') {
    return {
      ok: false,
      status: authResult.status ?? 404,
      outcome: 'not_found',
      badgeLabel: '404 MISSING',
      attempts: 0,
      message: authResult.message
    }
  }
  if (authResult.category === 'transient_error') {
    return {
      ok: false,
      status: authResult.status ?? null,
      outcome: 'transient_error',
      badgeLabel: authResult.status ? `${authResult.status} ERR` : 'TIMEOUT',
      attempts: 1,
      message: authResult.message
    }
  }
  return {
    ok: false,
    status: authResult.status ?? 401,
    outcome: 'unauthorized',
    badgeLabel: authResult.status ? `${authResult.status} AUTH` : 'NO AUTH',
    attempts: 0,
    message: authResult.message
  }
}

export async function dispatchWorkflow (target, workflowEntry, options = {}) {
  const authProvider = options.authProvider
  if (!authProvider || typeof authProvider.getTokenForRepo !== 'function') {
    throw new Error('dispatchWorkflow requires an authProvider with getTokenForRepo()')
  }

  const authResult = await authProvider.getTokenForRepo({
    owner: target.owner,
    repo: target.repo
  })
  if (!authResult.ok) {
    return mapAuthFailureToDispatch(authResult)
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 10_000
  const retryDelayMs = options.retryDelayMs ?? 1200
  const sleepFn = options.sleepFn ?? defaultSleep
  const userAgent = options.userAgent ?? USER_AGENT

  const url = buildDispatchUrl({
    owner: target.owner,
    repo: target.repo,
    workflow: workflowEntry.workflow
  })

  const body = JSON.stringify({
    ref: target.branch,
    inputs: workflowEntry.inputs ?? {}
  })

  for (let attempt = 1; attempt <= 2; attempt++) {
    let res
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${authResult.token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'content-type': 'application/json',
          'user-agent': userAgent
        },
        body
      })
    } catch (err) {
      if (attempt === 1) {
        await sleepFn(retryDelayMs)
        continue
      }
      const classified = classifyDispatchStatus(null)
      return {
        ok: false,
        status: null,
        outcome: classified.outcome,
        badgeLabel: classified.badgeLabel,
        attempts: attempt,
        message: err?.message || classified.message
      }
    }

    const classified = classifyDispatchStatus(res.status)
    if (classified.retryable && attempt === 1) {
      await sleepFn(retryDelayMs)
      continue
    }

    return {
      ok: classified.ok,
      status: classified.status,
      outcome: classified.outcome,
      badgeLabel: classified.badgeLabel,
      attempts: attempt,
      message: classified.message
    }
  }
}
