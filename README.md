[![CI](https://img.shields.io/github/actions/workflow/status/codin-gg/cron.codin.gg/deploy.yml?style=for-the-badge&colorB=44CC11)](https://github.com/codin-gg/cron.codin.gg/actions/workflows/deploy.yml) [![Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg?style=for-the-badge&colorB=44CC11)](https://github.com/codin-gg/cron.codin.gg/blob/main/package.json) [![Linter](https://img.shields.io/badge/coding%20style-neostandard-brightgreen.svg?style=for-the-badge)](https://github.com/neostandard/neostandard)
[![node](https://img.shields.io/badge/node-26%2B-blue.svg?style=for-the-badge)](https://nodejs.org/docs) [![npm](https://img.shields.io/badge/npm-11%2B-blue.svg?style=for-the-badge)](https://docs.npmjs.com) [![license](https://img.shields.io/badge/license-0BSD-blue.svg?style=for-the-badge&colorB=007EC6)](https://spdx.org/licenses/0BSD.html)

# `cron.codin.gg`

> *Colloquially known as `fuck-github-scheduler.codin.gg`.*
> Stateless, Git-governed `workflow_dispatch` cron scheduler, public lateness telemetry registry, and forkable hub-and-spoke ticker for GitHub Actions.
> **Zero runtime dependencies · Zero databases · Zero bot commits · Node.js v26 ESM.**

## 1. Why This Exists (The GitHub `on: schedule` Failure Mode)

GitHub Actions' native `on: schedule` trigger runs inside a lowest-priority, best-effort internal queue with undocumented drop thresholds:

1. **Silent Slot Drops:** On `*/5` and `*/15` boundaries (`:00`, `:15`, `:30`, `:45`), public repositories routinely experience **70% to 98% missed or severely delayed ticks**. Once an internal queue window expires under load, GitHub silently discards the scheduled run rather than backfilling it.

2. **Opaque Scheduler State:** The GitHub Actions Runs API (`/repos/{owner}/{repo}/actions/runs?event=schedule`) only records runs that were actually created. It offers zero visibility into whether a missing tick was dropped in queue or never scheduled at all.

3. **No Supported Re-Registration API:** Schedules are parsed exclusively from workflow files on the default branch upon push, go dormant after 60 days of repository inactivity, and provide no deterministic reset mechanism.

4. **The Bypass (`workflow_dispatch`):** External `POST .../actions/workflows/{workflow_id}/dispatches` calls bypass the cron scheduler completely and enter GitHub's active webhook queue directly — firing within **1 to 5 seconds** with near-100% reliability.

`cron.codin.gg` replaces `on: schedule` entirely while keeping **Git (`targets/*.json`) and your `.github/workflows/*.yml` file as the single source of truth**.

## 2. Hub-and-Spoke Architecture

You cannot use GitHub's broken `on: schedule` to run a scheduler that fixes GitHub's broken `on: schedule`. Instead, `cron.codin.gg` uses a **dumb external metronome** paired with a **100% stateless Node.js v26 brain inside GitHub Actions + GitHub Pages**, adhering strictly to `GUIDELINES.md` and `BRAND.md`:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. DUMB METRONOME (`src/worker.js` on Cloudflare Cron — "*/5 * * * *")  │
│    - Zero-dep Worker deployed via `.github/workflows/worker.yml`        │
│    - Mints a 1-repo `cron.codin.gg` installation token via WebCrypto    │
│      RS256 (`GH_APP_ID` + `GH_APP_PRIVATE_KEY`, or `GH_PAT` on forks)   │
│    - Fires `POST .../codin-gg/cron.codin.gg/actions/workflows/          │
│      deploy.yml/dispatches` (or replaceable by any VPS/systemd crontab) │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 2. THE BRAIN (`codin-gg/cron.codin.gg` — `.github/workflows/deploy.yml`)│
│    - Wakes reliably via `workflow_dispatch` (or `push` to `main`)       │
│    - Hydrates previous slot ledger & ETags from live HTTPS Pages:       │
│      `https://cron.codin.gg/api/v1/state.json?cb=...`                   │
│    - Reads allowlisted `targets/*.json` + optional `# cron: "..."`      │
│      inline comments directly from upstream `.github/workflows/*.yml`   │
│    - Evaluates 5-field POSIX cron expressions via `Temporal` (UTC)      │
│    - Enforces idempotency slot lock (never double-fires the same slot,  │
│      never stampede-backfills historical missed windows after outages)  │
│    - Mints ephemeral 1h per-repo installation tokens via `node:crypto`  │
│      RS256 JWT for the `cron.codin.gg` GitHub App (or uses              │
│      `GH_PAT` in 1-secret solo fork mode)                               │
│    - Fans out `POST .../dispatches` & classifies HTTP 204/422/403/404   │
│    - Audits upstream delivery/lateness & publishes static Pages `dist/` │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 3. TARGET REPOSITORIES (`codin-gg/*` & PR-Allowlisted Community Repos)  │
│    - Execute inside their OWN GitHub account quota & concurrency pool   │
│    - Zero runner minutes or API quota drained from `codin-gg`           │
└─────────────────────────────────────────────────────────────────────────┘
```

### Why This Scales at `$0.00/Month`

* **Zero Cross-Account Runner Drain:** Triggering `workflow_dispatch` on `alice/cool-repo` runs the job inside Alice's GitHub account concurrency pool, not `codin-gg`'s.
* **Isolated API Quotas:** Every user who installs the `cron.codin.gg` GitHub App brings their own isolated **5,000 req/hr** installation token quota.
* **Two-Key Governance Lock:**
  1. **User's Key:** Installing the [`cron.codin.gg` GitHub App](https://github.com/apps/cron-codin-gg/installations/new) grants `Actions: Read and write` on their chosen repository (revocable in one click; zero code, secret, or webhook access).
  2. **Maintainer's Key:** `src/` iterates strictly over merged **`targets/*.json`** manifests — never `/app/installations`. Unmerged bot installs receive zero network calls.
* **Pages Rate-Limit Discipline:** GitHub Pages soft-limits deployments (~10/hr). While the metronome ticks every 5 or 15 minutes, `src/build.js` gates Pages deployments via `should_deploy=true|false` in `$GITHUB_OUTPUT`: deploy immediately when a dispatch fires, a status transitions (`healthy` ↔ `degraded`/`failing`), a PR merges to `main`, or the hourly telemetry rollup boundary (`minute === 0`) is reached; skip redundant no-op Pages deploys in between.

## 3. Add Your Repository (Zero Tokens, 3 Steps)

Community maintainers **never** share Personal Access Tokens or secrets:

1. **Install the GitHub App (2 clicks):**
   Install [**`cron.codin.gg` (`github.com/apps/cron-codin-gg`)**](https://github.com/apps/cron-codin-gg/installations/new) and select **only** the specific repository you want scheduled.
   * *Permissions requested:* `Actions: Read and write` (plus GitHub's mandatory `Metadata: Read-only`). Zero access to source code, secrets, variables, or webhooks.

2. **Expose `workflow_dispatch` (Optional `# cron:` Source-of-Truth Comment):**
   Ensure your workflow file on your default branch includes `workflow_dispatch:`. You can keep the schedule directly inside your YAML via an inline `# cron:` comment:

   ```yaml
   name: cron
   on:
     workflow_dispatch: # cron: "*/15 * * * *"
   ```

3. **Open a Pull Request to `targets/`:**
   Add `targets/<owner>-<repo>.json` and run `npm run lint && npm test`:

   ```json
   {
     "id": "codin-gg-status",
     "owner": "codin-gg",
     "repo": "status.codin.gg",
     "branch": "main",
     "workflows": [
       {
         "workflow": "cron.yml",
         "cron": "*/15 * * * *",
         "syncFromYamlComment": true,
         "inputs": {}
       }
     ],
     "active": true
   }
   ```

   *(Note: `"workflow"` accepts either a workflow filename like `"cron.yml"` or a durable numeric GitHub workflow ID like `12849102` so renaming the YAML file never breaks dispatches. When using a numeric ID with `syncFromYamlComment: true`, include `"file": "cron.yml"` so raw YAML comment discovery knows which path to read.)*

### Self-Sovereign Fork Mode (`♥ free to fork`)

Want private-repository support, 1-minute cadences, or 100% self-hosted control without installing our GitHub App?

1. Fork `codin-gg/cron.codin.gg`, replace `targets/*.json`, and update `public/CNAME`.
2. Add a single fine-grained GitHub PAT secret named **`GH_PAT`** (`Actions: Read and write` across your own repositories) — *or* configure your own `GH_APP_ID` + `GH_APP_PRIVATE_KEY`.
3. Add `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` so `.github/workflows/worker.yml` deploys your Cloudflare Worker metronome automatically (or point any `crontab` / `systemd` timer at your fork's `deploy.yml`). `src/auth.js` and `src/worker.js` auto-detect `GH_APP_ID` vs `GH_PAT` seamlessly.

## 4. Critical Engineering Constraints & Edge Cases (Mandatory Agent Spec)

Autonomous agents implementing this repository MUST satisfy every technical invariant below alongside `AGENTS.md`, `GUIDELINES.md`, and `BRAND.md`:

1. **Pure Node.js v26 `node:crypto` GitHub App Auth + PAT Fallback (`src/auth.js`):**
   * Because dispatch execution runs inside Node.js v26 (`deploy.yml` / `src/cli.js`), sign GitHub App RS256 JWTs (`alg: 'RS256'`, `iat: nowEpochSec - 60`, `exp: nowEpochSec + 540`, `iss: appId`) directly with `node:crypto` (`createSign('RSA-SHA256')` / `crypto.sign`), which natively accepts both PKCS#1 (`-----BEGIN RSA PRIVATE KEY-----`, GitHub's default `.pem` download) and PKCS#8 (`-----BEGIN PRIVATE KEY-----`) without third-party dependencies.
   * Resolve installations via `GET https://api.github.com/repos/{owner}/{repo}/installation` and cache `installation_id` per `owner` in memory during a run (so all `codin-gg/*` repos share a single token exchange!).
   * Mint scoped installation tokens via `POST https://api.github.com/app/installations/{installation_id}/access_tokens` passing `{"repositories":[repo],"permissions":{"actions":"write"}}` so every token is restricted to the minimum target repo and single permission.
   * Fallback rule: if `GH_APP_ID` / `GH_APP_PRIVATE_KEY` are absent and `GH_PAT` is set, authenticate with `Bearer ${GH_PAT}`.

2. **Explicit Dispatch HTTP Status Classification (`src/dispatch.js`):**
   * `fetch()` does **not** reject on HTTP `4xx`/`5xx` — never wrap `fetch()` in `Promise.allSettled()` without inspecting `res.status`!
   * Classify every `POST /repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches` outcome deterministically:
     * `204` → `dispatched` (healthy success).
     * `401` / `403` → `unauthorized` (app uninstalled, suspended, or token missing `Actions: write`).
     * `404` → `not_found` (repo private/missing, app not installed on this repo, or workflow filename renamed — hint numeric workflow ID in diagnostic string).
     * `422` → `misconfigured_workflow` (target branch missing, YAML syntax invalid, or `on: workflow_dispatch` trigger/inputs mismatch).
     * `429` / `5xx` / timeout → `transient_error` (retry once after bounded backoff; record failure cleanly if retry fails).
   * Keeping these states distinct in `state.json` and the UI lets operators immediately distinguish *"never fired"* from *"fired and rejected due to missing `workflow_dispatch` trigger"*.

3. **Pure Zero-Dependency 5-Field POSIX Cron Engine + `Temporal` (`src/cron.js`):**
   * Parse standard 5-field UTC cron expressions: `minute (0-59)`, `hour (0-23)`, `day-of-month (1-31)`, `month (1-12)`, `day-of-week (0-7, 0 & 7 = Sunday)`.
   * Support `*`, comma lists (`3,18,33,48`), ranges (`1-5`), range steps (`0-59/15`), and wildcard steps (`*/15`).
   * Honour POSIX DOM/DOW union semantics (if both DOM and DOW are restricted, match when *either* matches; if either is `*`, match the restricted field).
   * Use Node.js v26 global **`Temporal`** (`Temporal.Instant`, `Temporal.Now.instant()`, `instant.toZonedDateTimeISO('UTC')`) exclusively for slot truncation, cadence floor checks (`>= 5` minutes on community PRs), window matching, and next-slot computation. **Zero `new Date()` arithmetic.**

4. **Slot Window Matching, Idempotency Lock & No-Stampede Rule (`src/scheduler.js`):**
   * When `deploy.yml` wakes up at `nowInstant` (e.g., `07:15:19Z` after ~15s runner boot), align evaluation to the current tick window (`[windowStart, nowInstant]`, configurable `tickGranularityMinutes`, default `5` or `15` minutes) rather than requiring `second === 0`.
   * Consult hydrated `state.targets[targetKey].lastDispatchedSlotIso`: if the matching cron slot `<= lastDispatchedSlotIso`, **skip** (idempotent across manual `workflow_dispatch` re-runs or `push` deploys).
   * **Never backfill expired historical windows:** if the external metronome was offline for 2 hours, only dispatch the single current window slot (if due) and record prior missed slots honestly as `missed` in the 96-slot audit bar.

5. **YAML `# cron:` Comment Sync (`src/yaml-directive.js`):**
   * For workflows with `syncFromYamlComment: true` and a `.yml`/`.yaml` filename, fetch `https://raw.githubusercontent.com/{owner}/{repo}/{branch}/.github/workflows/{file}` using cached `If-None-Match` ETags stored in `state.json`.
   * Extract `# cron: "<expr>"` via `/^\s*(?:workflow_dispatch\s*:.*?)?#\s*cron:\s*["']?([^"'\r\n#]+?)["']?\s*$/m`.
   * Validate extracted cron syntax and enforce the `>= 5` minute community floor; if upstream raw fetch fails transiently (`5xx`/timeout) or the comment lacks a valid expression, fall back safely to the last hydrated expression or manifest `"cron"` rather than crashing the tick.

6. **Lateness & Native `on: schedule` Drop-Rate Auditor (`src/audit.js`):**
   * Query `GET https://api.github.com/repos/{owner}/{repo}/actions/workflows/{workflow}/runs?per_page=30` with conditional `If-None-Match` ETags (`304 Not Modified` costs **0** GitHub rate-limit points!), bounded concurrency (`<= 6`), per-host politeness, `AbortSignal.timeout(10_000)`, and `User-Agent: Mozilla/5.0 (compatible; cron.codin.gg/1.0; +https://cron.codin.gg)`.
   * Compute rolling 96-slot status cells (`on_time` `<= 60s` runner start lag, `delayed` `> 60s`, `rejected` `4xx`, `missed`), delivery ratio `%`, median lag (`p50`), and `p95` lag for `event === 'workflow_dispatch'`.
   * Whenever a workflow also has historical or concurrent `event === 'schedule'` runs, compute its native `schedule` delivery ratio and median lag side by side so `cron.codin.gg` serves as a live, citeable benchmark of GitHub scheduler reliability.

7. **SSRF & Input Hardening (`src/validate.js`):**
   * Strictly validate `id` (`/^[a-z0-9][a-z0-9-]{1,62}$/`), `owner` (`/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/`), `repo` (`/^[A-Za-z0-9._-]{1,100}$/`, rejecting `.` and `..`), `branch` (`/^[A-Za-z0-9._/-]{1,100}$/`, rejecting `..`, `//`, and leading `/`), and `workflow` (either positive integer workflow ID or `/^[A-Za-z0-9._-]+\.ya?ml$/`).
   * Construct every outbound `fetch` URL strictly against fixed origins (`https://api.github.com`, `https://raw.githubusercontent.com`, and `https://cron.codin.gg`). User-supplied hostnames are never fetched.

8. **Stateless GitHub Pages Self-Hydration (`GUIDELINES.md` §6 — `src/state.js`):**
   * Hydrate prior state from `https://cron.codin.gg/api/v1/state.json?cb=${Temporal.Now.instant().epochMilliseconds}` with `Cache-Control: no-cache`.
   * Treat `HTTP 404` or `ALLOW_COLD_START=1` as a clean bootstrap cold start.
   * Retry transient `429`/`502`/`503`/`504` or network error once; **fail closed** (throw and exit non-zero without deploying empty data) if hydration fails after bootstrap.

## 5. Initial Seed Targets (`targets/*.json`)

Bootstrap `targets/` with the core `codin.gg` ecosystem pipelines:

1. `targets/codin-gg-status.json` — `codin-gg/status.codin.gg` (`cron.yml`, `*/15 * * * *` — 15-minute TCP/TLS/STUN/HTTPS ecosystem probes).
2. `targets/codin-gg-drift.json` — `codin-gg/drift.codin.gg` (`deploy.yml`, `0 */6 * * *` — vendor policy & ToS Myers `O(ND)` diff tracker).
3. `targets/codin-gg-finance.json` — `codin-gg/finance.codin.gg` (`deploy.yml`, `0 * * * *` — self-hydrating financial telemetry pipeline).
4. `targets/ivoputzer-profile.json` — `ivoputzer/ivoputzer` (`cron.yml`, `0 2 * * *` — nightly self-computed profile badge telemetry; gracefully handles `404` without failing the run).

*(Self-hydration of `cron.codin.gg` itself is driven directly by the external `src/worker.js` metronome calling `codin-gg/cron.codin.gg`'s `deploy.yml`, preventing infinite self-dispatch loops.)*

## 6. Bidirectional `status.codin.gg` Ecosystem Registration (`BRAND.md` §5.2)

Per `BRAND.md` §5.2, `cron.codin.gg` includes `<link rel="status" href="https://status.codin.gg">` in `<head>` and exposes a ready-to-merge `status.codin.gg` target manifest.

**Agent Deliverable Requirement:** During Milestone 4, inspect `../status.codin.gg/targets/` (if present as a sibling directory on disk) to match its exact schema conventions, and output the exact ready-to-copy `targets/cron.codin.gg.json` payload both in `/api/v1/status-target.json` (or `BACKLOG.md` handoff notes) and in the final summary message so `status.codin.gg` can monitor `cron.codin.gg` immediately upon DNS/TLS go-live:

```json
{
  "id": "cron.codin.gg",
  "name": "cron.codin.gg",
  "category": "infrastructure",
  "protocol": "https",
  "url": "https://cron.codin.gg/api/v1/state.json",
  "homepage": "https://cron.codin.gg",
  "repo": "https://github.com/codin-gg/cron.codin.gg",
  "expect": {
    "status": 200,
    "contentType": "application/json",
    "jsonPath": "schemaVersion"
  },
  "tls": {
    "minDaysValid": 14
  }
}
```

*(If `../status.codin.gg/targets/*.json` uses slightly different field names on disk, the agent MUST adapt the snippet above to pass `../status.codin.gg`'s `npm run verify` validator 100% cleanly without modifying `../status.codin.gg` directly unless instructed.)*

## 7. Canonical Repository Layout

Matches `GUIDELINES.md` §5 without aliases:

```text
.
├── .github/
│   ├── PULL_REQUEST_TEMPLATE.md   # Frictionless 3-box checklist (App installed + workflow_dispatch + npm test)
│   └── workflows/
│       ├── deploy.yml             # PR verify gate + workflow_dispatch tick/audit + conditional Pages deploy
│       └── worker.yml             # GitOps Cloudflare Worker metronome deploy via org secrets
├── public/
│   ├── CNAME                      # cron.codin.gg
│   ├── app.js                     # Pure ES module browser UI (search, filter pills, drawer, zero innerHTML)
│   ├── favicon-32x32.png          # Copy verbatim from ../drift.codin.gg/public/favicon-32x32.png
│   ├── favicon.svg                # Copy verbatim from ../drift.codin.gg/public/favicon.svg
│   ├── index.html                 # Static fallback / template shell
│   └── style.css                  # Canonical Swiss Editorial Monochrome tokens (BRAND.md §2.2)
├── src/
│   ├── audit.js                   # Runs API lateness & delivery-rate auditor with ETag caching
│   ├── auth.js                    # Zero-dep node:crypto RS256 GitHub App auth + PAT fallback
│   ├── badge.js                   # Crisp 90-degree SVG badge builder (/badge/<id>.svg & /badge/global.svg)
│   ├── build.js                   # Main stateless pipeline: validate -> hydrate -> sync -> dispatch -> audit -> dist/
│   ├── cron.js                    # Pure 5-field POSIX cron parser & Temporal UTC slot engine
│   ├── dispatch.js                # workflow_dispatch POST client with 204/422/403/404 status classification
│   ├── feeds.js                   # RFC 4287 Atom 1.0 (/feed.xml) & JSON Feed 1.1 (/feed.json)
│   ├── render.js                  # Semantic SEO/GEO HTML generator (BRAND.md §4 & §5)
│   ├── scheduler.js               # Window evaluation, idempotency lock, & no-stampede slot selector
│   ├── state.js                   # Live HTTPS Pages state.json self-hydration (cold-start + fail-closed)
│   ├── validate.js                # Strict manifest & identifier validator (`npm run verify` entry point)
│   ├── worker.js                  # Zero-dep Cloudflare Worker metronome (WebCrypto GitHub App RS256 + PAT fallback)
│   └── yaml-directive.js          # Raw workflow YAML `# cron: "..."` extractor with ETag support
├── targets/                       # Git-governed JSON manifests (community PR allowlist)
├── test/                          # Offline deterministic *.test.js suite (>= 95% line & function coverage)
├── .gitignore                     # node_modules/, dist/, coverage/, data/, *.log, .wrangler/
├── .node-version                  # 26
├── LICENSE                        # 0BSD
├── README.md                      # This specification & contributor guide
├── eslint.config.js               # neostandard flat config with Temporal: 'readonly'
├── package.json                   # engines.node >=26.0.0, zero "dependencies", eslint + neostandard only
└── wrangler.json                  # Minimal Cloudflare Worker cron trigger config ("crons": ["*/5 * * * *"])
```

## 8. Published Static Artifacts, Badges & Feeds (`dist/`)

Every Pages deployment cleans `dist/`, emits `.nojekyll` + `CNAME`, and publishes citeable static artifacts (`BRAND.md` §5.2):

* `GET /` — **Swiss Editorial Monochrome Dashboard (`BRAND.md` §2.2–§5.1):**
  * Canonical two-column `.site-header` masthead (`CODIN.GG / DETERMINISTIC WORKFLOW SCHEDULER`, active targets count, rolling delivery %, last tick UTC timestamp, pill links to `./feed.xml`, `./feed.json`, `./api/v1/state.json`, and GitHub).
  * Strict CSP `<meta>` header (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'`), zero rounded corners (`border-radius: 0`), zero drop-shadows, `<link rel="status" href="https://status.codin.gg">`.
  * Monospace schedule table with 96-slot crisp delivery sparkbars, active cron expression + source tag (`YAML #cron` vs `manifest`), last HTTP dispatch status (`204 OK`, `422 YAML`, `403 AUTH`, `404 MISSING`), median runner lag (`p50`), next UTC slot, keyboard `/` filter, and expandable `<details>` row with copyable SVG badge Markdown and step-by-step **Add via PR / Fork** snippet.
* `GET /api/v1/schedules.json` — Compiled active schedule manifest with SHA-256 integrity digest.
* `GET /api/v1/state.json` — Rolling slot ledger, ETag cache map, dispatch diagnostics, and per-target delivery/lateness metrics used for stateless self-hydration.
* `GET /api/v1/targets/<id>.json` — Per-target telemetry detail.
* `GET /api/v1/status-target.json` — Ready-to-copy `status.codin.gg` target manifest verified against `../status.codin.gg` schema (if present).
* `GET /badge/global.svg` & `GET /badge/<id>.svg` — Sharp-cornered (`shape-rendering="crispEdges"`, zero `rx`) SVG badges (`cron | 100% · 2s` in `#16a34a`, warning `< 99%` in `#d97706`, critical/auth-error in `#dc2626`, pending in `#71717a`).
* `GET /feed.xml` & `GET /feed.json` — Valid Atom 1.0 and JSON Feed 1.1 reporting dispatch rejections (`403`/`404`/`422`), missed slot windows, and recoveries.

## 9. Autonomous Agent Execution Milestones

Read `AGENTS.md`, `GUIDELINES.md`, and `BRAND.md` completely before writing code. Use **`codin-git`** exclusively for all branches and commits (`adds`/`updates`/`changes`/`fixes` all-lowercase subjects + mandatory `Co-authored-by: Ivo von Putzer Reibegg <ivo.putzer@gmail.com>` trailer), inspect `.git/info/exclude` before staging, and verify `npm run lint` + `npm test` (`>= 95%` line & function coverage across `src/`, zero live network I/O) before every atomic commit.

### Milestone 1 — Repository Baseline, Pure Cron Engine & Manifest Validator

1. Scaffold `package.json` (`node >=26.0.0`, `"type": "module"`, zero `"dependencies"`, `"devDependencies"` strictly `eslint` + `neostandard`, scripts: `lint`, `test`, `verify`, `build`), `.node-version` (`26`), `.gitignore`, `LICENSE` (`0BSD`), `eslint.config.js`, and copy `favicon.svg` + `favicon-32x32.png` from `../drift.codin.gg/public/`.
2. Implement `src/cron.js` (`Temporal`-based 5-field POSIX parser, DOM/DOW union logic, `matchesInstant`, `latestSlotInWindow`, `nextSlot`, `estimateMinIntervalMinutes`).
3. Implement `src/validate.js` (CLI-runnable via `npm run verify` + library export) and `src/yaml-directive.js` (`# cron: "..."` extractor with ETag conditional fetch support).
4. Seed `targets/*.json` and write offline tests (`test/cron.test.js`, `test/validate.test.js`, `test/yaml-directive.test.js`) at `>= 95%` coverage. Commit atomically via `codin-git`.

### Milestone 2 — `node:crypto` GitHub App / PAT Auth, Dispatcher & Slot Scheduler

1. Implement `src/auth.js` (`node:crypto` RS256 JWT minting supporting both PKCS#1 and PKCS#8 PEM keys, per-owner installation ID lookup & caching, single-repo `actions: write` installation token scoping, and `GH_PAT` fallback).
2. Implement `src/dispatch.js` (`POST .../dispatches` client with explicit `204`/`401`/`403`/`404`/`422`/`429`/`5xx` classification and single transient retry) and `src/scheduler.js` (window matching, `lastDispatchedSlotIso` idempotency guard, zero historical stampede backfill).
3. Implement `src/worker.js` + `wrangler.json` (the minimal zero-dep Cloudflare Worker metronome pinging `codin-gg/cron.codin.gg`'s `deploy.yml` with WebCrypto GitHub App RS256 auth or `GH_PAT` fallback and logging any non-`204` status).
4. Write exhaustive offline tests (`test/auth.test.js` generating ephemeral RSA keys via `node:crypto.generateKeyPairSync`, `test/dispatch.test.js`, `test/scheduler.test.js`, `test/worker.test.js`). Commit atomically via `codin-git`.

### Milestone 3 — Stateless Pages Self-Hydration, Runs Lateness Auditor, Badges & Feeds

1. Implement `src/state.js` (live HTTPS self-hydration with cache-busting `?cb=`, `404` / `ALLOW_COLD_START=1` bootstrap handling, single transient retry, and `5xx` fail-closed abort).
2. Implement `src/audit.js` (Workflow Runs API poller with `If-None-Match` ETag caching, bounded concurrency `<= 6`, `workflow_dispatch` vs `schedule` delivery & `p50`/`p95` lag computation, and 96-slot history rollups).
3. Implement `src/badge.js` (`BRAND.md` §2.3 crisp SVG badges) and `src/feeds.js` (RFC 4287 Atom 1.0 + JSON Feed 1.1).
4. Test all edge cases offline (`test/state.test.js`, `test/audit.test.js`, `test/badge.test.js`, `test/feeds.test.js`). Commit atomically via `codin-git`.

### Milestone 4 — Swiss Editorial Monochrome UI, Build Orchestrator, `status.codin.gg` Manifest & GitHub Actions Pipeline

1. Implement `src/render.js`, `public/style.css`, and `public/app.js` strictly matching `BRAND.md` (canonical CSS tokens for light + `prefers-color-scheme: dark`, `0` border-radius, `.site-header` masthead, strict CSP, OpenGraph/GEO metadata, `<link rel="status" href="https://status.codin.gg">`, keyboard `/` filter, status filter pills, copy-badge controls, and 3-step GitHub App + PR onboarding drawer using safe `document.createElement` helpers with zero `innerHTML`).
2. Inspect `../status.codin.gg/targets/` (if available on disk) to generate an exact schema-valid `dist/api/v1/status-target.json` manifest ready to drop into `../status.codin.gg/targets/cron.codin.gg.json`.
3. Implement `src/build.js` tying together `validate` → `hydrate` → `yaml-directive sync` → `schedule & dispatch` (when `ENABLE_DISPATCH=1`) → `audit` → clean `dist/` emission + `$GITHUB_OUTPUT` `should_deploy` gating (preventing GitHub Pages rate-limit churn on quiet ticks).
4. Create `.github/workflows/deploy.yml`:
   * Triggers: `push` (`branches: [main]`), `pull_request`, and `workflow_dispatch`.
   * Permissions: `contents: read`, `pages: write`, `id-token: write`.
   * Concurrency: `group: pages`, `cancel-in-progress: false`.
   * PR runs execute `npm ci`, `npm run lint`, `npm test`, and `npm run verify` (with `ENABLE_DISPATCH=0`, zero secrets exposed to PR forks).
   * `main` / `workflow_dispatch` runs execute `src/build.js` with `GH_APP_ID` + `GH_APP_PRIVATE_KEY` (or `GH_PAT`) and conditionally deploy `dist/` via `actions/upload-pages-artifact` + `actions/deploy-pages` when `should_deploy == 'true'`.
5. Add `.github/PULL_REQUEST_TEMPLATE.md` and `test/build.test.js` + `test/render.test.js`. Verify `npm run lint && npm test && ALLOW_COLD_START=1 npm run build` passes cleanly at `>= 95%` coverage, commit via `codin-git`, output the ready-to-copy `targets/cron.codin.gg.json` manifest for `status.codin.gg`, and report the branch ready to push.

## License

Released under the [Zero-Clause BSD (`0BSD`)](./LICENSE) license by [`codin.gg`](https://codin.gg).