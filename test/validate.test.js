import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  assertAllowedOrigin,
  buildDispatchUrl,
  buildInstallationLookupUrl,
  buildInstallationTokenUrl,
  buildRunsUrl,
  buildWorkflowRawUrl,
  loadTargets,
  runVerifyCli,
  validateTargetManifest
} from '../src/validate.js'

test('seed targets/* validate cleanly via loadTargets and runVerifyCli', async () => {
  const targetsDir = path.resolve(import.meta.dirname, '..', 'targets')
  const targets = await loadTargets(targetsDir)
  assert.equal(targets.length, 4)

  const logs = []
  const code = await runVerifyCli([], {
    targetsDir,
    log: msg => logs.push(msg)
  })
  assert.equal(code, 0)
  assert.match(logs[0], /Validated 4 target\(s\) across 4 workflow schedule\(s\)/)
})

test('fixed-origin URL builders enforce strict HTTPS allowlist and reject SSRF attempts', () => {
  assert.equal(
    buildWorkflowRawUrl({ owner: 'codin-gg', repo: 'status.codin.gg', branch: 'release/v1', file: 'cron.yml' }),
    'https://raw.githubusercontent.com/codin-gg/status.codin.gg/release/v1/.github/workflows/cron.yml'
  )
  assert.equal(
    buildDispatchUrl({ owner: 'codin-gg', repo: 'status.codin.gg', workflow: 12849102 }),
    'https://api.github.com/repos/codin-gg/status.codin.gg/actions/workflows/12849102/dispatches'
  )
  assert.equal(
    buildRunsUrl({ owner: 'codin-gg', repo: 'status.codin.gg', workflow: 'cron.yml', perPage: 30 }),
    'https://api.github.com/repos/codin-gg/status.codin.gg/actions/workflows/cron.yml/runs?per_page=30'
  )
  assert.equal(
    buildInstallationLookupUrl({ owner: 'codin-gg', repo: 'status.codin.gg' }),
    'https://api.github.com/repos/codin-gg/status.codin.gg/installation'
  )
  assert.equal(
    buildInstallationTokenUrl(998877),
    'https://api.github.com/app/installations/998877/access_tokens'
  )

  assert.throws(() => buildInstallationTokenUrl(0), /Invalid GitHub App installation ID/)
  assert.throws(() => assertAllowedOrigin(123), /must be a string/)
  assert.throws(() => assertAllowedOrigin('not a url'), /Invalid outbound URL/)
  assert.throws(() => assertAllowedOrigin('http://api.github.com/repos'), /must use https/)
  assert.throws(() => assertAllowedOrigin('https://user:pass@api.github.com/repos'), /must not include credentials/)
  assert.throws(() => assertAllowedOrigin('https://evil.example.com/api'), /Blocked untrusted outbound origin/)
})

test('validateTargetManifest accepts numeric workflow IDs with file and normalizes inputs', () => {
  const validated = validateTargetManifest({
    id: 'alice-demo',
    owner: 'alice',
    repo: 'demo_repo.1',
    branch: 'release/2026',
    description: '  Demo target  ',
    active: true,
    workflows: [
      {
        workflow: 12849102,
        file: 'cron.yaml',
        cron: '*/10 * * * *',
        syncFromYamlComment: true,
        inputs: { environment: 'prod', dry_run: false, count: 3 }
      }
    ]
  }, 'alice-demo.json')

  assert.equal(validated.description, 'Demo target')
  assert.equal(validated.workflows[0].workflow, 12849102)
  assert.equal(validated.workflows[0].file, 'cron.yaml')
  assert.deepEqual(validated.workflows[0].inputs, {
    environment: 'prod',
    dry_run: 'false',
    count: '3'
  })
})

