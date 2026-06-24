# AI-Readability for VS Code

**Know exactly what your codebase costs to feed an AI — and fix it in one click.**

Most repos silently waste 80–98% of their token budget on generated files, lock files, and minified output that AI tools can't reason about anyway. AI-Readability scans your workspace, grades every file, and shows you which ones to cut — offline, no API keys, under a second.

Works with **Claude Code**, **GitHub Copilot**, **Cursor**, and any other AI coding tool that reads your files.

---

## What you get

### Grade badge in the status bar
The moment you open a workspace, a grade appears in the bottom-right status bar — `🪙 Grade B · 14.2K tok`. Click it to open the full report. Updates automatically on every file save.

### Colored file decorations in the Explorer
Every file in the Explorer gets a colored grade badge:

| Badge | Grade | Meaning |
|---|---|---|
| 🟢 **A** | 90–100 | High signal — excellent for AI context |
| 🔵 **B** | 75–89 | Good signal — safe to include |
| 🟡 **C** | 60–74 | Mixed signal — review recommended |
| 🟠 **D** | 45–59 | Low signal — likely worth excluding |
| 🔴 **F** | 0–44 | Noise — generated, minified, or binary-encoded content |

### Full scan report (webview)
Run **AI-Readability: Scan Folder** from the Command Palette or right-click any folder in the Explorer. The report shows:

- **Grade headline** — overall repo score and token count
- **Context fit per model** — usage % and cost per run across 14 models (Claude, GPT-4, Gemini)
- **Top 10 worst offenders** — token bar chart with grade and share per file
- **Exclusion recommendation** — exactly which files to cut, the grade improvement, and token savings
- **Write .aiignore button** — applies the fix in one click and refreshes the report immediately

---

## Quick start

1. Install the extension — the status bar item appears within a few seconds
2. Open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) and run **AI-Readability: Scan Folder**
3. Review the report — if flagged files are shown, click **Write .aiignore**
4. Done — the report re-scans immediately and shows your improved grade

---

## Commands

| Command | Description |
|---|---|
| `AI-Readability: Scan Folder` | Open the full report for the current workspace (or right-click any folder in the Explorer) |
| `AI-Readability: Write .aiignore` | Write exclusion patterns directly to `.aiignore` without opening the report |

---

## How scoring works

Each file is scored 0–100 across three dimensions, then token-weighted into a repo-wide score:

| Metric | Weight | What it detects |
|---|---|---|
| **Signal** | 60% | Minified lines, base64 blobs, dense text with no whitespace |
| **Structure** | 25% | Blank-line density and function/class/heading boundaries |
| **Redundancy** | 15% | Duplicate lines that inflate tokens without adding meaning |

Files are also checked against known generated patterns — build directories, lock files, source maps, minified assets — and flagged as `[generated]` regardless of score.

---

## The .aiignore file

AI-Readability writes patterns to `.aiignore` in your project root. This is the single source of truth for what your AI tools should skip:

```
# .aiignore
playwright-report/
test-results/
package-lock.json
dist/
*.min.js
```

Most AI editors respect equivalent files — copy the patterns into `.cursorignore` for Cursor or `.copilotignore` for GitHub Copilot as needed.

---

## Privacy

**100% local. No network requests. No API keys. Ever.**

Token counting uses [`gpt-tokenizer`](https://www.npmjs.com/package/gpt-tokenizer) — an offline, MIT-licensed tokenizer. Your source code never leaves your machine.

---

## Also available as a CLI

```bash
npx ai-readability .
npx ai-readability . --fix
npx ai-readability . --json | jq '.score'
```

The CLI supports `--cost` (14-model cost table), `--watch`, `--badge`, and `--json` for CI pipelines.
[View the npm package →](https://www.npmjs.com/package/ai-readability)

---

## Requirements

- VS Code 1.85 or later
- Node.js is **not** required — the extension bundles its own tokenizer

---

## License

MIT © 2026 Samrat Das
