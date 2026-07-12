# ai-readability-vscode (VS Code extension) — Execution TODO

> **Audience**: This file is an implementation brief for an AI coding agent. It is self-contained — read it fully before writing code.
> **Repo**: `ai-readability-vscode` — CJS, v0.1.0, publisher `thesamratdas`, `engines.vscode ^1.85.0`, activation `onStartupFinished`, `main: ./src/extension.js`.
> **Sibling repo**: `../ai-readability` (npm CLI/library, ESM). `node_modules/ai-readability` here is a **symlink** to that directory during development. The CLI has its own `TODO.md` — items marked **[CROSS-REPO]** depend on it.

---

## Verified current state (2026-07-12)

- Working tree is **dirty**: `src/extension.js` (~482 changed lines) and `src/sessions/claude.js` (~64) are uncommitted; `.ai/` and `memory/` untracked.
- `src/extension.js` is a **1,785-line monolith** (all commands, three webviews' HTML/CSS/JS, analytics, state).
- **Missing entirely**: `LICENSE`, `CHANGELOG.md`, `test/` directory, screenshots/`images/`, any build/bundle step, any CI test job.
- Present: `.vscodeignore`, `.github/`, `.gitignore`, `icon.png`, `README.md`.
- No test script; `package.json` scripts are only `vsce package` / `vsce publish`.
- Not yet published to the Marketplace.

## Two corrections to prior plans — do NOT implement the old way

1. **Packaging model**: End users never run `npm install` — `vsce` bundles production deps from `node_modules` into the `.vsix`. Packaging with the dev **symlink** in place would embed whatever uncommitted local state the CLI repo has (unreproducible), and shipping raw `node_modules` (multi-MB `gpt-tokenizer` data + transitive deps) bloats the extension and slows activation. **The fix is esbuild bundling (Phase B0 item 2), not publish-ordering alone.**
2. **MCP contribution**: `contributes.mcpServers` with a `when` clause **does not exist** in the VS Code manifest. The real mechanism (VS Code 1.101+) is `contributes.mcpServerDefinitionProviders` in `package.json` + `vscode.lm.registerMcpServerDefinitionProvider(...)` at runtime (conditional logic lives in code). Cross-editor fallback: a consent-gated button that writes `.vscode/mcp.json` into the workspace. See Phase B2 item 17.

Also: async file I/O alone will **not** unfreeze scans — tokenization (`encode()`) is CPU-bound. The scan fix depends on the CLI's `scoreRepoAsync` with cooperative yielding + progress callback + AbortSignal (CLI TODO Phase A1 item 7).

## Positioning (applies to all user-facing text)

Lead with **token budget / context cost in dollars**; A–F grade is secondary. Tagline: **"How much does your repo cost an AI to read?"**
- `displayName`: **"AI Readability — Token & Context Cost Analyzer"**
- Rename user-facing feature labels: Scan → **"Context Report"**, Session Intelligence → **"AI Spend"**, keep **"Distill"**.
- Status bar format: `🪙 B · 214k tok · ~$0.64/read`.

---

## Phase B0 — Marketplace-ready 0.1.0 (in order)

- [ ] **1. Commit the working tree.** Review the diffs in `src/extension.js` and `src/sessions/claude.js`, commit them plus this file. *Why: the repo cannot currently be rebuilt from git.*
- [ ] **2. esbuild bundling.** Add `esbuild` as a devDependency; build `src/extension.js` → `dist/extension.js` (`--bundle --external:vscode --format=cjs --platform=node --minify`). Update `main` to `./dist/extension.js`. Replace the `getLib()` dynamic-ESM-import bridge with a static `import`/`require` that esbuild resolves at build time (esbuild compiles the ESM `ai-readability` lib into the CJS bundle). Use `gpt-tokenizer`'s subpath entry for a single encoding (e.g. `gpt-tokenizer/encoding/o200k_base` — match whatever `ai-readability/src/core.js` uses) to avoid bundling every encoding table. Update `.vscodeignore` to exclude `src/`, `node_modules/`, `memory/`, `.ai/`, `TODO.md`, `PLAN.md` and include `dist/`. Add scripts: `build`, `package` (build + `vsce package`). *Why: kills the symlink packaging hazard, shrinks the .vsix, speeds activation, decouples extension releases from npm publish timing.*
- [ ] **3. Fix the Codex adapter condition.** `src/sessions/codex.js` (~line 69): the `token_count` branch checks `payload.type === 'token_count'` but the normalized type is `ptype` (`obj.type || payload.type`). Change to `ptype === 'token_count'`. *Why: the current code is guaranteed wrong in one of the two format cases; the fix is right in at least the same cases.*
- [ ] **4. Session data consent (privacy — launch blocker, deliberately moved up from 0.2.0).** In `showSessionReport`, on first open show an info dialog: reading `~/.claude/projects` covers sessions from ALL workspaces. Options: `All sessions` / `Current workspace only` / `Cancel`. Persist in `context.globalState` (`sessionScope: 'all' | 'workspace'`); filter parsed sessions by workspace when scoped; add a way to change the choice later (setting or command). *Why: silently reading global AI-session history (potentially client work) in a Marketplace extension with CSV export is a reputational landmine.*
- [ ] **5. Defer the startup scan.** On activation, show a neutral status bar item (`🪙 AI Readability — click to scan`); run the first scan only on command/click (or lazily after idle), not eagerly at startup. *Why: eager sync tokenization at startup puts the extension in users' "slow extensions" list.*
- [ ] **6. Marketplace metadata.** Add `LICENSE` (MIT, match CLI repo). Create `CHANGELOG.md` (template exists in the project plan — 0.1.0 entry listing the shipped features + bug-fix batch). Audit `package.json`: `displayName` (see Positioning), `description` (≤200 chars, cost-led), `keywords` (`tokens`, `context-window`, `llm`, `cursor`, `copilot`, `claude`, `aiignore`, `context-engineering`), `categories`, `repository`, `galleryBanner` (already set). *Why: missing LICENSE renders as "license: none" on the listing — trust killer.*
- [ ] **7. Screenshots + hero GIF.** `images/` folder: three 1280×800 dark-theme screenshots (Context Report tab with grade + accordion; AI Spend tab with KPI cards + daily chart; Distill tab with candidate list). Hero GIF at the top of `README.md` showing scan → report → fix. Keep `images/` in the `.vsix` (do NOT add to `.vscodeignore`). *(Human records the GIF; agent prepares README structure and placeholders.)*
- [ ] **8. Package + verify + publish.** `vsce ls` audit (no `src/`, `node_modules/`, `memory/`, `TODO.md`, `PLAN.md`, `.ai/`) → `vsce package` → install the `.vsix` in a clean VS Code window → exercise all three tabs, fix button, CSV export → `vsce publish`. One-time human prerequisites: publisher `thesamratdas` registered at marketplace.visualstudio.com/manage; Azure DevOps PAT with Marketplace→Manage scope; `vsce login thesamratdas`.
- [ ] **9. Publish to Open VSX** (open-vsx.org, via `ovsx publish` with a token). *Why: Cursor and Windsurf default to Open VSX — that's exactly the audience that cares about token costs. Highest ROI/effort item in this plan.*
- [ ] **10. Minimal CI** (`.github/workflows/ci.yml`): on push/PR — `npm ci`, `node --check` on all `src/**/*.js`, run the headless smoke test (see B1 item 12), `npm run build`, `vsce package` and upload the `.vsix` as an artifact. *Why: zero automated verification exists today; a typo in extension.js is currently invisible until manual testing.*

## Phase B1 — 0.2.0 (structure + trust)

- [ ] **11. Split the monolith.** Break `src/extension.js` into modules: `src/report/` (computeReport, buildWebviewHtml), `src/distill/` (showDistillReport, buildDistillHtml, refreshSummaryOnSave), `src/webview/` (shared `WEBVIEW_CSS`, `tabBar`, panel creation, message routing), `src/analytics.js` (groupByDay, aggregateBy, cacheSavings, periodDelta, fmtTokens, fmtCost), `src/state.js` (module-level state: `_mainPanel`, `_activeTab`, caches). `src/sessions/` already exists. Pure functions must be importable without loading `vscode` (needed for tests). **Do this before adding features** — it is the precondition for everything below.
- [ ] **12. Commit a real test suite.** `test/` using `node:test` + a mock-`vscode` headless harness (the pattern already validated during development: mock `vscode`, `require` the extension, drive commands, `new Function()`-parse inline webview scripts for syntax errors + key DOM strings). Cover: `computeReport`, `buildWebviewHtml`, `buildSessionHtml`, `sessionParser.summarize`, `groupByDay`, `cacheSavings`, `periodDelta`, consent-scope filtering. Add `npm test` script; wire into CI (B0 item 10).
- [ ] **13. [CROSS-REPO] Non-blocking scan.** Adopt `scoreRepoAsync({ onProgress, signal })` from CLI v0.5.0 in `computeReport`; wrap in `vscode.window.withProgress({ location: Notification, cancellable: true })`, thread the CancellationToken into an AbortSignal. Render the panel shell immediately with **skeleton/shimmer loading states**, fill on completion. *Blocked on CLI TODO Phase A1 item 7.*
- [ ] **14. Non-blocking session parsing.** `fs.promises` + chunked yielding in `src/sessions/*.js` adapters and `parseAllSessions`; same `withProgress` + cancellation pattern. *Why: hundreds of MB of JSONL are currently read synchronously on the extension host.*
- [ ] **15. Onboarding + shareability.**
  - `contributes.walkthroughs`: 4 steps — Scan your repo → Understand the report → Write ignore files → Generate summaries.
  - `FileDecoration.tooltip`: `"Grade C · 4.2k tokens · 1.9% of repo"` on Explorer hover (data already in `fileCache`).
  - Report buttons: **"Copy badge markdown"** and **"Copy report as markdown"** (grade, top hogs, savings — formatted for PR descriptions/Slack).
- [ ] **16. Visual polish pass.**
  - Light-theme audit: `--ai-accent #00e5b0` fails contrast on light backgrounds — define a light/dark accent pair keyed off `body.vscode-light`; check all chart colors both ways.
  - Grade ring: inline SVG arc gauge (stroke-dashoffset animation) in the report header; count-up animation on KPI numbers; both gated by `prefers-reduced-motion` (pattern already established).
  - Designed **empty states** with a next-step action for: no sessions found, empty repo, zero distill candidates.
  - Keep the existing CSP/nonce discipline — all assets inline, no CDN (webview CSP blocks external hosts).

## Phase B2 — 0.3.0

- [ ] **17. [CROSS-REPO] MCP integration — the correct way** (after CLI ships `ai-readability mcp`, CLI TODO Phase A2 item 15): add `contributes.mcpServerDefinitionProviders` to `package.json`; call `vscode.lm.registerMcpServerDefinitionProvider(...)` in `activate`, returning the `npx ai-readability mcp` stdio definition **only when** `.ai/summaries/CONTEXT_MAP.md` exists in the workspace. Fallback for Cursor/forks: a Distill-tab button that (with confirmation) writes `.vscode/mcp.json`. **Do not use `contributes.mcpServers`** — it doesn't exist.
- [ ] **18. Multi-root workspaces.** Replace all `workspaceFolders[0]` usages (~6 places): when `workspaceFolders.length > 1`, `showQuickPick` of folder names before scanning; cache the last pick in `_currentRoot`; default to the active editor's folder when unambiguous.
- [ ] **19. Worker-thread scan for large repos.** Second esbuild entry point (`dist/scanWorker.js`) running the scan in a `worker_threads` Worker; message-based progress. *Why: even cooperative yielding degrades on very large repos; a worker fully isolates the extension host.*

---

## Constraints & conventions

- CJS extension code; `vscode` API only (no Node-only UI hacks); everything webview-rendered must be inline + nonce-gated (CSP).
- Respect VS Code theme variables (`var(--vscode-*)`) everywhere; honor `prefers-reduced-motion`.
- Keep the unified single-panel + tab-bar architecture — do NOT add sidebar view containers or tree views.
- Security invariants to preserve: `openFile` path-containment check; HTML escaping in all webviews; no `enableScripts` without nonce.
- Every release: bump `package.json` version, update `CHANGELOG.md`, `npm run build`, `vsce package`, clean-window install test, `vsce publish`, then `ovsx publish`.
