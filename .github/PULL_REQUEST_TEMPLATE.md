## Register or Update a Scheduled Target (`targets/*.json`)

- [ ] **Step 1 — GitHub App Installed:** Installed [`cron.codin.gg` (`github.com/apps/cron-codin-gg`)](https://github.com/apps/cron-codin-gg/installations/new) on the target repository (`Actions: Read and write` only).
- [ ] **Step 2 — `workflow_dispatch` Exposed:** Target workflow file on the default branch declares `on: workflow_dispatch` (with optional inline `# cron: "..."` comment).
- [ ] **Step 3 — Local Checks Passed:** Ran `npm run lint && npm test && npm run verify` cleanly on Node.js v26 (`>= 5` minute interval floor).