test('validateTargetManifest rejects invalid identifiers, cadence < 5m, and path traversal', () => {
  const base = {
    id: 'valid-id',
    owner: 'codin-gg',
    repo: 'demo',
    branch: 'main',
    active: true,
    workflows: [{ workflow: 'cron.yml', cron: '*/5 * * * *' }]
  }

  assert.throws(() => validateTargetManifest(null), /must be a JSON object/)
  assert.throws(() => validateTargetManifest({ ...base, id: 'UPPERCASE' }), /Invalid target id/)
  assert.throws(() => validateTargetManifest({ ...base, id: 'trailing-' }), /Invalid target id/)
  assert.throws(() => validateTargetManifest({ ...base, owner: '-badowner' }), /Invalid GitHub owner/)
  assert.throws(() => validateTargetManifest({ ...base, repo: '..' }), /Invalid GitHub repository/)
  assert.throws(() => validateTargetManifest({ ...base, repo: 'foo/bar' }), /Invalid GitHub repository/)
  assert.throws(() => validateTargetManifest({ ...base, branch: '/main' }), /Invalid branch/)
  assert.throws(() => validateTargetManifest({ ...base, branch: 'main/' }), /Invalid branch/)
  assert.throws(() => validateTargetManifest({ ...base, branch: 'a..b' }), /Invalid branch/)
  assert.throws(() => validateTargetManifest({ ...base, branch: 'a//b' }), /Invalid branch/)
  assert.throws(() => validateTargetManifest({ ...base, active: 'yes' }), /active must be a boolean/)
  assert.throws(() => validateTargetManifest({ ...base, description: '   ' }), /description must be/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [] }), /non-empty array/)

  // Workflow entry edge cases
  assert.throws(() => validateTargetManifest({ ...base, workflows: [null] }), /must be an object/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: -1, cron: '*/5 * * * *' }] }), /positive integer/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: 'cron.txt', cron: '*/5 * * * *' }] }), /valid \.yml\/\.yaml/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: {}, cron: '*/5 * * * *' }] }), /\.yml\/\.yaml filename or positive integer/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: 'a.yml', cron: '*/5 * * * *', syncFromYamlComment: 'true' }] }), /must be a boolean/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: 42, cron: '*/5 * * * *', syncFromYamlComment: true }] }), /file is required/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: 'a.yml', cron: '*/2 * * * *' }] }), /below the 5m floor/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: 'a.yml', cron: '*/5 * * * *', inputs: [] }] }), /plain object/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: 'a.yml', cron: '*/5 * * * *', inputs: { 'bad key': 'x' } }] }), /invalid key/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: 'a.yml', cron: '*/5 * * * *', inputs: { k: {} } }] }), /string, boolean, or number/)
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: 'a.yml', cron: '*/5 * * * *', inputs: { k: Infinity } }] }), /finite number/)
  const elevenInputs = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v']))
  assert.throws(() => validateTargetManifest({ ...base, workflows: [{ workflow: 'a.yml', cron: '*/5 * * * *', inputs: elevenInputs }] }), /at most 10/)
  assert.throws(() => validateTargetManifest({
    ...base,
    workflows: [
      { workflow: 'cron.yml', cron: '*/5 * * * *' },
      { workflow: 'cron.yml', cron: '*/15 * * * *' }
    ]
  }), /Duplicate workflow/)
})

test('loadTargets and runVerifyCli detect duplicate IDs, duplicate schedules, invalid JSON, and explicit file args', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cron-validate-'))
  try {
    // Empty dir
    await assert.rejects(() => loadTargets(tmp), /No target manifests found/)

    // Invalid JSON
    const badJsonFile = path.join(tmp, 'bad.json')
    await writeFile(badJsonFile, '{invalid', 'utf8')
    await assert.rejects(() => loadTargets(tmp), /Invalid JSON/)

    const errs = []
    const errCode = await runVerifyCli([], { targetsDir: tmp, error: m => errs.push(m) })
    assert.equal(errCode, 1)
    assert.match(errs[0], /Validation failed/)
    await rm(badJsonFile)

    // Explicit valid file via argv
    const f1 = path.join(tmp, 'one.json')
    await writeFile(f1, JSON.stringify({
      id: 'one-target',
      owner: 'alice',
      repo: 'one',
      branch: 'main',
      active: true,
      workflows: [{ workflow: 'a.yml', cron: '*/5 * * * *' }]
    }), 'utf8')

    const logs = []
    const okCode = await runVerifyCli([f1], { log: m => logs.push(m) })
    assert.equal(okCode, 0)
    assert.match(logs[0], /Validated 1 manifest file/)

    // Duplicate ID
    const f2 = path.join(tmp, 'two.json')
    await writeFile(f2, JSON.stringify({
      id: 'one-target',
      owner: 'bob',
      repo: 'two',
      branch: 'main',
      active: true,
      workflows: [{ workflow: 'a.yml', cron: '*/5 * * * *' }]
    }), 'utf8')
    await assert.rejects(() => loadTargets(tmp), /Duplicate target id/)

    // Duplicate owner/repo/branch/workflow tuple
    await writeFile(f2, JSON.stringify({
      id: 'two-target',
      owner: 'ALICE',
      repo: 'ONE',
      branch: 'main',
      active: true,
      workflows: [{ workflow: 'A.yml', cron: '*/15 * * * *' }]
    }), 'utf8')
    await assert.rejects(() => loadTargets(tmp), /Duplicate repository workflow schedule/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
