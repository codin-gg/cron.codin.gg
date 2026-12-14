import { escapeXml, formatLagShort, formatPctShort } from './badge.js'

export const CSP_DIRECTIVE = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'"

function formatUtcDisplay (isoString) {
  if (!isoString || typeof isoString !== 'string') return '—'
  return isoString.replace('T', ' ').replace(/\.\d+Z$/, 'Z').replace(/Z$/, ' UTC')
}

function renderSparkbarHtml (cells = []) {
  const padded = cells.length >= 96
    ? cells.slice(-96)
    : [
        ...Array.from({ length: 96 - cells.length }, () => ({ state: 'untracked', slotIso: null })),
        ...cells
      ]

  const spans = padded.map(cell => {
    const state = cell?.state || 'untracked'
    const lag = typeof cell?.lagSeconds === 'number' ? ` (${cell.lagSeconds}s lag)` : ''
    const tip = cell?.slotIso ? `${cell.slotIso} — ${state}${lag}` : 'Untracked slot'
    return `<span class="spark-cell is-${escapeXml(state)}" title="${escapeXml(tip)}"></span>`
  }).join('')

  return `<div class="sparkbar" role="img" aria-label="Rolling 96-slot delivery sparkbar">${spans}</div>`
}

function renderScheduleRow (record, siteUrl) {
  const repoSlug = `${record.owner}/${record.repo}`
  const repoUrl = `https://github.com/${encodeURIComponent(record.owner)}/${encodeURIComponent(record.repo)}`
  const health = record.active === false ? 'inactive' : (record.metrics?.health || 'pending')
  const sourceLabel = record.cronSource === 'yaml_comment' ? 'YAML #cron' : 'manifest'
  const sourceClass = record.cronSource === 'yaml_comment' ? 'tag-chip is-yaml' : 'tag-chip'

  const dispatchBadge = record.lastBadgeLabel || (record.active === false ? 'PAUSED' : 'PENDING')
  const pct = formatPctShort(record.metrics?.deliveryRatioPct) || '—'
  const p50 = formatLagShort(record.metrics?.p50LagSeconds) || '—'
  const p95 = formatLagShort(record.metrics?.p95LagSeconds) || '—'

  const badgeUrl = `${siteUrl}/badge/${encodeURIComponent(record.targetId)}.svg`
  const badgeMarkdown = `[![cron](${badgeUrl})](${siteUrl}/#target-${encodeURIComponent(record.targetId)})`
  const targetJsonPath = `./api/v1/targets/${encodeURIComponent(record.targetId)}.json`

  const nativeBench = record.nativeSchedule
    ? `<div class="benchmark-note">Native schedule: ${escapeXml(formatPctShort(record.nativeSchedule.deliveryRatioPct) || '—')} delivered · p50 ${escapeXml(formatLagShort(record.nativeSchedule.p50LagSeconds) || '—')}</div>`
    : ''

  const searchTokens = [
    record.targetId,
    repoSlug,
    String(record.workflow),
    record.branch,
    record.cron,
    record.description || '',
    dispatchBadge,
    health
  ].join(' ')

  return [
    `            <tr id="target-${escapeXml(record.targetId)}" class="schedule-row" data-schedule-row data-health="${escapeXml(health)}" data-search="${escapeXml(searchTokens)}">`,
    '              <td>',
    `                <a class="repo-title" href="${escapeXml(repoUrl)}" target="_blank" rel="noopener noreferrer">${escapeXml(repoSlug)}</a>`,
    `                <div class="wf-sub">${escapeXml(String(record.workflow))} · @${escapeXml(record.branch)}</div>`,
    record.description ? `                <div class="target-desc">${escapeXml(record.description)}</div>` : '',
    '                <details class="row-details">',
    '                  <summary>Badge &amp; Diagnostics</summary>',
    '                  <div class="row-details-panel">',
    `                    <div class="detail-kv"><strong>Status:</strong> ${escapeXml(record.lastMessage || 'Awaiting next matching UTC cron window.')}</div>`,
    `                    <div class="detail-kv"><strong>Last Dispatched Slot:</strong> ${escapeXml(record.lastDispatchedSlotIso || '—')}</div>`,
    `                    <div class="detail-kv"><strong>Badge Markdown:</strong> <code>${escapeXml(badgeMarkdown)}</code></div>`,
    '                    <div class="detail-actions">',
    `                      <button class="action-btn" type="button" data-copy="${escapeXml(badgeMarkdown)}">Copy Badge Markdown</button>`,
    `                      <a class="action-btn" href="${escapeXml(targetJsonPath)}">Target JSON</a>`,
    '                    </div>',
    '                  </div>',
    '                </details>',
    '              </td>',
    '              <td class="mono">',
    `                <div><code>${escapeXml(record.cron)}</code></div>`,
    `                <div class="wf-sub"><span class="${sourceClass}">${escapeXml(sourceLabel)}</span></div>`,
    '              </td>',
    '              <td>',
    `                ${renderSparkbarHtml(record.cells)}`,
    `                <div class="spark-caption">${escapeXml(String(record.metrics?.deliveredSlots ?? 0))}/${escapeXml(String(record.metrics?.evaluatedSlots ?? 0))} slots · ${escapeXml(pct)}</div>`,
    nativeBench ? `                ${nativeBench}` : '',
    '              </td>',
    '              <td class="mono">',
    `                <span class="status-pill is-${escapeXml(health)}">${escapeXml(dispatchBadge)}</span>`,
    '              </td>',
    '              <td class="mono">',
    `                <div>p50: ${escapeXml(p50)}</div>`,
    `                <div class="wf-sub">p95: ${escapeXml(p95)}</div>`,
    '              </td>',
    '              <td class="mono">',
    record.nextSlotIso
      ? `                <time datetime="${escapeXml(record.nextSlotIso)}">${escapeXml(formatUtcDisplay(record.nextSlotIso))}</time>`
      : '                <span>—</span>',
    '              </td>',
    '            </tr>'
  ].filter(Boolean).join('\n')
}

