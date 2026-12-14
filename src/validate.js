#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { estimateMinIntervalMinutes, parseCron } from './cron.js'

export const USER_AGENT = 'Mozilla/5.0 (compatible; cron.codin.gg/1.0; +https://cron.codin.gg)'
export const COMMUNITY_MIN_INTERVAL_MINUTES = 5

export const ALLOWED_ORIGINS = Object.freeze([
  'https://api.github.com',
  'https://raw.githubusercontent.com',
  'https://cron.codin.gg'
])

const ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/
const WORKFLOW_FILE_RE = /^[A-Za-z0-9._-]+\.ya?ml$/
const INPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/

export function assertAllowedOrigin (urlString, extraOrigins = []) {
  if (typeof urlString !== 'string') {
    throw new Error('Outbound URL must be a string')
  }
  let parsed
  try {
    parsed = new URL(urlString)
  } catch {
    throw new Error(`Invalid outbound URL: ${urlString}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Outbound URL must use https: ${urlString}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Outbound URL must not include credentials')
  }
  const allowed = new Set([...ALLOWED_ORIGINS, ...extraOrigins])
  if (!allowed.has(parsed.origin)) {
    throw new Error(`Blocked untrusted outbound origin "${parsed.origin}" in ${urlString}`)
  }
  return parsed.toString()
}

function encodeBranchPath (branch) {
  return branch.split('/').map(seg => encodeURIComponent(seg)).join('/')
}

export function buildWorkflowRawUrl ({ owner, repo, branch, file }) {
  const url = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeBranchPath(branch)}/.github/workflows/${encodeURIComponent(file)}`
  return assertAllowedOrigin(url)
}

export function buildDispatchUrl ({ owner, repo, workflow }) {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(String(workflow))}/dispatches`
  return assertAllowedOrigin(url)
}

export function buildRunsUrl ({ owner, repo, workflow, perPage = 30 }) {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(String(workflow))}/runs?per_page=${Number(perPage)}`
  return assertAllowedOrigin(url)
}

export function buildInstallationLookupUrl ({ owner, repo }) {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`
  return assertAllowedOrigin(url)
}

export function buildInstallationTokenUrl (installationId) {
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new Error(`Invalid GitHub App installation ID: ${installationId}`)
  }
  const url = `https://api.github.com/app/installations/${installationId}/access_tokens`
  return assertAllowedOrigin(url)
}

export function validateWorkflowFilename (value, label = 'workflow') {
  if (typeof value !== 'string' || !WORKFLOW_FILE_RE.test(value) || value.includes('..')) {
    throw new Error(`${label} must be a valid .yml/.yaml filename: ${value}`)
  }
  return value
}

function validateInputs (inputs, label) {
  if (inputs === undefined) return {}
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
    throw new Error(`${label}.inputs must be a plain object`)
  }
  const entries = Object.entries(inputs)
  if (entries.length > 10) {
    throw new Error(`${label}.inputs supports at most 10 dispatch inputs`)
  }
  const normalized = {}
  for (const [key, val] of entries) {
    if (!INPUT_KEY_RE.test(key)) {
      throw new Error(`${label}.inputs contains invalid key "${key}"`)
    }
    const t = typeof val
    if (t !== 'string' && t !== 'boolean' && t !== 'number') {
      throw new Error(`${label}.inputs["${key}"] must be a string, boolean, or number`)
    }
    if (t === 'number' && !Number.isFinite(val)) {
      throw new Error(`${label}.inputs["${key}"] must be a finite number`)
    }
    normalized[key] = String(val)
  }
  return normalized
}

