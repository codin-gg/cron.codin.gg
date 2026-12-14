import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildStatusTargetManifest, computeShouldDeploy, runBuild } from '../src/build.js'

function mockResponse (status, body = {}, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    status,
    headers: { get: k => lower[k.toLowerCase()] ?? null },
    async json () { return typeof body === 'string' ? JSON.parse(body) : body },
    async text () { return typeof body === 'string' ? body : JSON.stringify(body) }
  }
}

test('computeShouldDeploy gates GitHub Pages deploys to dispatches, transitions, hourly rollups, or explicit force', () => {
  assert.equal(computeShouldDeploy({ nowInstant: '2026-12-14T08:10:15Z' }), false)
  assert.equal(computeShouldDeploy({ forceDeploy: true, nowInstant: '2026-12-14T08:10:15Z' }), true)
  assert.equal(computeShouldDeploy({ coldStart: true, nowInstant: '2026-12-14T08:10:15Z' }), true)
  assert.equal(computeShouldDeploy({ anyDispatchAttempted: true, nowInstant: '2026-12-14T08:10:15Z' }), true)
  assert.equal(computeShouldDeploy({ anyHealthTransition: true, nowInstant: '2026-12-14T08:10:15Z' }), true)
  assert.equal(computeShouldDeploy({ anyCronChanged: true, nowInstant: '2026-12-14T08:10:15Z' }), true)
  assert.equal(computeShouldDeploy({ anyNewIncident: true, nowInstant: '2026-12-14T08:10:15Z' }), true)

  // Hourly rollup at minute === 0
  assert.equal(computeShouldDeploy({ nowInstant: '2026-12-14T09:00:25Z' }), true)

  // Hourly rollup when runner booted slightly past :00 (:02) and last deploy was previous hour
  assert.equal(
    computeShouldDeploy({
      previousUpdatedAt: '2026-12-14T08:45:10Z',
      nowInstant: '2026-12-14T09:02:05Z'
    }),
    true
  )

  // Already deployed in current hour at :00, quiet tick at :03 skips
  assert.equal(
    computeShouldDeploy({
      previousUpdatedAt: '2026-12-14T09:00:18Z',
      nowInstant: '2026-12-14T09:03:05Z'
    }),
    false
  )
})

test('buildStatusTargetManifest matches status.codin.gg registry schema conventions', () => {
  const manifest = buildStatusTargetManifest('https://cron.codin.gg')
  assert.equal(manifest.name, 'cron.codin.gg')
  assert.equal(manifest.url, 'https://cron.codin.gg')
  assert.equal(manifest.issues, 'https://github.com/codin-gg/cron.codin.gg/issues')
  assert.deepEqual(manifest.tags, ['codin.gg', 'cron', 'infra'])
  assert.equal(manifest.checks.length, 2)
  assert.equal(manifest.checks[1].expectBody, '"schemaVersion"')
})

