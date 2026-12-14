// Pure ES module browser UI for cron.codin.gg — GUIDELINES.md §7 (zero innerHTML, strict CSP).

export function el (tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [key, val] of Object.entries(attrs)) {
    if (val === null || val === undefined || val === false) continue
    if (key === 'className') {
      node.className = String(val)
    } else if (key === 'textContent') {
      node.textContent = String(val)
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val)
    } else {
      node.setAttribute(key, val === true ? '' : String(val))
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)))
    } else {
      node.appendChild(child)
    }
  }
  return node
}

export function buildManifestPreview ({ owner, repo, branch, workflow, cron }) {
  const cleanOwner = (owner || 'your-org').trim()
  const cleanRepo = (repo || 'your-repo').trim()
  const cleanBranch = (branch || 'main').trim()
  const cleanWorkflow = (workflow || 'cron.yml').trim()
  const cleanCron = (cron || '*/15 * * * *').trim()

  const slug = `${cleanOwner}-${cleanRepo}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63) || 'example-repo'

  const filename = `targets/${slug}.json`
  const payload = {
    id: slug,
    owner: cleanOwner,
    repo: cleanRepo,
    branch: cleanBranch,
    workflows: [
      {
        workflow: cleanWorkflow,
        cron: cleanCron,
        syncFromYamlComment: true,
        inputs: {}
      }
    ],
    active: true
  }
  const json = `${JSON.stringify(payload, null, 2)}\n`
  const prUrl = `https://github.com/codin-gg/cron.codin.gg/new/main?filename=${encodeURIComponent(filename)}&value=${encodeURIComponent(json)}&message=${encodeURIComponent(`adds ${cleanOwner}/${cleanRepo} workflow schedule`)}`

  return { filename, json, prUrl }
}

async function copyText (text, button) {
  if (!navigator?.clipboard?.writeText) return
  try {
    await navigator.clipboard.writeText(text)
    const prev = button.textContent
    button.textContent = 'Copied'
    setTimeout(() => {
      button.textContent = prev
    }, 1400)
  } catch {
    // Clipboard unavailable in restricted context
  }
}

export function initDashboard (doc = globalThis.document) {
  if (!doc) return

  const searchInput = doc.getElementById('search-input')
  const filterButtons = [...doc.querySelectorAll('[data-filter]')]
  const rows = [...doc.querySelectorAll('[data-schedule-row]')]
  const countEl = doc.getElementById('visible-count')
  const emptyRow = doc.getElementById('empty-filter-row')
  const onboardingDrawer = doc.getElementById('onboarding-drawer')
  const openOnboardingBtn = doc.getElementById('open-onboarding-btn')

  let activeFilter = 'all'
  let searchQuery = ''

  function applyFilters () {
    let visible = 0
    const q = searchQuery.trim().toLowerCase()

    for (const row of rows) {
      const rowHealth = row.getAttribute('data-health') || 'pending'
      const haystack = (row.getAttribute('data-search') || '').toLowerCase()
      const matchesFilter = activeFilter === 'all' || rowHealth === activeFilter
      const matchesQuery = !q || haystack.includes(q)
      const show = matchesFilter && matchesQuery
      row.hidden = !show
      if (show) visible++
    }

    if (countEl) {
      countEl.textContent = `Showing ${visible} of ${rows.length} schedules`
    }
    if (emptyRow) {
      emptyRow.hidden = visible > 0 || rows.length === 0
    }
  }

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value
      applyFilters()
    })
  }

  for (const btn of filterButtons) {
    btn.addEventListener('click', () => {
      activeFilter = btn.getAttribute('data-filter') || 'all'
      for (const other of filterButtons) {
        other.classList.toggle('is-active', other === btn)
      }
      applyFilters()
    })
  }

  if (openOnboardingBtn && onboardingDrawer) {
    openOnboardingBtn.addEventListener('click', () => {
      onboardingDrawer.open = !onboardingDrawer.open
      if (onboardingDrawer.open) {
        onboardingDrawer.scrollIntoView({ behavior: 'instant', block: 'nearest' })
      }
    })
  }

  for (const copyBtn of doc.querySelectorAll('[data-copy]')) {
    copyBtn.addEventListener('click', () => {
      const snippet = copyBtn.getAttribute('data-copy') || ''
      copyText(snippet, copyBtn)
    })
  }

  // Interactive PR manifest builder inside the onboarding drawer (zero innerHTML)
  const builderMount = doc.getElementById('pr-builder-mount')
  if (builderMount) {
    const ownerIn = el('input', { className: 'field-input', type: 'text', value: 'alice', 'aria-label': 'GitHub owner' })
    const repoIn = el('input', { className: 'field-input', type: 'text', value: 'my-repo', 'aria-label': 'GitHub repository' })
    const branchIn = el('input', { className: 'field-input', type: 'text', value: 'main', 'aria-label': 'Default branch' })
    const wfIn = el('input', { className: 'field-input', type: 'text', value: 'cron.yml', 'aria-label': 'Workflow filename or ID' })
    const cronIn = el('input', { className: 'field-input', type: 'text', value: '*/15 * * * *', 'aria-label': '5-field UTC cron' })

    const previewCode = el('pre', { className: 'code-block' })
    const prLink = el('a', {
      className: 'action-btn is-primary',
      target: '_blank',
      rel: 'noopener noreferrer',
      textContent: 'Submit via Pull Request ->'
    })
    const copyJsonBtn = el('button', {
      className: 'action-btn',
      type: 'button',
      textContent: 'Copy JSON'
    })

    let latestJson = ''
    function syncBuilder () {
      const out = buildManifestPreview({
        owner: ownerIn.value,
        repo: repoIn.value,
        branch: branchIn.value,
        workflow: wfIn.value,
        cron: cronIn.value
      })
      latestJson = out.json
      previewCode.textContent = `// ${out.filename}\n${out.json}`
      prLink.setAttribute('href', out.prUrl)
    }

    for (const input of [ownerIn, repoIn, branchIn, wfIn, cronIn]) {
      input.addEventListener('input', syncBuilder)
    }
    copyJsonBtn.addEventListener('click', () => copyText(latestJson, copyJsonBtn))
    syncBuilder()

    const formBox = el('div', { className: 'pr-builder' }, [
      el('div', { className: 'step-kicker', textContent: 'Interactive Manifest Generator' }),
      el('div', { className: 'builder-inputs' }, [
        el('label', { className: 'field-label' }, ['Owner', ownerIn]),
        el('label', { className: 'field-label' }, ['Repository', repoIn]),
        el('label', { className: 'field-label' }, ['Branch', branchIn]),
        el('label', { className: 'field-label' }, ['Workflow (.yml or ID)', wfIn]),
        el('label', { className: 'field-label' }, ['UTC Cron (>= 5m)', cronIn])
      ]),
      previewCode,
      el('div', { className: 'builder-actions' }, [copyJsonBtn, prLink])
    ])

    builderMount.replaceChildren(formBox)
  }

  // Keyboard shortcuts: '/' focuses search, 'Escape' blurs/clears
  doc.addEventListener('keydown', event => {
    const tag = doc.activeElement?.tagName
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
    if (event.key === '/' && !isTyping) {
      event.preventDefault()
      searchInput?.focus()
    } else if (event.key === 'Escape') {
      if (doc.activeElement === searchInput && searchInput.value) {
        searchInput.value = ''
        searchQuery = ''
        applyFilters()
      } else if (onboardingDrawer?.open) {
        onboardingDrawer.open = false
      }
    }
  })

  applyFilters()
}

if (typeof document !== 'undefined') {
  initDashboard(document)
}
