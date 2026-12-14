import assert from 'node:assert/strict'
import test from 'node:test'
import { buildManifestPreview } from '../public/app.js'
import { CSP_DIRECTIVE, renderDashboardHtml } from '../src/render.js'
import { createEmptyState } from '../src/state.js'

test('renderDashboardHtml emits strict CSP, BRAND.md masthead, status backlink, feeds, and zero inline styles/scripts', () => {
  const state = createEmptyState('2026-12-14T12:00:00Z')
  state.summary = {
    activeTargets: 2,
    activeSchedules: 2,
    deliveryRatioPct: 99.5,
    medianLagSeconds: 14,
    p95LagSeconds: 32,
    overallHealth: 'healthy'
  }
  state.schedules = {
    'codin-gg-status::cron.yml': {
      key: 'codin-gg-status::cron.yml',
      targetId: 'codin-gg-status',
      owner: 'codin-gg',
      repo: 'status.codin.gg',
      branch: 'main',
      description: '15-minute ecosystem probes',
      workflow: 'cron.yml',
      active: true,
      cron: '*/15 * * * *',
      cronSource: 'yaml_comment',
      nextSlotIso: '2026-12-14T12:15:00Z',
      lastDispatchedSlotIso: '2026-12-14T12:00:00Z',
      lastBadgeLabel: '204 OK',
      lastMessage: 'Dispatched into GitHub Actions active webhook queue',
      metrics: {
        evaluatedSlots: 10,
        deliveredSlots: 10,
        deliveryRatioPct: 100,
        p50LagSeconds: 14,
        p95LagSeconds: 22,
        health: 'healthy'
      },
      nativeSchedule: {
        deliveryRatioPct: 30,
        p50LagSeconds: 290
      },
      cells: [{ slotIso: '2026-12-14T12:00:00Z', state: 'on_time', lagSeconds: 14 }]
    },
    'paused-demo::cron.yml': {
      key: 'paused-demo::cron.yml',
      targetId: 'paused-demo',
      owner: 'alice',
      repo: 'paused',
      branch: 'main',
      workflow: 'cron.yml',
      active: false,
      cron: '0 * * * *',
      cronSource: 'manifest',
      nextSlotIso: null,
      metrics: { health: 'inactive' },
      cells: []
    }
  }
  state.incidents = [
    {
      id: 'urn:cron.codin.gg:recovered:1',
      title: '[RECOVERED] codin-gg/status.codin.gg',
      summary: 'Accepted HTTP 204.',
      url: 'https://cron.codin.gg/#target-codin-gg-status',
      publishedAt: '2026-12-14T12:00:05Z'
    }
  ]

  const html = renderDashboardHtml({ state })

  assert.ok(html.includes(CSP_DIRECTIVE))
  assert.match(html, /<link rel="status" href="https:\/\/status\.codin\.gg">/)
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg">/)
  assert.match(html, /<link rel="alternate icon" type="image\/png" sizes="32x32" href="\/favicon-32x32\.png">/)
  assert.match(html, /<link rel="alternate" type="application\/atom\+xml"/)
  assert.match(html, /<link rel="alternate" type="application\/feed\+json"/)
  assert.match(html, /DETERMINISTIC WORKFLOW SCHEDULER/)
  assert.match(html, /YAML #cron/)
  assert.match(html, /Native schedule: 30% delivered/)
  assert.match(html, /Recent Dispatch Incidents &amp; Recoveries/)

  // Enforce zero inline style attributes and zero inline scripts
  assert.doesNotMatch(html, /\sstyle=/)
  const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/g) || []
  assert.deepEqual(scriptTags, ['<script type="module" src="./app.js"></script>'])

  // Empty state renders cleanly
  const emptyHtml = renderDashboardHtml({ state: createEmptyState('2026-12-14T12:00:00Z') })
  assert.match(emptyHtml, /No target schedules registered yet/)
})

test('buildManifestPreview generates valid target JSON and GitHub PR link', () => {
  const preview = buildManifestPreview({
    owner: 'Alice',
    repo: 'Cool.Repo',
    branch: 'main',
    workflow: 'cron.yml',
    cron: '*/15 * * * *'
  })
  assert.equal(preview.filename, 'targets/alice-cool-repo.json')
  const parsed = JSON.parse(preview.json)
  assert.equal(parsed.id, 'alice-cool-repo')
  assert.equal(parsed.owner, 'Alice')
  assert.equal(parsed.repo, 'Cool.Repo')
  assert.match(preview.prUrl, /^https:\/\/github\.com\/codin-gg\/cron\.codin\.gg\/new\/main\?/)
})