test('runBuild executes full stateless pipeline, writes all dist/ artifacts, and gates quiet ticks', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cron-build-'))
  const targetsDir = path.join(tmp, 'targets')
  const distDir = path.join(tmp, 'dist')
  const ghOut = path.join(tmp, 'github_output.txt')
  const rootDir = path.resolve(import.meta.dirname, '..')
  const publicDir = path.join(rootDir, 'public')

  try {
    await rm(targetsDir, { recursive: true, force: true })
    await writeFile(path.join(tmp, 'dummy'), '', 'utf8')
    await import('node:fs/promises').then(fs => fs.mkdir(targetsDir, { recursive: true }))

    await writeFile(path.join(targetsDir, 'codin-gg-status.json'), JSON.stringify({
      id: 'codin-gg-status',
      owner: 'codin-gg',
      repo: 'status.codin.gg',
      branch: 'main',
      description: 'Status probes',
      active: true,
      workflows: [
        {
          workflow: 'cron.yml',
          cron: '*/15 * * * *',
          syncFromYamlComment: true,
          inputs: {}
        }
      ]
    }), 'utf8')

    await writeFile(path.join(targetsDir, 'paused-repo.json'), JSON.stringify({
      id: 'paused-repo',
      owner: 'codin-gg',
      repo: 'paused.codin.gg',
      branch: 'main',
      active: false,
      workflows: [
        {
          workflow: 'cron.yml',
          cron: '0 * * * *',
          syncFromYamlComment: true
        }
      ]
    }), 'utf8')

    // Put an orphan file in dist/ to verify clean rm()
    await import('node:fs/promises').then(fs => fs.mkdir(distDir, { recursive: true }))
    await writeFile(path.join(distDir, 'orphan.txt'), 'stale', 'utf8')

    // Run 1: Cold start (404 on state.json) at 08:15:12Z -> dispatches cron.yml, emits dist/
    const run1 = await runBuild({
      rootDir,
      publicDir,
      targetsDir,
      distDir,
      githubOutputPath: ghOut,
      enableDispatch: true,
      forceDeploy: false,
      nowInstant: '2026-12-14T08:15:12Z',
      hostSpacingMs: 0,
      sleepFn: async () => {},
      authProvider: {
        mode: 'github_app',
        async getTokenForRepo () {
          return { ok: true, mode: 'github_app', token: 'ghs_test_token', installationId: 1 }
        }
      },
      fetchImpl: async (url, init) => {
        if (url.startsWith('https://cron.codin.gg/api/v1/state.json')) {
          return mockResponse(404)
        }
        if (url.startsWith('https://raw.githubusercontent.com/')) {
          return mockResponse(200, 'on:\n  workflow_dispatch: # cron: "*/15 * * * *"\n', { etag: '"yaml-e1"' })
        }
        if (url.endsWith('/dispatches') && init?.method === 'POST') {
          return mockResponse(204, '')
        }
        if (url.includes('/runs?per_page=30')) {
          return mockResponse(200, {
            workflow_runs: [
              { id: 700, event: 'workflow_dispatch', run_started_at: '2026-12-14T08:00:09Z' },
              { id: 701, event: 'schedule', run_started_at: '2026-12-14T08:03:00Z' }
            ]
          }, { etag: '"runs-e1"' })
        }
        throw new Error(`Unexpected URL: ${url}`)
      }
    })

    assert.equal(run1.coldStart, true)
    assert.equal(run1.shouldDeploy, true)
    assert.equal(run1.summary.activeTargets, 1)
    assert.equal(run1.summary.overallHealth, 'healthy')

    // Orphan removed & all canonical static files exist
    await assert.rejects(() => access(path.join(distDir, 'orphan.txt')))
    for (const rel of [
      '.nojekyll',
      'CNAME',
      'favicon.svg',
      'favicon-32x32.png',
      'style.css',
      'app.js',
      'index.html',
      'feed.xml',
      'feed.json',
      'badge/global.svg',
      'badge/codin-gg-status.svg',
      'badge/paused-repo.svg',
      'api/v1/schedules.json',
      'api/v1/state.json',
      'api/v1/status-target.json',
      'api/v1/targets/codin-gg-status.json'
    ]) {
      await access(path.join(distDir, rel))
    }

    const hydratedStateJson = JSON.parse(await readFile(path.join(distDir, 'api/v1/state.json'), 'utf8'))
    assert.equal(
      hydratedStateJson.schedules['codin-gg-status::cron.yml'].lastDispatchedSlotIso,
      '2026-12-14T08:15:00Z'
    )

    // Run 2: Quiet 5-minute sub-tick at 08:20:10Z hydrating Run 1's state.json ->
    // 0 dispatches (already_dispatched), ETag 304 on YAML and Runs -> shouldDeploy = false!
    let dispatchesOnRun2 = 0
    const run2 = await runBuild({
      rootDir,
      publicDir,
      targetsDir,
      distDir,
      githubOutputPath: ghOut,
      enableDispatch: true,
      forceDeploy: false,
      nowInstant: '2026-12-14T08:20:10Z',
      hostSpacingMs: 0,
      sleepFn: async () => {},
      authProvider: {
        mode: 'github_app',
        async getTokenForRepo () {
          return { ok: true, mode: 'github_app', token: 'ghs_test_token', installationId: 1 }
        }
      },
      fetchImpl: async (url, init) => {
        if (url.startsWith('https://cron.codin.gg/api/v1/state.json')) {
          return mockResponse(200, hydratedStateJson)
        }
        if (url.startsWith('https://raw.githubusercontent.com/')) {
          return mockResponse(304, '', { etag: '"yaml-e1"' })
        }
        if (url.endsWith('/dispatches') && init?.method === 'POST') {
          dispatchesOnRun2++
          return mockResponse(204, '')
        }
        if (url.includes('/runs?per_page=30')) {
          return mockResponse(304, {}, { etag: '"runs-e1"' })
        }
        throw new Error(`Unexpected URL: ${url}`)
      }
    })

    assert.equal(dispatchesOnRun2, 0)
    assert.equal(run2.coldStart, false)
    assert.equal(run2.shouldDeploy, false)

    const outLines = (await readFile(ghOut, 'utf8')).trim().split('\n')
    assert.deepEqual(outLines, ['should_deploy=true', 'should_deploy=false'])
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