function renderIncidentsSection (incidents = []) {
  if (!Array.isArray(incidents) || incidents.length === 0) {
    return ''
  }

  const cards = incidents.slice(0, 10).map(item => [
    '        <article class="incident-card">',
    '          <div class="incident-head">',
    `            <a href="${escapeXml(item.url)}">${escapeXml(item.title)}</a>`,
    `            <time datetime="${escapeXml(item.publishedAt)}">${escapeXml(formatUtcDisplay(item.publishedAt))}</time>`,
    '          </div>',
    `          <p class="incident-summary">${escapeXml(item.summary)}</p>`,
    '        </article>'
  ].join('\n')).join('\n')

  return [
    '      <section class="section-block" aria-label="Recent dispatch incidents and recoveries">',
    '        <h2 class="section-title">Recent Dispatch Incidents &amp; Recoveries</h2>',
    '        <div class="incident-list">',
    cards,
    '        </div>',
    '      </section>'
  ].join('\n')
}

export function renderDashboardHtml ({
  state,
  siteUrl = 'https://cron.codin.gg'
}) {
  const cleanSiteUrl = siteUrl.replace(/\/+$/, '')
  const schedules = Object.values(state?.schedules ?? {})
  const summary = state?.summary ?? {}
  const activeTargets = summary.activeTargets ?? schedules.length
  const deliveryDisplay = formatPctShort(summary.deliveryRatioPct) || 'BOOTSTRAP'
  const lagDisplay = formatLagShort(summary.medianLagSeconds)
  const deliveryStat = lagDisplay ? `${deliveryDisplay} · p50 ${lagDisplay}` : deliveryDisplay
  const lastCheckDisplay = formatUtcDisplay(state?.updatedAt)

  const title = 'cron.codin.gg — Deterministic GitHub Actions Workflow Dispatch Scheduler'
  const description = 'Stateless, Git-governed workflow_dispatch cron scheduler and public lateness telemetry registry for GitHub Actions. Zero database, Atom & JSON feeds.'

  const rowsHtml = schedules.length > 0
    ? schedules.map(rec => renderScheduleRow(rec, cleanSiteUrl)).join('\n')
    : '            <tr><td colspan="6" class="empty-state">No target schedules registered yet.</td></tr>'

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="${CSP_DIRECTIVE}">
  <title>${escapeXml(title)}</title>
  <meta name="description" content="${escapeXml(description)}">
  <meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">
  <meta name="theme-color" content="#fafafa" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#09090b" media="(prefers-color-scheme: dark)">
  <link rel="canonical" href="${escapeXml(cleanSiteUrl)}/">

  <meta property="og:site_name" content="codin.gg">
  <meta property="og:title" content="${escapeXml(title)}">
  <meta property="og:description" content="${escapeXml(description)}">
  <meta property="og:url" content="${escapeXml(cleanSiteUrl)}/">
  <meta property="og:type" content="website">
  <meta property="og:locale" content="en_US">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="${escapeXml(title)}">
  <meta name="twitter:description" content="${escapeXml(description)}">

  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="alternate icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
  <link rel="status" href="https://status.codin.gg">
  <link rel="alternate" type="application/atom+xml" title="cron.codin.gg — Atom Feed" href="${escapeXml(cleanSiteUrl)}/feed.xml">
  <link rel="alternate" type="application/feed+json" title="cron.codin.gg — JSON Feed 1.1" href="${escapeXml(cleanSiteUrl)}/feed.json">
  <link rel="stylesheet" href="./style.css">
</head>
<body>
  <header class="site-header">
    <div class="container header-grid">
      <div class="brand-block">
        <div class="eyebrow">
          <img class="brand-logo" src="/favicon.svg" alt="codin.gg logo" width="20" height="20">
          <a class="brand-mark" href="https://codin.gg">CODIN.GG</a>
          <span class="sep">/</span>
          <span class="mono">DETERMINISTIC WORKFLOW SCHEDULER</span>
        </div>
        <h1>cron.codin.gg</h1>
        <p class="subtitle">Stateless, Git-governed <code>workflow_dispatch</code> ticker replacing GitHub's best-effort <code>on: schedule</code> queue with audited slot telemetry.</p>
      </div>

      <div class="meta-block">
        <div class="stat-row">
          <span class="stat-label">TARGETS</span>
          <span class="stat-value mono">${escapeXml(String(activeTargets))}</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">DELIVERY</span>
          <span class="stat-value mono">${escapeXml(deliveryStat)}</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">LAST CHECK</span>
          <span class="stat-value mono">${escapeXml(lastCheckDisplay)}</span>
        </div>
        <div class="header-links">
          <a class="pill-link" href="./feed.xml">Atom /feed.xml</a>
          <a class="pill-link" href="./feed.json">JSON Feed</a>
          <a class="pill-link" href="./api/v1/state.json">API</a>
          <a class="pill-link" href="https://github.com/codin-gg/cron.codin.gg" target="_blank" rel="noopener noreferrer">GitHub</a>
        </div>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="toolbar" aria-label="Filter schedules and onboarding controls">
      <div class="toolbar-row">
        <div class="search-box">
          <label class="sr-only" for="search-input">Filter repositories, workflows, or cron expressions</label>
          <input id="search-input" class="search-input" type="search" placeholder="Filter repo, workflow, branch, or cron..." autocomplete="off">
          <kbd>/</kbd>
        </div>

        <div class="filter-group" role="group" aria-label="Filter by health state">
          <button class="filter-pill is-active" type="button" data-filter="all">ALL</button>
          <button class="filter-pill" type="button" data-filter="healthy">HEALTHY</button>
          <button class="filter-pill" type="button" data-filter="degraded">DEGRADED</button>
          <button class="filter-pill" type="button" data-filter="failing">FAILING</button>
          <button class="filter-pill" type="button" data-filter="pending">PENDING</button>
          <button id="open-onboarding-btn" class="action-btn is-primary" type="button">+ Add via PR / Fork</button>
        </div>
      </div>
      <div class="toolbar-row">
        <span id="visible-count" class="count-summary">Showing ${escapeXml(String(schedules.length))} of ${escapeXml(String(schedules.length))} schedules</span>
        <span class="count-summary">Zero database · Zero bot commits · Temporal UTC slot lock</span>
      </div>
    </section>

    <details id="onboarding-drawer" class="onboarding-drawer">
      <summary>
        <span>Add Your Repository (Zero Tokens, 3 Steps) or Fork Self-Hosted</span>
        <span class="mono">[EXPAND]</span>
      </summary>
      <div class="onboarding-body">
        <div class="steps-grid">
          <div class="step-card">
            <div class="step-kicker">Step 1 · Scoped App</div>
            <h3>Install GitHub App</h3>
            <p>Grant <code>Actions: Read and write</code> on only your target repository. Zero source code, secret, or webhook permissions.</p>
            <a class="action-btn" href="https://github.com/apps/cron-codin-gg/installations/new" target="_blank" rel="noopener noreferrer">Install cron.codin.gg App -&gt;</a>
          </div>
          <div class="step-card">
            <div class="step-kicker">Step 2 · Workflow Trigger</div>
            <h3>Expose workflow_dispatch</h3>
            <p>Keep your schedule inside your workflow file via an optional inline <code># cron:</code> comment:</p>
            <pre class="code-block">on:
  workflow_dispatch: # cron: "*/15 * * * *"</pre>
          </div>
          <div class="step-card">
            <div class="step-kicker">Step 3 · Git Allowlist</div>
            <h3>Open a Pull Request</h3>
            <p>Add <code>targets/&lt;owner&gt;-&lt;repo&gt;.json</code> (minimum 5-minute interval) or fork with a 1-secret <code>GH_DISPATCH_TOKEN</code> PAT.</p>
            <a class="action-btn" href="./api/v1/schedules.json">View Active Manifests</a>
          </div>
        </div>
        <div id="pr-builder-mount"></div>
      </div>
    </details>

    <section aria-label="Registered workflow dispatch schedules">
      <div class="table-wrap">
        <table class="schedule-table">
          <thead>
            <tr>
              <th scope="col">Repository &amp; Workflow</th>
              <th scope="col">UTC Cron</th>
              <th scope="col">96-Slot Delivery Audit</th>
              <th scope="col">Last Dispatch</th>
              <th scope="col">Runner Lag</th>
              <th scope="col">Next UTC Slot</th>
            </tr>
          </thead>
          <tbody>
${rowsHtml}
            <tr id="empty-filter-row" hidden>
              <td colspan="6" class="empty-state">No schedules match the current filter.</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

${renderIncidentsSection(state?.incidents)}
  </main>

  <footer class="site-footer">
    <div class="container footer-inner">
      <span>CODIN.GG © 2026 · IT02763680218 · 0BSD License</span>
      <span><a href="./api/v1/schedules.json">schedules.json</a> · <a href="./api/v1/state.json">state.json</a> · <a href="./api/v1/status-target.json">status-target.json</a> · <a href="https://status.codin.gg">status.codin.gg</a></span>
    </div>
  </footer>

  <script type="module" src="./app.js"></script>
</body>
</html>
`
}