export function validateWorkflowEntry (raw, index, options = {}) {
  const minIntervalMinutes = options.minIntervalMinutes ?? COMMUNITY_MIN_INTERVAL_MINUTES
  const label = `workflows[${index}]`

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`)
  }

  let workflow
  if (typeof raw.workflow === 'number') {
    if (!Number.isSafeInteger(raw.workflow) || raw.workflow <= 0) {
      throw new Error(`${label}.workflow numeric ID must be a positive integer`)
    }
    workflow = raw.workflow
  } else if (typeof raw.workflow === 'string') {
    workflow = validateWorkflowFilename(raw.workflow, `${label}.workflow`)
  } else {
    throw new Error(`${label}.workflow must be a .yml/.yaml filename or positive integer ID`)
  }

  const syncFromYamlComment = raw.syncFromYamlComment === undefined ? false : raw.syncFromYamlComment
  if (typeof syncFromYamlComment !== 'boolean') {
    throw new Error(`${label}.syncFromYamlComment must be a boolean`)
  }

  let file = null
  if (raw.file !== undefined) {
    file = validateWorkflowFilename(raw.file, `${label}.file`)
  } else if (typeof workflow === 'string') {
    file = workflow
  }

  if (typeof workflow === 'number' && syncFromYamlComment && !file) {
    throw new Error(`${label}.file is required when workflow is a numeric ID and syncFromYamlComment is true`)
  }

  const parsedCron = parseCron(raw.cron)
  const minInterval = estimateMinIntervalMinutes(parsedCron)
  if (minInterval < minIntervalMinutes) {
    throw new Error(
      `${label}.cron "${parsedCron.expression}" fires every ${minInterval}m, below the ${minIntervalMinutes}m floor`
    )
  }

  const inputs = validateInputs(raw.inputs, label)

  return {
    workflow,
    file,
    cron: parsedCron.expression,
    minIntervalMinutes: minInterval,
    syncFromYamlComment,
    inputs
  }
}

export function makeScheduleKey (targetId, workflow) {
  return `${targetId}::${String(workflow)}`
}

export function validateTargetManifest (manifest, filename = '', options = {}) {
  const prefix = filename ? `${path.basename(filename)}: ` : ''
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`${prefix}Target manifest must be a JSON object`)
  }

  if (typeof manifest.id !== 'string' || !ID_RE.test(manifest.id) || manifest.id.endsWith('-')) {
    throw new Error(`${prefix}Invalid target id "${manifest.id}"`)
  }

  if (typeof manifest.owner !== 'string' || !OWNER_RE.test(manifest.owner)) {
    throw new Error(`${prefix}Invalid GitHub owner "${manifest.owner}"`)
  }

  if (
    typeof manifest.repo !== 'string' ||
    !REPO_RE.test(manifest.repo) ||
    manifest.repo === '.' ||
    manifest.repo === '..' ||
    manifest.repo.includes('..')
  ) {
    throw new Error(`${prefix}Invalid GitHub repository "${manifest.repo}"`)
  }

  if (
    typeof manifest.branch !== 'string' ||
    !BRANCH_RE.test(manifest.branch) ||
    manifest.branch.startsWith('/') ||
    manifest.branch.endsWith('/') ||
    manifest.branch.includes('..') ||
    manifest.branch.includes('//')
  ) {
    throw new Error(`${prefix}Invalid branch "${manifest.branch}"`)
  }

  if (typeof manifest.active !== 'boolean') {
    throw new Error(`${prefix}active must be a boolean`)
  }

  let description = null
  if (manifest.description !== undefined) {
    if (typeof manifest.description !== 'string' || manifest.description.trim().length === 0 || manifest.description.length > 240) {
      throw new Error(`${prefix}description must be a non-empty string <= 240 characters`)
    }
    description = manifest.description.trim()
  }

  if (!Array.isArray(manifest.workflows) || manifest.workflows.length < 1 || manifest.workflows.length > 10) {
    throw new Error(`${prefix}workflows must be a non-empty array (max 10)`)
  }

  const seenWorkflows = new Set()
  const workflows = manifest.workflows.map((entry, idx) => {
    let validated
    try {
      validated = validateWorkflowEntry(entry, idx, options)
    } catch (err) {
      throw new Error(`${prefix}${err.message}`)
    }
    const wfKey = String(validated.workflow)
    if (seenWorkflows.has(wfKey)) {
      throw new Error(`${prefix}Duplicate workflow "${wfKey}" in target "${manifest.id}"`)
    }
    seenWorkflows.add(wfKey)
    return {
      ...validated,
      key: makeScheduleKey(manifest.id, validated.workflow)
    }
  })

  return {
    id: manifest.id,
    owner: manifest.owner,
    repo: manifest.repo,
    branch: manifest.branch,
    description,
    active: manifest.active,
    workflows
  }
}

export async function loadTargets (targetsDir, options = {}) {
  const entries = await readdir(targetsDir)
  const files = entries.filter(f => f.endsWith('.json')).sort()
  if (files.length === 0) {
    throw new Error(`No target manifests found in ${targetsDir}`)
  }

  const seenIds = new Set()
  const seenRepoWorkflows = new Set()
  const targets = []

  for (const file of files) {
    const fullPath = path.join(targetsDir, file)
    const rawText = await readFile(fullPath, 'utf8')
    let parsedJson
    try {
      parsedJson = JSON.parse(rawText)
    } catch (err) {
      throw new Error(`${file}: Invalid JSON (${err.message})`)
    }

    const target = validateTargetManifest(parsedJson, file, options)
    if (seenIds.has(target.id)) {
      throw new Error(`${file}: Duplicate target id "${target.id}"`)
    }
    seenIds.add(target.id)

    for (const wf of target.workflows) {
      const tuple = `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}@${target.branch}::${String(wf.workflow).toLowerCase()}`
      if (seenRepoWorkflows.has(tuple)) {
        throw new Error(`${file}: Duplicate repository workflow schedule "${tuple}"`)
      }
      seenRepoWorkflows.add(tuple)
    }

    targets.push(target)
  }

  return targets
}

export async function runVerifyCli (argv = [], options = {}) {
  const rootDir = options.rootDir || path.resolve(import.meta.dirname, '..')
  const targetsDir = options.targetsDir || path.join(rootDir, 'targets')
  const log = options.log || console.log
  const logErr = options.error || console.error

  try {
    if (argv.length > 0) {
      let workflowCount = 0
      for (const file of argv) {
        const abs = path.resolve(file)
        const raw = JSON.parse(await readFile(abs, 'utf8'))
        const validated = validateTargetManifest(raw, abs, options)
        workflowCount += validated.workflows.length
      }
      log(`Validated ${argv.length} manifest file(s) across ${workflowCount} workflow schedule(s).`)
      return 0
    }

    const targets = await loadTargets(targetsDir, options)
    const workflowCount = targets.reduce((acc, t) => acc + t.workflows.length, 0)
    log(`Validated ${targets.length} target(s) across ${workflowCount} workflow schedule(s).`)
    return 0
  } catch (err) {
    logErr(`Validation failed: ${err.message}`)
    return 1
  }
}

/* node:coverage disable */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerifyCli(process.argv.slice(2)).then(code => {
    process.exitCode = code
  })
}
/* node:coverage enable */
