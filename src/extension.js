'use strict';

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { parseAllSessions, summarize, shortModelName, NO_LOCAL_USAGE_TOOLS } = require('./sessionParser');
const { inputRate } = require('./sessions/cost');
// ai-readability is ESM-only; esbuild resolves this require() at bundle time
// (see build.js) and compiles the ESM lib into the CJS output. Unbundled
// `node src/extension.js` will NOT run this file — dist/extension.js is the
// only supported runtime entry point (see package.json "main").
const {
  scoreRepo, gradeOf, MODELS, reasonFor, computePatterns,
  isTextFile, scoreText, makeCandidate, renderSummary,
  writeAiignore, distillRepo, writeSummaries,
} = require('ai-readability');

// ── grade ThemeColors (IDs registered in package.json contributes.colors) ──────

const GRADE_COLOR = {
  A: new vscode.ThemeColor('aiReadability.gradeA'),
  B: new vscode.ThemeColor('aiReadability.gradeB'),
  C: new vscode.ThemeColor('aiReadability.gradeC'),
  D: new vscode.ThemeColor('aiReadability.gradeD'),
  F: new vscode.ThemeColor('aiReadability.gradeF'),
};

// ── module-level state ─────────────────────────────────────────────────────────

/** @type {Map<string, { grade: string, tokens: number }>} */
const fileCache = new Map();

/** @type {{ grade: string, total: number } | null} */
let repoSummary = null;

let scanTimer = null;
let _mainPanel = null;          // single unified webview panel for all three views
let _activeTab = 'report';      // 'report' | 'sessions' | 'distill'
let _distillRoot = null;
let _distillRefreshTimer = null;
let _currentRoot = null;
let _lastReport = null;         // cached scan result so tab-switching back is instant
let _lastReportRoot = null;
let _lastDistillResult = null;  // cached distill result; reused by Generate to avoid re-scan

// Session Intelligence: cache the widest (90-day) parse once, then filter in
// memory so range/tool changes are instant without re-reading every .jsonl.
const MAX_SESSION_DAYS = 90;
let _sessionCache = null;                       // { wsPath, allSessions, toolsDetected }
let _sessionFilter = { days: 14, tool: 'all' }; // current UI selection

// ── session data consent ────────────────────────────────────────────────────
// parseAllSessions() reads ~/.claude, ~/.codex, ~/.gemini — session history
// from EVERY workspace on the machine, not just the one currently open. This
// gate must run before that first read, no matter which UI path triggers it.
const SESSION_SCOPE_KEY = 'aiReadability.sessionScope';

async function pickSessionScope(context, opts) {
  const force = opts && opts.force;
  const stored = context.globalState.get(SESSION_SCOPE_KEY);
  if (stored && !force) return stored;

  const pick = await vscode.window.showInformationMessage(
    'AI-Readability: Session Intelligence reads local AI session history (Claude Code, ' +
    'Codex CLI, Gemini CLI) from your home directory to estimate spend. This includes ' +
    'sessions from ALL your workspaces, not just this one — it may cover other projects ' +
    'or client work. Choose what to include:',
    { modal: true },
    'All sessions', 'Current workspace only',
  );
  if (pick === 'All sessions') {
    await context.globalState.update(SESSION_SCOPE_KEY, 'all');
    return 'all';
  }
  if (pick === 'Current workspace only') {
    await context.globalState.update(SESSION_SCOPE_KEY, 'workspace');
    return 'workspace';
  }
  return null; // dismissed/cancelled — don't persist, ask again next time
}

// ── settings ─────────────────────────────────────────────────────────────────

function cfg() {
  return vscode.workspace.getConfiguration('aiReadability');
}
function scanOptions() {
  return {
    respectGitignore: cfg().get('respectGitignore', false),
    maxBytes: cfg().get('maxFileBytes', 2_000_000),
  };
}

// Local mirror of gradeOf thresholds (avoids an async lib call on the save hot path).
function gradeOfLocal(v) {
  return v >= 90 ? 'A' : v >= 75 ? 'B' : v >= 60 ? 'C' : v >= 45 ? 'D' : 'F';
}

// ── small utilities ────────────────────────────────────────────────────────────

function fmtTokens(n) {
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(1) + 'B';
  if (n >= 1_000_000)     return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000)         return (n / 1_000).toFixed(1) + 'K';
  return String(n);
}

function fmtNum(n) {
  return n.toLocaleString('en-US');
}

function fmtCtx(n) {
  return n >= 1_000_000 ? (n / 1e6).toFixed(1) + 'M' : Math.round(n / 1000) + 'K';
}

function escHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── report computation ─────────────────────────────────────────────────────────

async function computeReport(root) {
  // reasonFor, computePatterns, writeAiignore are the canonical implementations
  // exported from core.js — no local duplicates needed.
  const result = scoreRepo(root, scanOptions());
  const { total, score, grade, files, skippedFiles = 0 } = result;

  if (!files.length) {
    return {
      root, total: 0, score: 0, grade: 'F', files: [], flagged: [],
      keptTokens: 0, keptGrade: 'F', savedTokens: 0, savedPct: 0,
      patterns: [], contextFitRows: [], anyEstimate: false, fileCount: 0, skippedFiles,
    };
  }

  const flagged = files
    .map(r => ({ ...r, reason: reasonFor(r, total) }))
    .filter(r => r.reason);

  const flaggedSet = new Set(flagged.map(f => f.file));
  const kept = files.filter(r => !flaggedSet.has(r.file));
  const keptTokens = kept.reduce((a, r) => a + r.tokens, 0);
  const keptVal = keptTokens
    ? Math.round(kept.reduce((a, r) => a + r.value * r.tokens, 0) / keptTokens)
    : 0;
  const keptGrade = gradeOf(keptVal);
  const savedTokens = total - keptTokens;
  const savedPct = total ? Math.round(savedTokens / total * 100) : 0;

  const patterns = computePatterns(files, total);

  // All models: context window usage + cost per run.
  // Effective tokens apply a per-provider cross-tokenizer correction factor
  // (gpt-tokenizer counts OpenAI BPE; Claude/Gemini run higher).
  let lastProv = '';
  let anyEstimate = false;
  const contextFitRows = MODELS.map(m => {
    const providerHeader = m.provider !== lastProv ? (lastProv = m.provider, m.provider) : null;
    const factor = m.tokenFactor ?? 1;
    const eff = Math.round(total * factor);
    if (factor !== 1) anyEstimate = true;
    return {
      providerHeader,
      provider: m.provider,
      name: m.name,
      ctx: m.ctx,
      estimate: factor !== 1,
      fits: eff <= m.ctx,
      usagePct: +((eff / m.ctx) * 100).toFixed(1),
      costUsd: +(eff / 1e6 * m.usdPerMTok).toFixed(4),
    };
  });

  return {
    root, total, score, grade, files, flagged,
    keptTokens, keptGrade, savedTokens, savedPct,
    patterns, contextFitRows, anyEstimate, fileCount: files.length, skippedFiles,
  };
}

// ── status bar ─────────────────────────────────────────────────────────────────

// Color policy: VS Code only guarantees readable contrast for two *paired*
// status bar tokens -- statusBarItem.warning{Foreground,Background} and
// statusBarItem.error{Foreground,Background} (theme authors design those
// pairs together; VS Code enforces it). Any other custom foreground color
// (like the old per-grade hex set) has no such guarantee against whatever
// statusBar.background the active theme uses, which is how grade B's blue
// text ended up on VS Code's own blue default status bar. So: plain default
// text for a healthy grade, and the sanctioned warning pair only for a grade
// that genuinely warrants attention (D/F) -- the same pattern ESLint's
// status bar item uses for "you have problems."
function updateStatusBar(statusBar) {
  if (!repoSummary) {
    statusBar.text = '🪙 AI Readability — click to scan';
    statusBar.tooltip = 'Click to scan this workspace for AI-readability.';
    statusBar.color = undefined;
    statusBar.backgroundColor = undefined;
  } else {
    statusBar.text = '🪙 Grade ' + repoSummary.grade + ' · ' + fmtTokens(repoSummary.total) + ' tok';
    const flaggedPart = repoSummary.flaggedCount > 0
      ? ' · ' + repoSummary.flaggedCount + ' file(s) flagged'
      : '';
    statusBar.tooltip = 'AI-Readability · Score ' + repoSummary.score + '/100' + flaggedPart +
      '\nClick to open the scan report.' +
      '\nRun “AI-Readability: Session Intelligence” to see your AI session costs across tools.';

    const needsAttention = repoSummary.grade === 'D' || repoSummary.grade === 'F';
    statusBar.color = needsAttention ? new vscode.ThemeColor('statusBarItem.warningForeground') : undefined;
    statusBar.backgroundColor = needsAttention ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  }
}

// ── background scan (populates cache, status bar, decorations) ─────────────────

async function runScan(provider, statusBar, root) {
  const scanRoot = root || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!scanRoot) return null;
  try {
    const report = await computeReport(scanRoot);
    fileCache.clear();
    for (const f of report.files) {
      fileCache.set(path.resolve(scanRoot, f.file), { grade: f.grade, tokens: f.tokens, value: f.value, rel: f.file });
    }
    repoSummary = { grade: report.grade, total: report.total, score: report.score, flaggedCount: report.flagged.length };
    updateStatusBar(statusBar);
    provider.refresh();
    return report;
  } catch (err) {
    console.error('AI-Readability scan error:', err);
    return null;
  }
}

function scheduleScan(provider, statusBar) {
  if (scanTimer) clearTimeout(scanTimer);
  scanTimer = setTimeout(() => runScan(provider, statusBar), 1000);
}

// Recompute the repo summary from the cache only — no file I/O, no walk.
async function recomputeSummaryFromCache() {
  let total = 0, weighted = 0;
  const entries = [...fileCache.values()];
  for (const v of entries) { total += v.tokens; weighted += v.value * v.tokens; }
  const score = total ? Math.round(weighted / total) : 0;
  let flaggedCount = 0;
  for (const v of entries) {
    if (reasonFor({ file: v.rel, value: v.value, tokens: v.tokens }, total)) flaggedCount++;
  }
  repoSummary = { grade: gradeOfLocal(score), total, score, flaggedCount };
}

// Keep an existing context summary fresh when its source file is saved.
// Only refreshes summaries the user already generated (file exists in .ai/summaries),
// reuses the recorded fan-in, and skips the write if content is unchanged (hash match).
async function refreshSummaryOnSave(uri) {
  if (!cfg().get('autoRefreshSummaries', true)) return;
  const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath
    || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return;

  const rel = path.relative(root, uri.fsPath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..')) return;
  const summaryPath = path.join(root, '.ai', 'summaries', rel + '.md');
  if (!fs.existsSync(summaryPath)) return; // only maintain summaries that exist

  try {
    if (typeof makeCandidate !== 'function') return; // older lib without single-file API
    const text = fs.readFileSync(uri.fsPath, 'utf8');
    const old = fs.readFileSync(summaryPath, 'utf8');
    const fanIn = parseInt((old.match(/imported by (\d+)/) || [])[1] || '0', 10);
    const cand = makeCandidate(rel, text, path.extname(uri.fsPath).toLowerCase(), fanIn);
    const oldHash = (old.match(/source-hash:\s*`([a-f0-9]+)`/) || [])[1];
    if (oldHash && oldHash === cand.hash) return; // unchanged — nothing to do
    fs.writeFileSync(summaryPath, renderSummary(cand));
    if (_mainPanel && _activeTab === 'distill' && _distillRoot === root) {
      clearTimeout(_distillRefreshTimer);
      _distillRefreshTimer = setTimeout(() => showDistillReportRef(root), 800);
    }
  } catch (err) {
    console.error('AI-Readability summary refresh error:', err);
  }
}

// Set by activate() so save-time refresh can re-render an open distill panel.
let showDistillReportRef = () => {};

// Re-score a single saved file and patch the cache — avoids a full repo walk on
// every save (the change that previously janked large workspaces).
async function rescoreFile(provider, statusBar, uri) {
  const root = _currentRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return;
  const fsPath = uri.fsPath;
  const rel = path.relative(root, fsPath);
  if (!rel || rel.startsWith('..')) return; // outside the scanned root

  // Only track files we'd include in a full scan.
  if (!fileCache.has(fsPath)) {
    if (typeof isTextFile === 'function' && !isTextFile(path.basename(fsPath))) return;
  }

  try {
    const maxBytes = cfg().get('maxFileBytes', 2_000_000);
    const stat = fs.statSync(fsPath);
    if (stat.size > maxBytes) {
      fileCache.delete(fsPath);
    } else {
      const s = scoreText(fs.readFileSync(fsPath, 'utf8'));
      fileCache.set(fsPath, { grade: s.grade, tokens: s.tokens, value: s.value, rel });
    }
    await recomputeSummaryFromCache();
    updateStatusBar(statusBar);
    provider.refreshUri(uri);
  } catch (err) {
    console.error('AI-Readability rescore error:', err);
  }
}

// ── FileDecorationProvider ─────────────────────────────────────────────────────

class GradeDecorationProvider {
  constructor() {
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeFileDecorations = this._emitter.event;
  }

  dispose() { this._emitter.dispose(); }

  refresh() {
    this._emitter.fire(undefined);
  }

  refreshUri(uri) {
    this._emitter.fire(uri);
  }

  provideFileDecoration(uri) {
    if (!cfg().get('showDecorations', true)) return undefined;
    const entry = fileCache.get(uri.fsPath);
    if (!entry) return undefined;
    return new vscode.FileDecoration(
      entry.grade,
      fmtNum(entry.tokens) + ' tokens',
      GRADE_COLOR[entry.grade],
    );
  }
}

// ── webview CSS — pure VS Code CSS variables, zero hardcoded colors ────────────

const WEBVIEW_CSS = `
*, *::before, *::after { box-sizing: border-box; }

/* ── Brand accent pulled from extension icon ── */
:root {
  --ai-accent: #00e5b0;
  --ai-accent-dim: rgba(0, 229, 176, 0.07);
  --ai-accent-border: rgba(0, 229, 176, 0.28);
}

body {
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  line-height: 1.55;
  background: var(--vscode-editor-background);
  color: var(--vscode-editor-foreground);
  padding: 24px 32px 56px;
  max-width: 980px;
  margin: 0;
}
h1 { font-size: 1.35em; font-weight: 600; margin: 0 0 4px; }
h2 {
  font-size: 0.78em; font-weight: 600; text-transform: uppercase;
  letter-spacing: 0.07em; margin: 28px 0 12px;
  border-bottom: 1px solid var(--ai-accent-border);
  padding-bottom: 6px; color: var(--vscode-editor-foreground); opacity: 0.7;
}
h2::before {
  content: '';
  display: inline-block;
  width: 3px; height: 0.8em;
  background: var(--ai-accent);
  margin-right: 7px; border-radius: 2px;
  vertical-align: text-bottom;
}
section { margin-bottom: 6px; }
.subtitle {
  opacity: .45; font-size: .85em; margin-bottom: 22px;
  font-family: var(--vscode-editor-font-family);
}
.mono { font-family: var(--vscode-editor-font-family); }

/* ── summary card ── */
.summary-card {
  display: flex; align-items: flex-start; gap: 18px;
  padding: 16px 20px;
  background: var(--vscode-sideBar-background);
  border: 1px solid var(--vscode-panel-border);
  border-top: 2px solid var(--ai-accent);
  border-radius: 6px;
  box-shadow: 0 2px 16px rgba(0, 0, 0, 0.18);
}
.grade-badge {
  font-size: 2.2em; font-weight: 800; width: 52px; height: 52px;
  border-radius: 10px; display: flex; align-items: center; justify-content: center;
  flex-shrink: 0;
  border: 2px solid transparent;
}
.grade-badge.grade-A { background: rgba(34,197,94,0.13); border-color: rgba(34,197,94,0.38); box-shadow: 0 0 18px rgba(34,197,94,0.28); }
.grade-badge.grade-B { background: rgba(59,130,246,0.13); border-color: rgba(59,130,246,0.38); box-shadow: 0 0 18px rgba(59,130,246,0.28); }
.grade-badge.grade-C { background: rgba(234,179,8,0.13); border-color: rgba(234,179,8,0.38); box-shadow: 0 0 18px rgba(234,179,8,0.28); }
.grade-badge.grade-D { background: rgba(249,115,22,0.13); border-color: rgba(249,115,22,0.38); box-shadow: 0 0 18px rgba(249,115,22,0.28); }
.grade-badge.grade-F { background: rgba(239,68,68,0.13); border-color: rgba(239,68,68,0.38); box-shadow: 0 0 18px rgba(239,68,68,0.28); }
.summary-meta .big { font-size: 1.15em; font-weight: 700; margin-bottom: 4px; letter-spacing: -0.01em; }
.summary-meta .dim { opacity: .55; font-size: .88em; }

/* ── grade colours (VS Code charts namespace, available since VS Code 1.63) ── */
.grade-A { color: var(--vscode-charts-green); }
.grade-B { color: var(--vscode-charts-blue); }
.grade-C { color: var(--vscode-charts-yellow); }
.grade-D { color: var(--vscode-charts-orange); }
.grade-F { color: var(--vscode-charts-red); }
.gi { font-weight: 700; }

/* ── Grade chips (pill badges in top-10 table) ── */
.grade-chip {
  display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 26px; border-radius: 6px;
  font-size: 0.78em; font-weight: 700;
}
.grade-chip.grade-A { background: rgba(34,197,94,0.14); color: var(--vscode-charts-green); border: 1px solid rgba(34,197,94,0.3); }
.grade-chip.grade-B { background: rgba(59,130,246,0.14); color: var(--vscode-charts-blue); border: 1px solid rgba(59,130,246,0.3); }
.grade-chip.grade-C { background: rgba(234,179,8,0.14); color: var(--vscode-charts-yellow); border: 1px solid rgba(234,179,8,0.3); }
.grade-chip.grade-D { background: rgba(249,115,22,0.14); color: var(--vscode-charts-orange); border: 1px solid rgba(249,115,22,0.3); }
.grade-chip.grade-F { background: rgba(239,68,68,0.14); color: var(--vscode-charts-red); border: 1px solid rgba(239,68,68,0.3); }

/* ── Fit status pills ── */
.fit-chip {
  display: inline-flex; align-items: center; gap: 3px;
  padding: 2px 9px; border-radius: 20px;
  font-size: 0.76em; font-weight: 600; white-space: nowrap;
}
.fit-chip.fits { background: rgba(0,229,176,0.11); color: var(--ai-accent); border: 1px solid var(--ai-accent-border); }
.fit-chip.overflow { background: rgba(239,68,68,0.11); color: var(--vscode-charts-red); border: 1px solid rgba(239,68,68,0.25); }

/* ── Usage mini-bar ── */
.usage-cell { white-space: nowrap; }
.usage-pct { font-family: var(--vscode-editor-font-family); font-size: 0.86em; }
.usage-mini { display: inline-block; width: 40px; height: 4px; border-radius: 2px; background: var(--vscode-editorWidget-background); vertical-align: middle; margin-left: 5px; overflow: hidden; }
.usage-mini-fill { height: 100%; border-radius: 2px; }
.u-safe   { color: var(--ai-accent); }
.u-warn   { color: var(--vscode-charts-yellow); }
.u-danger { color: var(--vscode-charts-orange); }
.u-over   { color: var(--vscode-charts-red); }
.usage-mini-fill.u-safe   { background: var(--ai-accent); }
.usage-mini-fill.u-warn   { background: var(--vscode-charts-yellow); }
.usage-mini-fill.u-danger { background: var(--vscode-charts-orange); }
.usage-mini-fill.u-over   { background: var(--vscode-charts-red); }

/* ── Score progress bar in summary card ── */
.score-track {
  width: 180px; height: 5px; border-radius: 3px; margin-top: 8px;
  background: var(--vscode-editorWidget-background); overflow: hidden;
}
.score-fill {
  height: 100%; border-radius: 3px;
  background: linear-gradient(90deg, var(--ai-accent), rgba(0,229,176,0.5));
}

/* ── Stat strip in summary card ── */
.stat-strip {
  display: flex; gap: 22px; margin-top: 12px;
  padding-top: 10px; border-top: 1px solid var(--ai-accent-border);
}
.stat-block .stat-val { font-size: 1.18em; font-weight: 700; letter-spacing: -0.01em; }
.stat-block .stat-lbl { font-size: 0.68em; text-transform: uppercase; letter-spacing: 0.07em; opacity: 0.5; margin-top: 2px; }

/* ── Pattern chips ── */
.pat-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 16px; }
.pat-chip {
  display: inline-flex; align-items: center;
  padding: 3px 10px; border-radius: 4px;
  font-family: var(--vscode-editor-font-family); font-size: 0.82em;
  background: var(--ai-accent-dim); border: 1px solid var(--ai-accent-border);
  color: var(--ai-accent);
}

/* ── tables ── */
table { border-collapse: collapse; width: 100%; }
th {
  text-align: left; padding: 6px 10px;
  font-size: .75em; text-transform: uppercase; letter-spacing: .06em;
  color: var(--ai-accent);
  border-bottom: 1px solid var(--ai-accent-border);
}
td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--vscode-list-hoverBackground);
  transition: background 0.12s;
  vertical-align: middle;
}
tbody tr:hover td { background: var(--ai-accent-dim); }
.file-path {
  opacity: .8; max-width: 440px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

/* ── token bar chart ── */
.bar-cell { width: 110px; }
.bar-bg {
  height: 8px;
  background: var(--vscode-editorWidget-background);
  border-radius: 4px; overflow: hidden;
}
.bar-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--ai-accent), rgba(0, 229, 176, 0.45));
  border-radius: 3px;
  transition: width 0.4s ease;
}

/* ── context fit table ── */
.prov-row td {
  font-weight: 600; font-size: .82em;
  padding-top: 14px; padding-bottom: 2px;
  border-bottom: none; opacity: .55;
  text-transform: uppercase; letter-spacing: .04em;
}
.fits     { color: var(--ai-accent); font-weight: 600; }
.overflow { color: var(--vscode-charts-red); font-weight: 600; }

/* ── exclusion recommendation ── */
.excl-box {
  padding: 11px 16px; line-height: 1.65; margin-bottom: 12px;
  background: var(--ai-accent-dim);
  border-left: 3px solid var(--ai-accent);
  border-radius: 0 4px 4px 0;
}
.pat-hint { opacity: .55; font-size: .85em; margin: 10px 0 6px; }
pre.patterns {
  background: var(--vscode-textBlockQuote-background);
  border: 1px solid var(--vscode-panel-border);
  border-radius: 4px; padding: 10px 14px; margin: 0 0 14px;
  font-family: var(--vscode-editor-font-family);
  font-size: .88em; white-space: pre-wrap;
}
code {
  font-family: var(--vscode-editor-font-family);
  background: var(--vscode-textBlockQuote-background);
  padding: 1px 5px; border-radius: 3px;
}
.clean {
  padding: 11px 16px;
  background: var(--ai-accent-dim);
  border-left: 3px solid var(--ai-accent);
  border-radius: 0 4px 4px 0;
}
.footnote { opacity: .5; font-size: .78em; margin-top: 10px; }

/* ── Buttons row ── */
.btn-row { display: flex; gap: 8px; align-items: center; }
.fix-btn {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 14px; border: none; border-radius: 3px; cursor: pointer;
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
  font-size: var(--vscode-font-size);
  font-family: var(--vscode-font-family);
}
.fix-btn:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
.fix-btn:disabled { opacity: .6; cursor: default; }
.copy-btn {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 14px; border: none; border-radius: 3px; cursor: pointer;
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
  font-size: var(--vscode-font-size);
  font-family: var(--vscode-font-family);
}
.copy-btn:hover { background: var(--vscode-button-secondaryHoverBackground); }

/* ── Clickable file links in top-10 table ── */
.file-link { cursor: pointer; }
.file-link:hover { text-decoration: underline; color: var(--vscode-textLink-foreground); }

/* ── Session Intelligence panel ── */
.model-chip {
  display: inline-flex; align-items: center;
  padding: 2px 9px; border-radius: 20px; white-space: nowrap;
  font-size: 0.75em; font-weight: 600;
  background: var(--ai-accent-dim); border: 1px solid var(--ai-accent-border);
  color: var(--ai-accent);
}
.token-bar-wrap {
  display: flex; height: 18px; border-radius: 4px;
  margin: 10px 0 8px; gap: 2px; background: var(--vscode-editor-background);
}
.token-seg {
  display: flex; align-items: center; justify-content: center;
  font-size: 0.68em; font-weight: 700;
  color: var(--vscode-editor-background);
  overflow: hidden; white-space: nowrap; transition: width 0.4s ease;
  min-width: 0;
}
.token-seg:first-child { border-radius: 4px 0 0 4px; }
.token-seg:last-child { border-radius: 0 4px 4px 0; }
.token-seg.cr  { background: var(--ai-accent); }
.token-seg.cc  { background: rgba(0,229,176,0.55); color: var(--vscode-editor-foreground); }
.token-seg.inp { background: var(--vscode-charts-blue); }
.token-seg.out { background: var(--vscode-charts-orange); }
.token-legend { display: flex; flex-wrap: wrap; gap: 14px; font-size: 0.78em; opacity: 0.65; margin-bottom: 6px; }
.tok-dot { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 4px; vertical-align: middle; }
.tok-dot.cr  { background: var(--ai-accent); }
.tok-dot.cc  { background: rgba(0,229,176,0.55); }
.tok-dot.inp { background: var(--vscode-charts-blue); }
.tok-dot.out { background: var(--vscode-charts-orange); }
.insight-box {
  padding: 10px 16px; line-height: 1.6; margin: 14px 0;
  background: var(--vscode-sideBar-background);
  border-left: 3px solid var(--ai-accent-border);
  border-radius: 0 4px 4px 0; font-size: 0.9em;
}
.empty-state {
  padding: 48px 20px; text-align: center;
}
.empty-icon { font-size: 2em; margin-bottom: 10px; opacity: 0.8; }
.empty-title { font-size: 1em; font-weight: 600; margin: 0 0 4px; }
.empty-hint { opacity: 0.6; font-size: 0.88em; margin: 0 0 16px; }
.empty-actions { display: flex; justify-content: center; gap: 8px; }

/* ── Per-tool breakdown cards ── */
.tool-grid { display: flex; flex-wrap: wrap; gap: 10px; margin: 4px 0 8px; }
.tool-card {
  flex: 1 1 160px; min-width: 150px;
  padding: 12px 14px; border-radius: 6px;
  background: var(--vscode-sideBar-background);
  border: 1px solid var(--vscode-panel-border);
  border-left: 3px solid var(--ai-accent);
}
.tool-card.no-cost { border-left-color: var(--vscode-panel-border); opacity: 0.82; }
.tool-card .tool-name { font-weight: 600; font-size: 0.92em; margin-bottom: 8px; }
.tool-card .tool-cost { font-size: 1.25em; font-weight: 700; letter-spacing: -0.01em; }
.tool-card .tool-sub { font-size: 0.76em; opacity: 0.6; margin-top: 3px; }
.tool-card .tool-nocost { font-size: 0.78em; opacity: 0.6; font-style: italic; }
.tool-chip {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 2px 9px; border-radius: 20px; white-space: nowrap;
  font-size: 0.72em; font-weight: 600;
  background: var(--ai-accent-dim); border: 1px solid var(--ai-accent-border); color: var(--ai-accent);
}
.detected-row { display: flex; flex-wrap: wrap; gap: 8px; margin: 6px 0 2px; font-size: 0.82em; }
.detected-pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 2px 10px; border-radius: 20px;
  background: var(--vscode-editorWidget-background);
}
.detected-pill .dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; }
.detected-pill .dot.on  { background: var(--ai-accent); }
.detected-pill .dot.off { background: var(--vscode-charts-red); opacity: 0.5; }
.detected-pill .dot.none { background: var(--vscode-charts-yellow); opacity: 0.6; }

/* ── Page toolbar (title + actions) ── */
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tool-btn {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 12px; border-radius: 6px; cursor: pointer;
  border: 1px solid var(--vscode-panel-border);
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
  font-family: var(--vscode-font-family); font-size: 0.86em;
  transition: background .12s, border-color .12s, transform .08s;
}
.tool-btn:hover { background: var(--vscode-button-secondaryHoverBackground); border-color: var(--ai-accent-border); }
.tool-btn:active { transform: translateY(1px); }
.tool-btn.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: transparent; }
.tool-btn.primary:hover { background: var(--vscode-button-hoverBackground); }

/* ── Filter controls ── */
.filter-bar {
  display: flex; align-items: center; gap: 16px; flex-wrap: wrap;
  padding: 10px 14px; margin: 6px 0 18px;
  background: var(--vscode-sideBar-background);
  border: 1px solid var(--vscode-panel-border); border-radius: 8px;
}
.filter-grp { display: flex; align-items: center; gap: 8px; font-size: 0.82em; }
.filter-grp > .lbl { opacity: 0.55; text-transform: uppercase; letter-spacing: 0.06em; font-size: 0.82em; }
.seg { display: inline-flex; border: 1px solid var(--vscode-panel-border); border-radius: 7px; overflow: hidden; }
.seg button {
  border: none; cursor: pointer; padding: 4px 11px;
  background: transparent; color: var(--vscode-editor-foreground);
  font-family: var(--vscode-font-family); font-size: 0.92em; opacity: 0.7;
  transition: background .12s, opacity .12s;
}
.seg button + button { border-left: 1px solid var(--vscode-panel-border); }
.seg button:hover { background: var(--ai-accent-dim); opacity: 1; }
.seg button.active { background: var(--ai-accent); color: var(--vscode-editor-background); opacity: 1; font-weight: 600; }
.filter-search {
  background: var(--vscode-input-background); color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
  border-radius: 6px; padding: 4px 9px; font-size: 0.9em; min-width: 150px;
  font-family: var(--vscode-font-family);
}
.filter-search:focus { outline: 1px solid var(--ai-accent-border); border-color: var(--ai-accent-border); }

/* ── KPI cards ── */
.kpi-grid { display: flex; flex-wrap: wrap; gap: 10px; margin: 4px 0 8px; }
.kpi {
  flex: 1 1 150px; min-width: 140px; padding: 12px 14px; border-radius: 8px;
  background: var(--vscode-sideBar-background); border: 1px solid var(--vscode-panel-border);
}
.kpi .kpi-lbl { font-size: 0.7em; text-transform: uppercase; letter-spacing: 0.06em; opacity: 0.55; margin-bottom: 5px; }
.kpi .kpi-val { font-size: 1.35em; font-weight: 700; letter-spacing: -0.02em; }
.kpi .kpi-sub { font-size: 0.74em; opacity: 0.6; margin-top: 3px; }
.delta-up   { color: var(--vscode-charts-red); }
.delta-down { color: var(--vscode-charts-green); }
.delta-flat { opacity: 0.6; }

/* ── Daily activity chart ──
   Flat fills, solid hairline gridlines (dashed gridlines read as a
   projection/threshold, not a grid); value shows on hover AND keyboard
   focus so it's not hover-only information. */
.daily-chart-wrap { position: relative; }
.daily-grid {
  position: absolute; inset: 0 0 24px 0; pointer-events: none;
}
.daily-grid-line {
  position: absolute; left: 0; right: 0;
  border-top: 1px solid var(--vscode-panel-border); opacity: 0.35;
}
.daily-chart { display: flex; align-items: flex-end; gap: 2px; height: 180px; padding: 0; position: relative; }
.daily-col {
  flex: 1 1 0; min-width: 0;
  display: flex; flex-direction: column; justify-content: flex-end;
  align-items: center; height: 100%; gap: 3px; position: relative;
  border-radius: 4px;
}
.daily-col:focus-visible { outline: 1px solid var(--ai-accent); outline-offset: 2px; }
.daily-val {
  font-size: 0.68em; opacity: 0; color: var(--vscode-editor-foreground); white-space: nowrap;
  transition: opacity .15s; line-height: 1; pointer-events: none;
  position: absolute; bottom: 100%; margin-bottom: 4px;
  background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border);
  padding: 2px 5px; border-radius: 4px; z-index: 1;
}
.daily-col:hover .daily-val, .daily-col:focus-visible .daily-val { opacity: 1; }
.daily-bar {
  width: 100%; min-height: 2px; border-radius: 3px 3px 0 0;
  background: var(--ai-accent);
  transition: height .5s cubic-bezier(.2,.7,.3,1), opacity .15s;
}
.daily-col:hover .daily-bar, .daily-col:focus-visible .daily-bar { opacity: 0.8; }
.daily-bar.empty { background: var(--vscode-editorWidget-background); }
.daily-axis {
  display: flex; justify-content: space-between;
  font-size: 0.68em; opacity: 0.5; margin-top: 6px;
  font-family: var(--vscode-editor-font-family);
}

/* ── Segmented breakdown bar (by model / by tool) ──
   Fixed categorical palette, validated for CVD-safety + contrast on both the
   default dark and light chart surfaces (see dataviz skill palette.md).
   Colors are assigned by a stable hash of each entity's name (see keyColor()
   in JS), never by rank/sort position -- so filtering or re-sorting never
   repaints a series that's still on screen. */
:root {
  --ai-cat-1: #3987e5; /* blue */
  --ai-cat-2: #199e70; /* aqua */
  --ai-cat-3: #c98500; /* yellow */
  --ai-cat-4: #9085e9; /* violet */
  --ai-cat-5: #d95926; /* orange */
}
body.vscode-light {
  --ai-cat-1: #2a78d6;
  --ai-cat-2: #1baf7a;
  --ai-cat-3: #eda100;
  --ai-cat-4: #4a3aa7;
  --ai-cat-5: #eb6834;
}
.seg-bar { display: flex; height: 14px; border-radius: 5px; margin: 8px 0 10px; gap: 2px; background: var(--vscode-editor-background); }
.seg-bar > span { transition: width .5s cubic-bezier(.2,.7,.3,1); min-width: 0; }
.seg-bar > span:first-child { border-radius: 5px 0 0 5px; }
.seg-bar > span:last-child { border-radius: 0 5px 5px 0; }
.seg-legend { display: flex; flex-wrap: wrap; gap: 12px; font-size: 0.8em; }
.seg-legend .item { display: inline-flex; align-items: center; gap: 6px; }
.seg-legend .swatch { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
.palette-0 { background: var(--ai-cat-1); }
.palette-1 { background: var(--ai-cat-2); }
.palette-2 { background: var(--ai-cat-3); }
.palette-3 { background: var(--ai-cat-4); }
.palette-4 { background: var(--ai-cat-5); }
.palette-other { background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); }

/* ── Top-project rows ── */
.rank-row { display: flex; align-items: center; gap: 10px; margin: 7px 0; font-size: 0.9em; }
.rank-name { flex: 0 0 30%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.85; }
.rank-track { flex: 1; height: 7px; border-radius: 4px; background: var(--vscode-editorWidget-background); overflow: hidden; }
.rank-fill { height: 100%; border-radius: 4px; background: linear-gradient(90deg, var(--ai-accent), rgba(0,229,176,0.4)); transition: width .5s ease; }
.rank-val { flex: 0 0 auto; font-family: var(--vscode-editor-font-family); font-size: 0.86em; opacity: 0.75; min-width: 56px; text-align: right; }

/* ── Sticky table header for long lists ── */
.scroll-table { max-height: 420px; overflow: auto; border-radius: 6px; border: 1px solid var(--vscode-panel-border); }
.scroll-table table { border-collapse: separate; border-spacing: 0; }
.scroll-table thead th { position: sticky; top: 0; z-index: 10; background: var(--vscode-editor-background); box-shadow: 0 1px 0 var(--ai-accent-border); border-bottom: none; }
tr.cur-ws td { background: var(--ai-accent-dim); }

/* ── Context-fit provider accordion ── */
.provider-accordion { display: flex; flex-direction: column; gap: 8px; }
.prov-group { border: 1px solid var(--vscode-panel-border); border-radius: 8px; overflow: hidden; background: var(--vscode-sideBar-background); }
.prov-group:hover, .prov-group:focus-within { border-color: var(--ai-accent-border); }
.prov-summary {
  display: flex; align-items: center; gap: 12px; width: 100%;
  padding: 11px 14px; cursor: pointer; text-align: left;
  background: transparent; border: none; color: var(--vscode-editor-foreground);
  font-family: var(--vscode-font-family); font-size: 0.95em;
  transition: background .12s;
}
.prov-summary:hover { background: var(--ai-accent-dim); }
.prov-summary .chevron { display: inline-block; transition: transform .25s ease; opacity: 0.6; font-size: 0.85em; }
.prov-group:hover .chevron, .prov-group:focus-within .chevron { transform: rotate(90deg); color: var(--ai-accent); opacity: 1; }
.prov-name { font-weight: 600; min-width: 92px; }
.prov-meta { opacity: 0.55; font-size: 0.85em; flex: 1; }
.prov-cost { opacity: 0.8; font-size: 0.86em; }
.fit-chip.partial { background: rgba(234,179,8,0.12); color: var(--vscode-charts-yellow); border: 1px solid rgba(234,179,8,0.3); }
/* animated reveal */
.prov-body { display: grid; grid-template-rows: 0fr; transition: grid-template-rows .22s cubic-bezier(.3,.7,.3,1); }
.prov-group:hover .prov-body, .prov-group:focus-within .prov-body { grid-template-rows: 1fr; }
.prov-body-inner { overflow: hidden; min-height: 0; }
.prov-group:hover .prov-body-inner, .prov-group:focus-within .prov-body-inner { overflow-y: auto; max-height: 300px; }
.model-row {
  display: grid; grid-template-columns: 1.6fr 0.7fr 1.3fr 0.9fr auto;
  align-items: center; gap: 10px;
  padding: 8px 14px 8px 38px;
  border-top: 1px solid var(--vscode-panel-border); font-size: 0.9em;
}
.model-row:hover { background: var(--ai-accent-dim); }
.m-name { font-weight: 500; }
.est-mark { opacity: 0.5; margin-left: 4px; cursor: help; }
.m-ctx, .m-cost { opacity: 0.75; }

/* ── distill skeleton preview ── */
.skeleton-pre {
  margin: 0; padding: 12px 16px;
  font-family: var(--vscode-editor-font-family); font-size: 0.84em;
  line-height: 1.5; white-space: pre-wrap; word-break: break-word;
  color: var(--vscode-editor-foreground); opacity: 0.92;
  background: var(--vscode-textCodeBlock-background, var(--vscode-textBlockQuote-background));
  border-top: 1px solid var(--vscode-panel-border);
}

/* ── Tab navigation bar ── */
.tab-bar {
  display: flex; margin: -24px -32px 28px;
  padding: 0 24px;
  background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-sideBar-background));
  border-bottom: 1px solid var(--vscode-panel-border);
  overflow-x: auto; white-space: nowrap;
}
.tab-btn {
  flex-shrink: 0; padding: 10px 18px; margin-bottom: -1px;
  border: none; border-bottom: 2px solid transparent;
  background: transparent; cursor: pointer;
  color: var(--vscode-editor-foreground); opacity: 0.6;
  font-family: var(--vscode-font-family); font-size: 0.92em;
  transition: opacity .15s, border-color .15s, background .15s;
}
.tab-btn:hover { opacity: 0.9; background: var(--ai-accent-dim); }
.tab-btn.active { opacity: 1; font-weight: 600; color: var(--ai-accent); border-bottom-color: var(--ai-accent); }

/* ── Entrance animation + reduced-motion ── */
section, .summary-card, .kpi, .tool-card { animation: ai-fade-in .35s ease both; }
@keyframes ai-fade-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
`;

// ── helpers ────────────────────────────────────────────────────────────────────

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function fmtCost(usd) {
  if (!usd) return '$0';
  if (usd < 0.001) return '<$0.001';
  if (usd < 0.01)  return '$' + usd.toFixed(4);
  if (usd < 100)   return '$' + usd.toFixed(2);
  return '$' + Math.round(usd).toLocaleString('en-US');
}

const DAY_MS = 24 * 60 * 60 * 1000;

// ── session analytics (pure data shaping for the charts/insights) ──────────────

function sessionTokens(s) {
  return s.inputTokens + s.cacheReadTokens + s.cacheCreateTokens + s.outputTokens;
}

// One bucket per calendar day across the window (oldest → newest), zero-filled.
// Local-date key so bucket assignment matches the user's clock, not UTC.
function localDateKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function groupByDay(sessions, days) {
  const now = Date.now();
  const buckets = [];
  const index = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const ts = now - i * DAY_MS;
    const key = localDateKey(ts);
    const b = { key, ts, label: new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }), cost: 0, tokens: 0, count: 0 };
    buckets.push(b);
    index.set(key, b);
  }
  for (const s of sessions) {
    const b = index.get(localDateKey(s.lastTs));
    if (b) { b.cost += s.costUsd; b.tokens += sessionTokens(s); b.count++; }
  }
  return buckets;
}

// Aggregate by a key fn → [{ key, cost, tokens, count }] sorted by cost desc.
function aggregateBy(sessions, keyFn) {
  const map = new Map();
  for (const s of sessions) {
    const k = keyFn(s) || 'Unknown';
    if (!map.has(k)) map.set(k, { key: k, cost: 0, tokens: 0, count: 0 });
    const e = map.get(k);
    e.cost += s.costUsd; e.tokens += sessionTokens(s); e.count++;
  }
  return [...map.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
}

// Claude cache savings: cache reads bill at 0.1× input, saving 0.9× per token.
// Uses the real per-model input rate so Haiku/Opus/Sonnet users all get accurate figures.
function cacheSavings(sessions) {
  let savedUsd = 0, cacheRead = 0, inputSide = 0;
  for (const s of sessions) {
    if (s.tool !== 'claude') continue;
    const ratePerTok = inputRate('anthropic', s.model) / 1_000_000;
    savedUsd  += s.cacheReadTokens * ratePerTok * 0.9; // saved = full price minus 0.1× paid
    cacheRead += s.cacheReadTokens;
    inputSide += s.inputTokens + s.cacheReadTokens + s.cacheCreateTokens;
  }
  if (!cacheRead) return null;
  return {
    pct: inputSide ? Math.round(cacheRead / inputSide * 100) : 0,
    usd: savedUsd,
  };
}

// Cost in the current window vs the immediately preceding window of equal length.
function periodDelta(allSessions, days) {
  const now = Date.now();
  const curStart = now - days * DAY_MS;
  const prevStart = now - 2 * days * DAY_MS;
  let cur = 0, prev = 0;
  for (const s of allSessions) {
    if (s.lastTs >= curStart) cur += s.costUsd;
    else if (s.lastTs >= prevStart) prev += s.costUsd;
  }
  const pct = prev > 0 ? Math.round((cur - prev) / prev * 100) : null;
  return { cur, prev, pct };
}

// ── Session Intelligence HTML builder ─────────────────────────────────────────

const TOOL_LABEL = { claude: 'Claude Code', codex: 'Codex CLI', gemini: 'Gemini CLI' };
const DAY_OPTIONS = [7, 14, 30, 90];

// Compact token count with the full number in a tooltip.
function tokCell(n) {
  return '<span title="' + fmtNum(n) + ' tokens">' + fmtTokens(n) + '</span>';
}

function buildSessionHtml(view) {
  const { sessions, totals, byTool, toolsDetected, allSessions, wsName, days, tool } = view;
  const nonce = crypto.randomBytes(16).toString('hex');
  const totalTok = totals
    ? totals.inputTokens + totals.cacheReadTokens + totals.cacheCreateTokens + totals.outputTokens
    : 0;

  // ── toolbar + filter bar ────────────────────────────────────────────────────
  const toolbarHtml =
    '<div class="toolbar">' +
    '<button class="tool-btn" id="refresh-btn">↻ Refresh</button>' +
    '<button class="tool-btn" id="dl-csv">⇩ CSV</button>' +
    '<button class="tool-btn" id="dl-json">⇩ JSON</button>' +
    '</div>';

  const dayBtns = DAY_OPTIONS.map(d =>
    '<button data-days="' + d + '" class="' + (d === days ? 'active' : '') + '">' + d + 'd</button>'
  ).join('');
  const toolFilterOpts = [{ id: 'all', name: 'All tools' }]
    .concat(toolsDetected.filter(t => t.sessions > 0).map(t => ({ id: t.id, name: t.name })));
  const toolBtns = toolFilterOpts.map(t =>
    '<button data-tool="' + escHtml(t.id) + '" class="' + (t.id === tool ? 'active' : '') + '">' + escHtml(t.name) + '</button>'
  ).join('');

  const filterHtml =
    '<div class="filter-bar">' +
    '<div class="filter-grp"><span class="lbl">Range</span><span class="seg" id="seg-days">' + dayBtns + '</span></div>' +
    '<div class="filter-grp"><span class="lbl">Tool</span><span class="seg" id="seg-tool">' + toolBtns + '</span></div>' +
    '<div class="filter-grp" style="flex:1;justify-content:flex-end"><input class="filter-search" id="proj-search" type="text" placeholder="Filter projects…"></div>' +
    '</div>';

  if (!totals) {
    const widen = days < 90
      ? '<button class="tool-btn primary" id="widen-range" data-days="90">Show last 90 days</button>'
      : '';
    return sessionShell(nonce, wsName, toolbarHtml + filterHtml +
      '<div class="empty-state">' +
      '<div class="empty-icon">💸</div>' +
      '<p class="empty-title">No AI coding sessions in this range</p>' +
      '<p class="empty-hint">Try a wider range, or start a session in Claude Code, Codex CLI, or Gemini CLI.</p>' +
      (widen ? '<div class="empty-actions">' + widen + '</div>' : '') +
      '</div>' +
      detectedSection(toolsDetected), '[]', days, tool);
  }

  // ── KPI insights ─────────────────────────────────────────────────────────────
  const projected = totals.costUsd / days * 30;
  const avgSession = totals.costUsd / Math.max(totals.sessions, 1);
  const delta = periodDelta(allSessions, days);
  const savings = cacheSavings(sessions);

  let deltaCard = '';
  if (delta.pct !== null) {
    const cls = delta.pct > 2 ? 'delta-up' : delta.pct < -2 ? 'delta-down' : 'delta-flat';
    const arrow = delta.pct > 2 ? '▲' : delta.pct < -2 ? '▼' : '▬';
    deltaCard = kpi('vs previous ' + days + 'd', '<span class="' + cls + '">' + arrow + ' ' + Math.abs(delta.pct) + '%</span>', fmtCost(delta.prev) + ' → ' + fmtCost(delta.cur));
  }
  const kpiHtml = totals.costUsd > 0
    ? '<div class="kpi-grid">' +
      kpi('Projected / month', fmtCost(projected), 'at current ' + days + 'd rate') +
      deltaCard +
      kpi('Avg / session', fmtCost(avgSession), totals.sessions + ' sessions') +
      (savings ? kpi('Cache saved (Claude)', '≈ ' + fmtCost(savings.usd), savings.pct + '% of input cached') : '') +
      '</div>'
    : '';

  // ── summary card ──────────────────────────────────────────────────────────────
  const summaryHtml =
    '<div class="summary-card">' +
    '<div class="summary-meta" style="flex:1">' +
    '<div class="big">AI coding spend &mdash; last ' + days + ' days</div>' +
    '<div class="score-track" style="margin-top:8px"><div class="score-fill" style="width:' +
      Math.min(totals.costUsd / (5 * days / 14) * 100, 100).toFixed(1) + '%"></div></div>' +
    '<div class="stat-strip">' +
    statBlock(fmtCost(totals.costUsd), 'Total cost') +
    statBlock(String(totals.sessions), 'Sessions') +
    statBlock(String(totals.turns), 'Turns') +
    statBlock(fmtTokens(totalTok), 'Tokens') +
    '</div></div></div>';

  // ── per-tool cards ──────────────────────────────────────────────────────────
  const toolHtml = byTool.length
    ? '<section><h2>By Tool</h2><div class="tool-grid">' + byTool.map(t => {
        const tok = t.inputTokens + t.cacheReadTokens + t.cacheCreateTokens + t.outputTokens;
        return '<div class="tool-card' + (t.hasCost ? '' : ' no-cost') + '">' +
          '<div class="tool-name">' + escHtml(t.name) + '</div>' +
          (t.hasCost ? '<div class="tool-cost">' + fmtCost(t.costUsd) + '</div>'
                     : '<div class="tool-nocost">No local cost data</div>') +
          '<div class="tool-sub">' + t.sessions + ' session' + (t.sessions === 1 ? '' : 's') +
            ' · ' + t.turns + ' turns · ' + fmtTokens(tok) + ' tok</div></div>';
      }).join('') + '</div></section>'
    : '';

  // ── daily activity chart ──────────────────────────────────────────────────────
  const daily = groupByDay(sessions, days);
  const metric = totals.costUsd > 0 ? 'cost' : 'tokens';
  const maxDay = Math.max(1, ...daily.map(d => d[metric]));
  const cols = daily.map(d => {
    const h = Math.round(d[metric] / maxDay * 100);
    const valStr = d[metric] ? (metric === 'cost' ? fmtCost(d.cost) : fmtTokens(d.tokens)) : '';
    const label = d.label + ' · ' + (metric === 'cost' ? fmtCost(d.cost) : fmtTokens(d.tokens) + ' tok') + ' · ' + d.count + ' sess';
    return '<div class="daily-col" tabindex="0" role="img" aria-label="' + escHtml(label) + '">' +
      (valStr ? '<span class="daily-val">' + escHtml(valStr) + '</span>' : '') +
      '<div class="daily-bar' + (d[metric] ? '' : ' empty') + '" style="height:' + h + '%"></div>' +
      '</div>';
  }).join('');
  // 3 horizontal grid lines at 25%, 50%, 75% from the bottom (top: 75/50/25 from the top)
  const gridLines = '<div class="daily-grid">' +
    [75, 50, 25].map(pct => '<div class="daily-grid-line" style="top:' + pct + '%"></div>').join('') +
    '</div>';
  const axis = '<div class="daily-axis">' +
    '<span>' + escHtml(daily[0]?.label || '') + '</span>' +
    '<span>' + escHtml(daily[Math.floor(daily.length / 2)]?.label || '') + '</span>' +
    '<span>' + escHtml(daily[daily.length - 1]?.label || '') + '</span></div>';
  const dailyHtml = '<section><h2>Daily ' + (metric === 'cost' ? 'Spend' : 'Tokens') + '</h2>' +
    '<div class="daily-chart-wrap">' + gridLines +
    '<div class="daily-chart">' + cols + '</div></div>' + axis + '</section>';

  // ── cost by model ─────────────────────────────────────────────────────────────
  const modelHtml = totals.costUsd > 0
    ? '<section><h2>Cost by Model</h2>' + segBreakdown(aggregateBy(sessions.filter(s => s.hasCost), s => shortModelName(s.model)), 'cost') + '</section>'
    : '';

  // ── top projects ──────────────────────────────────────────────────────────────
  const projAgg = aggregateBy(sessions, s => s.project).slice(0, 6);
  const projMetric = totals.costUsd > 0 ? 'cost' : 'tokens';
  const projMax = Math.max(1, ...projAgg.map(p => p[projMetric]));
  const projHtml = projAgg.length
    ? '<section><h2>Top Projects</h2>' + projAgg.map(p =>
        '<div class="rank-row"><span class="rank-name" title="' + escHtml(p.key) + '">' + escHtml(p.key) + '</span>' +
        '<span class="rank-track"><span class="rank-fill" style="width:' + Math.round(p[projMetric] / projMax * 100) + '%"></span></span>' +
        '<span class="rank-val">' + (projMetric === 'cost' ? fmtCost(p.cost) : fmtTokens(p.tokens)) + '</span></div>'
      ).join('') + '</section>'
    : '';

  // ── token composition ─────────────────────────────────────────────────────────
  let compositionHtml = '';
  if (totalTok > 0) {
    const seg = (cls, val, label) => {
      const pct = Math.round(val / totalTok * 100);
      return { cls, val, label, pct };
    };
    const parts = [
      seg('cr', totals.cacheReadTokens, 'Cache read'),
      seg('cc', totals.cacheCreateTokens, 'Cache create'),
      seg('inp', totals.inputTokens, 'Input'),
      seg('out', totals.outputTokens, 'Output'),
    ].filter(p => p.val > 0);
    compositionHtml = '<section><h2>Token Composition</h2><div class="token-bar-wrap">' +
      parts.map(p => '<div class="token-seg ' + p.cls + '" style="width:' + p.pct + '%" title="' + p.label + ': ' + fmtNum(p.val) + ' tok">' + (p.pct > 6 ? p.pct + '%' : '') + '</div>').join('') +
      '</div><div class="token-legend">' +
      parts.map(p => '<span><span class="tok-dot ' + p.cls + '"></span>' + p.label + ' — ' + fmtTokens(p.val) + ' (' + p.pct + '%)</span>').join('') +
      '</div></section>';
  }

  // ── token analytics ──────────────────────────────────────────────────────────
  let tokenAnalyticsHtml = '';
  if (totalTok > 0 && totals.turns > 0) {
    // Hit rate = cache reads / (cache reads + uncached inputs); create tokens are
    // write-side fills, not requests, so they don't belong in the denominator.
    const cacheEligible = totals.cacheReadTokens + totals.inputTokens;
    const cacheHitPct = cacheEligible ? Math.round(totals.cacheReadTokens / cacheEligible * 100) : 0;
    const tokPerTurn = Math.round(totalTok / totals.turns);
    const tokPerSession = Math.round(totalTok / Math.max(totals.sessions, 1));
    const outputRatio = totalTok ? +(totals.outputTokens / totalTok * 100).toFixed(1) : 0;
    tokenAnalyticsHtml = '<section><h2>Token Analytics</h2><div class="kpi-grid">' +
      kpi('Cache hit rate', cacheHitPct + '%', fmtTokens(totals.cacheReadTokens) + ' cache-read tok') +
      kpi('Tokens / turn', fmtTokens(tokPerTurn), totals.turns + ' turns total') +
      kpi('Tokens / session', fmtTokens(tokPerSession), totals.sessions + ' sessions') +
      kpi('Output ratio', outputRatio + '%', fmtTokens(totals.outputTokens) + ' out of ' + fmtTokens(totalTok) + ' total') +
      '</div></section>';
  }

  // ── repo insight ────────────────────────────────────────────────────────────
  const insightHtml = repoSummary
    ? '<div class="insight-box">&#x1F4A1; Current workspace is graded <strong>' +
      repoSummary.grade + '</strong> (' + fmtTokens(repoSummary.total) + ' tokens).' +
      (repoSummary.flaggedCount > 0
        ? ' <strong>' + repoSummary.flaggedCount + ' file(s)</strong> flagged — open the <em>Scan Report</em> and click <em>Write .aiignore</em> to trim per-session token cost.'
        : ' Repo is clean — good for AI context.') + '</div>'
    : '<div class="insight-box">&#x1F4A1; Open the <em>Scan Report</em> to cross-reference session cost with this repo\'s token breakdown.</div>';

  // ── sessions table (sticky + searchable) ─────────────────────────────────────
  const rows = sessions.slice(0, 300).map(s => {
    const tok = sessionTokens(s);
    const highlight = s.isCurrentWs ? ' class="cur-ws"' : '';
    return '<tr' + highlight + ' data-project="' + escHtml((s.project || '').toLowerCase()) + '">' +
      '<td>' + fmtDate(s.lastTs) + '</td>' +
      '<td><span class="tool-chip">' + escHtml(TOOL_LABEL[s.tool] || s.tool) + '</span></td>' +
      '<td class="file-path" title="' + escHtml(s.cwd || s.project) + '">' + escHtml(s.project) + '</td>' +
      '<td><span class="model-chip">' + escHtml(shortModelName(s.model)) + '</span></td>' +
      '<td class="mono" style="text-align:right">' + s.turns + '</td>' +
      '<td class="mono" style="text-align:right">' + tokCell(tok) + '</td>' +
      '<td class="mono" style="text-align:right">' + (s.hasCost ? fmtCost(s.costUsd) : '<span style="opacity:.4">—</span>') + '</td>' +
      '</tr>';
  }).join('');
  const tableHtml =
    '<section><h2>Sessions (' + sessions.length + ')</h2>' +
    '<div class="scroll-table"><table><thead><tr>' +
    '<th>Date</th><th>Tool</th><th>Project</th><th>Model</th>' +
    '<th style="text-align:right">Turns</th><th style="text-align:right">Tokens</th><th style="text-align:right">Est. cost</th>' +
    '</tr></thead><tbody id="sess-body">' + rows + '</tbody></table></div>' +
    '<p class="footnote">* Cost is an estimate from published per-provider token pricing (cache &amp; output rates differ by vendor). “—” = tool keeps no local token log. Highlighted = current workspace.</p>' +
    '</section>';

  // export payload (minimal, escaped for inline script)
  const exportData = sessions.map(s => ({
    date: new Date(s.lastTs).toISOString().slice(0, 10),
    tool: TOOL_LABEL[s.tool] || s.tool, project: s.project,
    model: shortModelName(s.model), turns: s.turns, tokens: sessionTokens(s),
    costUsd: s.hasCost ? +s.costUsd.toFixed(4) : null,
  }));

  const body = toolbarHtml + filterHtml + kpiHtml + summaryHtml + toolHtml +
    dailyHtml + modelHtml + projHtml + compositionHtml + tokenAnalyticsHtml + insightHtml + tableHtml +
    detectedSection(toolsDetected);

  return sessionShell(nonce, wsName, body, JSON.stringify(exportData).replace(/</g, '\\u003c'), days, tool);
}

// ── small section/html builders ────────────────────────────────────────────────

function statBlock(val, lbl) {
  return '<div class="stat-block"><div class="stat-val">' + val + '</div><div class="stat-lbl">' + lbl + '</div></div>';
}
function kpi(lbl, val, sub) {
  return '<div class="kpi"><div class="kpi-lbl">' + lbl + '</div><div class="kpi-val">' + val + '</div>' +
    (sub ? '<div class="kpi-sub">' + sub + '</div>' : '') + '</div>';
}
const PALETTE_SLOTS = 5;

// Stable string hash -> a fixed palette slot, so a given model/tool always
// gets the same color regardless of its current rank (fixes "recolor on
// filter": sorting or filtering must never repaint a series still on screen).
function keyColorSlot(key) {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h % PALETTE_SLOTS;
}

function segBreakdown(items, metric) {
  const shown = items.slice(0, PALETTE_SLOTS);
  const rest = items.slice(PALETTE_SLOTS);
  const total = items.reduce((a, x) => a + x[metric], 0) || 1;

  const entries = shown.map(x => ({ key: x.key, val: x[metric], cost: x.cost, cls: 'palette-' + keyColorSlot(x.key) }));
  if (rest.length) {
    entries.push({
      key: 'Other (' + rest.length + ')',
      val: rest.reduce((a, x) => a + x[metric], 0),
      cost: rest.reduce((a, x) => a + x.cost, 0),
      cls: 'palette-other',
    });
  }

  const bar = entries.map(e => '<span class="' + e.cls + '" style="width:' +
    (e.val / total * 100).toFixed(1) + '%" title="' + escHtml(e.key) + ': ' + fmtCost(e.cost) + '"></span>').join('');
  const legend = entries.map(e => '<span class="item"><span class="swatch ' + e.cls + '"></span>' +
    escHtml(e.key) + ' — ' + fmtCost(e.cost) + '</span>').join('');
  return '<div class="seg-bar">' + bar + '</div><div class="seg-legend">' + legend + '</div>';
}
function detectedSection(toolsDetected) {
  if (!toolsDetected || !toolsDetected.length) return '';
  const pills = toolsDetected.map(t => {
    const cls = !t.detected ? 'off' : (t.hasCost ? 'on' : 'none');
    const label = !t.detected ? 'not installed'
      : t.sessions === 0 ? 'no recent sessions'
      : t.hasCost ? t.sessions + ' w/ cost' : t.sessions + ' (no usage data)';
    return '<span class="detected-pill"><span class="dot ' + cls + '"></span>' + escHtml(t.name) + ' — ' + escHtml(label) + '</span>';
  }).join('');
  const subs = NO_LOCAL_USAGE_TOOLS.map(n =>
    '<span class="detected-pill"><span class="dot off"></span>' + escHtml(n) + ' — no local token log</span>').join('');
  return '<section><h2>Tools Detected</h2><div class="detected-row">' + pills + subs + '</div>' +
    '<p class="footnote">Subscription assistants (Copilot, Cursor, Kiro, Windsurf) don\'t write per-token usage to disk, so cost can\'t be measured locally.</p></section>';
}

function tabBar(active) {
  const TABS = [
    { id: 'report',   label: '📊 Scan Report' },
    { id: 'sessions', label: '💰 Session Costs' },
    { id: 'distill',  label: '🧭 Summaries' },
  ];
  return '<nav class="tab-bar">' +
    TABS.map(t =>
      '<button class="tab-btn' + (t.id === active ? ' active' : '') +
      '" data-tab="' + t.id + '">' + t.label + '</button>'
    ).join('') + '</nav>';
}

function sessionShell(nonce, wsName, body, exportJson, days, tool) {
  const script =
    'var v=acquireVsCodeApi();' +
    'function send(c,x){var m=Object.assign({command:c},x||{});v.postMessage(m);}' +
    'document.querySelectorAll(".tab-btn").forEach(function(b){b.addEventListener("click",function(){send("switchTab",{tab:b.dataset.tab});});});' +
    'document.getElementById("refresh-btn").onclick=function(){send("refresh");};' +
    'var segD=document.getElementById("seg-days");if(segD)segD.addEventListener("click",function(e){var b=e.target.closest("button");if(b)send("refilter",{days:+b.dataset.days,tool:' + JSON.stringify(tool) + '});});' +
    'var segT=document.getElementById("seg-tool");if(segT)segT.addEventListener("click",function(e){var b=e.target.closest("button");if(b)send("refilter",{days:' + days + ',tool:b.dataset.tool});});' +
    'var wr=document.getElementById("widen-range");if(wr)wr.onclick=function(){send("refilter",{days:+wr.dataset.days,tool:' + JSON.stringify(tool) + '});};' +
    'var DATA=' + exportJson + ';' +
    'function toCSV(){var h=["date","tool","project","model","turns","tokens","costUsd"];var lines=[h.join(",")];DATA.forEach(function(r){lines.push(h.map(function(k){var val=r[k]==null?"":(""+r[k]);return /[",\\n]/.test(val)?\'"\'+val.replace(/"/g,\'""\')+\'"\':val;}).join(","));});return lines.join("\\n");}' +
    'var d1=document.getElementById("dl-csv");if(d1)d1.onclick=function(){v.postMessage({command:"downloadFile",format:"csv",data:toCSV()});};' +
    'var d2=document.getElementById("dl-json");if(d2)d2.onclick=function(){v.postMessage({command:"downloadFile",format:"json",data:JSON.stringify(DATA,null,2)});};' +
    'var ps=document.getElementById("proj-search");if(ps)ps.addEventListener("input",function(){var q=ps.value.toLowerCase();document.querySelectorAll("#sess-body tr").forEach(function(tr){tr.style.display=(!q||tr.dataset.project.indexOf(q)>=0)?"":"none";});});';

  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'nonce-' + nonce + '\';">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>AI-Readability — Session Intelligence</title><style>' + WEBVIEW_CSS + '</style></head><body>' +
    tabBar('sessions') +
    '<div class="page-head"><div><h1>Session Intelligence</h1>' +
    '<p class="subtitle">' + escHtml(wsName || 'All projects') + ' &mdash; multi-tool AI session history</p></div></div>' +
    body +
    '<script nonce="' + nonce + '">' + script + '</script>' +
    '</body></html>';
}

// ── Context Summaries (distill) HTML builder ───────────────────────────────────

function buildDistillHtml(result, root) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const { candidates, totals } = result;

  const toolbar =
    '<div class="toolbar">' +
    '<button class="tool-btn primary" id="gen-btn">✨ Generate .ai/summaries</button>' +
    '</div>';

  if (!candidates.length) {
    const empty = '<p class="no-sessions">No high-leverage files found.<br>' +
      'Context summaries target files imported by several others — none crossed the threshold here.</p>';
    return distillShell(nonce, root, toolbar + empty);
  }

  const kpiHtml = '<div class="kpi-grid">' +
    kpi('Files', String(totals.files), 'most-referenced') +
    kpi('Original', fmtTokens(totals.originalTokens), 'full source tokens') +
    kpi('Summarized', fmtTokens(totals.summaryTokens), 'skeleton tokens') +
    kpi('Saved', totals.savedPct + '%', '≈ ' + fmtTokens(totals.savedTokens) + ' tokens') +
    '</div>';

  const intro = '<div class="insight-box">&#x1F9ED; These files are imported across your repo, so they keep landing in AI context. ' +
    'A compact API skeleton captures their <em>contract</em> at a fraction of the tokens. ' +
    'Click <strong>Generate</strong> to write <code>.ai/summaries/</code> + <code>CONTEXT_MAP.md</code>; point your AI tool there and open the full file only when it needs detail.</div>';

  const cards = candidates.map(c => {
    const savedCls = c.savedPct >= 70 ? 'fits' : c.savedPct >= 40 ? 'partial' : 'overflow';
    return '<div class="prov-group">' +
      '<button class="prov-summary" aria-expanded="false">' +
      '<span class="chevron">▸</span>' +
      '<span class="prov-name" style="min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis" title="' + escHtml(c.file) + '">' + escHtml(c.file) + '</span>' +
      '<span class="prov-meta" style="flex:0 0 auto">imported by ' + c.fanIn + '</span>' +
      '<span class="prov-cost mono">' + fmtTokens(c.tokens) + ' → ' + fmtTokens(c.summaryTokens) + '</span>' +
      '<span class="fit-chip ' + savedCls + '">−' + c.savedPct + '%</span>' +
      '</button>' +
      '<div class="prov-body"><div class="prov-body-inner"><pre class="skeleton-pre">' + escHtml(c.skeleton) + '</pre></div></div>' +
      '</div>';
  }).join('');

  const body = toolbar + kpiHtml + intro +
    '<section><h2>Summary Candidates</h2><div class="provider-accordion">' + cards + '</div>' +
    '<p class="footnote">Skeletons are generated offline (no API keys). Summaries can go stale — regenerate after big edits.</p></section>';

  return distillShell(nonce, root, body);
}

function distillShell(nonce, root, body) {
  const script =
    'var v=acquireVsCodeApi();' +
    'document.querySelectorAll(".tab-btn").forEach(function(b){b.addEventListener("click",function(){v.postMessage({command:"switchTab",tab:b.dataset.tab});});});' +
    'var g=document.getElementById("gen-btn");if(g)g.onclick=function(){v.postMessage({command:"writeSummaries"});};' +
    'window.addEventListener("message",function(e){if(e.data&&e.data.command==="generated"){' +
    'var gb=document.getElementById("gen-btn");if(gb)gb.textContent="✓ Wrote "+e.data.written+" summaries";}});';

  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'nonce-' + nonce + '\';">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>AI-Readability — Context Summaries</title><style>' + WEBVIEW_CSS + '</style></head><body>' +
    tabBar('distill') +
    '<div class="page-head"><div><h1>Context Summaries</h1>' +
    '<p class="subtitle">' + escHtml(root) + ' &mdash; compress the files your AI keeps re-reading</p></div></div>' +
    body +
    '<script nonce="' + nonce + '">' + script + '</script>' +
    '</body></html>';
}

// ── webview HTML builder ───────────────────────────────────────────────────────

function buildWebviewHtml(report) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const {
    root, grade, score, total, files, flagged,
    keptGrade, savedTokens, savedPct, patterns,
    contextFitRows, anyEstimate, fileCount, skippedFiles = 0,
  } = report;
  const top10 = files.slice(0, 10);

  // ── 1. grade headline ──────────────────────────────────────────────────────
  const summaryHtml =
    '<section id="summary">' +
    '<div class="summary-card">' +
    '<div class="grade-badge grade-' + grade + ' gi">' + grade + '</div>' +
    '<div class="summary-meta" style="flex:1">' +
    '<div class="big">Grade <span class="grade-' + grade + '">' + grade + '</span> &mdash; Score ' + score + '/100</div>' +
    '<div class="score-track"><div class="score-fill" style="width:' + score + '%"></div></div>' +
    '<div class="stat-strip">' +
    '<div class="stat-block"><div class="stat-val" title="' + fmtNum(total) + ' tokens">' + fmtTokens(total) + '</div><div class="stat-lbl">Tokens</div></div>' +
    '<div class="stat-block"><div class="stat-val">' + fileCount + '</div><div class="stat-lbl">Files</div></div>' +
    '<div class="stat-block"><div class="stat-val">' + flagged.length + '</div><div class="stat-lbl">Flagged</div></div>' +
    (skippedFiles > 0 ? '<div class="stat-block" title="Files over the maxFileBytes limit were excluded from scoring"><div class="stat-val" style="color:var(--vscode-editorWarning-foreground)">' + skippedFiles + '</div><div class="stat-lbl">Skipped (size)</div></div>' : '') +
    '</div>' +
    '</div></div>' +
    '</section>';

  // ── 2. context fit — collapsible per-provider accordion ─────────────────────
  // Group models by provider; show a concise summary row per provider, expand
  // (animated) to reveal each model. First group is open by default.
  const provGroups = [];
  for (const m of contextFitRows) {
    let g = provGroups[provGroups.length - 1];
    if (!g || g.provider !== m.provider) {
      g = { provider: m.provider, models: [] };
      provGroups.push(g);
    }
    g.models.push(m);
  }

  const modelRow = (m) => {
    const uCls = m.usagePct >= 100 ? 'u-over' : m.usagePct >= 80 ? 'u-danger' : m.usagePct >= 50 ? 'u-warn' : 'u-safe';
    const uPct = m.usagePct < 1 ? '&lt;1' : String(m.usagePct);
    const uFill = Math.min(m.usagePct, 100);
    return '<div class="model-row">' +
      '<span class="m-name">' + escHtml(m.name) + (m.estimate ? '<span class="est-mark" title="cross-tokenizer estimate">≈</span>' : '') + '</span>' +
      '<span class="m-ctx mono">' + fmtCtx(m.ctx) + '</span>' +
      '<span class="usage-cell"><span class="usage-pct ' + uCls + '">' + uPct + '%</span>' +
        '<span class="usage-mini"><span class="usage-mini-fill ' + uCls + '" style="width:' + uFill + '%"></span></span></span>' +
      '<span class="m-cost mono">$' + m.costUsd.toFixed(4) + '</span>' +
      '<span class="fit-chip ' + (m.fits ? 'fits' : 'overflow') + '">' + (m.fits ? '✓ Fits' : '✗ Over') + '</span>' +
      '</div>';
  };

  const groupHtml = provGroups.map((g, i) => {
    const costs = g.models.map(m => m.costUsd);
    const ctxs = g.models.map(m => m.ctx);
    const fitCount = g.models.filter(m => m.fits).length;
    const minCost = Math.min(...costs), maxCost = Math.max(...costs);
    const minCtx = Math.min(...ctxs), maxCtx = Math.max(...ctxs);
    const costStr = minCost === maxCost ? '$' + minCost.toFixed(3) : '$' + minCost.toFixed(3) + '–$' + maxCost.toFixed(2);
    const ctxStr = minCtx === maxCtx ? fmtCtx(minCtx) : fmtCtx(minCtx) + '–' + fmtCtx(maxCtx);
    const fitCls = fitCount === g.models.length ? 'fits' : fitCount === 0 ? 'overflow' : 'partial';
    const fitTxt = fitCount === g.models.length ? '✓ All fit' : fitCount === 0 ? '✗ None fit' : '✓ ' + fitCount + '/' + g.models.length + ' fit';
    return '<div class="prov-group">' +
      '<button class="prov-summary">' +
      '<span class="chevron">▸</span>' +
      '<span class="prov-name">' + escHtml(g.provider) + '</span>' +
      '<span class="prov-meta">' + g.models.length + ' models · ' + ctxStr + ' ctx</span>' +
      '<span class="prov-cost mono">' + costStr + '/run</span>' +
      '<span class="fit-chip ' + fitCls + '">' + fitTxt + '</span>' +
      '</button>' +
      '<div class="prov-body"><div class="prov-body-inner">' + g.models.map(modelRow).join('') + '</div></div>' +
      '</div>';
  }).join('');

  const contextFitHtml =
    '<section id="context-fit">' +
    '<h2>Context Fit by Provider</h2>' +
    '<div class="provider-accordion">' + groupHtml + '</div>' +
    '<p class="footnote">* Input tokens only &middot; prices illustrative — verify at provider docs.' +
    (anyEstimate ? ' “≈” marks cross-tokenizer estimates (Claude &amp; Gemini).' : '') +
    '</p>' +
    '</section>';

  // ── 3. token bar chart (top 10) ───────────────────────────────────────────
  const maxTokens = top10[0]?.tokens || 1;
  const topRows = top10.map(f => {
    const share = total ? (f.tokens / total * 100) : 0;
    const barW = Math.round(f.tokens / maxTokens * 100);
    return '<tr>' +
      '<td style="text-align:center;vertical-align:middle;padding-right:6px"><span class="grade-chip grade-' + f.grade + '">' + f.grade + '</span></td>' +
      '<td class="mono" style="text-align:right;padding-right:14px">' + tokCell(f.tokens) + '</td>' +
      '<td class="mono" style="opacity:0.5;min-width:44px">' + share.toFixed(1) + '%</td>' +
      '<td class="bar-cell"><div class="bar-bg"><div class="bar-fill" style="width:' + barW + '%"></div></div></td>' +
      '<td class="file-path"><span class="file-link" data-path="' + escHtml(f.file) + '" title="' + escHtml(f.file) + '">' + escHtml(f.file) + '</span></td>' +
      '</tr>';
  }).join('');

  const topFilesHtml =
    '<section id="top-files">' +
    '<h2>Token Breakdown — Top 10</h2>' +
    '<table><thead><tr>' +
    '<th style="width:40px">Grade</th><th style="text-align:right;padding-right:14px">Tokens</th><th>Share</th><th></th><th>File</th>' +
    '</tr></thead><tbody>' + topRows + '</tbody></table>' +
    '</section>';

  // ── 4. exclusion recommendation + Fix button ──────────────────────────────
  let exclusionHtml;
  if (flagged.length) {
    exclusionHtml =
      '<section id="exclusions">' +
      '<h2>Exclusion Recommendation</h2>' +
      '<div class="excl-box">' +
      'Exclude <strong>' + flagged.length + '</strong> file(s) &rarr; ' +
      'Grade <span class="gi grade-' + keptGrade + '">' + keptGrade + '</span>' +
      ' &middot; Save <strong title="' + fmtNum(savedTokens) + ' tokens">' + fmtTokens(savedTokens) + '</strong> tokens (' + savedPct + '%)' +
      '</div>' +
      '<p class="pat-hint">Patterns to add to <code>.aiignore</code>:</p>' +
      '<div class="pat-chips">' + patterns.map(p => '<span class="pat-chip">' + escHtml(p) + '</span>').join('') + '</div>' +
      '<div class="btn-row">' +
      '<button class="copy-btn" id="copy-btn">Copy patterns</button>' +
      '<button class="fix-btn" id="fix-btn">Write .aiignore</button>' +
      '</div>' +
      '</section>';
  } else {
    exclusionHtml =
      '<section id="exclusions">' +
      '<p class="clean">&#x2705; No noise detected &#x2014; this repo is clean for AI context.</p>' +
      '</section>';
  }

  // ── inline script (nonce-gated): acquireVsCodeApi + button wiring ────────
  const script =
    'var vscApi=acquireVsCodeApi();' +
    // tab switching (accordion now pure-CSS hover, no JS needed)
    'document.querySelectorAll(".tab-btn").forEach(function(b){b.addEventListener("click",function(){vscApi.postMessage({command:"switchTab",tab:b.dataset.tab});});});' +
    // fix button
    'var btn=document.getElementById("fix-btn");' +
    'if(btn){' +
    '  btn.addEventListener("click",function(){' +
    '    btn.disabled=true;btn.textContent="Writing…";' +
    '    vscApi.postMessage({command:"fix"});' +
    '  });' +
    '}' +
    // copy button
    'var copyBtn=document.getElementById("copy-btn");' +
    // Escape "<" so a file path containing "</script>" can't break out of the tag.
    'var patList=' + JSON.stringify(patterns).replace(/</g, '\\u003c') + ';' +
    'if(copyBtn){' +
    '  copyBtn.addEventListener("click",function(){' +
    '    navigator.clipboard.writeText(patList.join("\\n")).then(function(){' +
    '      copyBtn.textContent="✓ Copied!";' +
    '      setTimeout(function(){copyBtn.textContent="Copy patterns";},2000);' +
    '    });' +
    '  });' +
    '}' +
    // clickable file links
    'document.querySelectorAll(".file-link").forEach(function(el){' +
    '  el.addEventListener("click",function(){' +
    '    vscApi.postMessage({command:"openFile",path:el.getAttribute("data-path")});' +
    '  });' +
    '});' +
    // fixDone response
    'window.addEventListener("message",function(e){' +
    '  var m=e.data;' +
    '  if(m.command==="fixDone"&&btn){' +
    '    btn.textContent=m.added>0' +
    '      ?"✓ Written — "+m.added+" pattern(s) added"' +
    '      :"✓ Already up to date";' +
    '  }' +
    '});';

  return '<!DOCTYPE html><html lang="en"><head>' +
    '<meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy"' +
    ' content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'nonce-' + nonce + '\';">' +
    '<title>AI-Readability Report</title>' +
    '<style>' + WEBVIEW_CSS + '</style>' +
    '</head><body>' +
    tabBar('report') +
    '<div class="page-head">' +
    '<div><h1>AI-Readability Report</h1><p class="subtitle">' + escHtml(root) + '</p></div>' +
    '</div>' +
    summaryHtml +
    contextFitHtml +
    topFilesHtml +
    exclusionHtml +
    '<script nonce="' + nonce + '">' + script + '</script>' +
    '</body></html>';
}

// ── activate ───────────────────────────────────────────────────────────────────

function activate(context) {
  console.log('AI-Readability activated');

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'aiReadability.scan';
  statusBar.text = '🪙 AI Readability — click to scan';
  statusBar.tooltip = 'Click to scan this workspace for AI-readability.';
  statusBar.show();

  const provider = new GradeDecorationProvider();

  // ── shared fix logic (called by both the command and the webview button) ────
  async function doFix(root) {
    let report;
    try {
      report = await computeReport(root);
    } catch (err) {
      console.error('AI-Readability fix error:', err);
      return 0;
    }

    if (!report.patterns.length) return 0;

    const dest = path.join(root, '.aiignore');
    return writeAiignore(dest, report.patterns);
  }

  // ── unified webview panel (all three views share one VS Code panel tab) ───────
  function createMainPanel() {
    _mainPanel = vscode.window.createWebviewPanel(
      'aiReadabilityMain', 'AI-Readability',
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true },
    );

    _mainPanel.webview.onDidReceiveMessage(async (msg) => {
      const root = _currentRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

      // ── tab navigation ─────────────────────────────────────────────────────
      if (msg.command === 'switchTab') {
        if (msg.tab === 'report') {
          const r = root;
          if (!r) { vscode.window.showWarningMessage('AI-Readability: No folder open to scan.'); return; }
          await showReport(r, { fromTabSwitch: true });
        } else if (msg.tab === 'sessions') {
          await showSessionReport();
        } else if (msg.tab === 'distill') {
          const r = root;
          if (!r) { vscode.window.showWarningMessage('AI-Readability: No folder open.'); return; }
          await showDistillReport(r);
        }
        return;
      }

      // ── scan report messages ───────────────────────────────────────────────
      if (msg.command === 'openFile') {
        if (!root) return;
        const fullPath = path.resolve(root, msg.path);
        const rel = path.relative(root, fullPath);
        // Guard: reject traversal paths that escape the workspace root.
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
        vscode.workspace.openTextDocument(fullPath).then(
          doc => vscode.window.showTextDocument(doc, { preview: false }), () => {}
        );
        return;
      }
      if (msg.command === 'fix') {
        if (!root) return;
        const added = await doFix(root);
        if (added > 0) {
          vscode.window.showInformationMessage('AI-Readability: Written .aiignore — ' + added + ' pattern(s) added.');
          await showReport(root);
        } else {
          _mainPanel?.webview.postMessage({ command: 'fixDone', added: 0 });
        }
        return;
      }

      // ── session messages ───────────────────────────────────────────────────
      if (msg.command === 'refilter') { await showSessionReport({ days: msg.days, tool: msg.tool }); return; }
      if (msg.command === 'refresh')  { await showSessionReport({ refresh: true }); return; }
      if (msg.command === 'downloadFile') {
        const ext = msg.format === 'csv' ? 'csv' : 'json';
        const stamp = new Date().toISOString().slice(0, 10);
        const defaultUri = vscode.Uri.file(
          path.join(require('os').homedir(), 'ai-sessions-' + stamp + '.' + ext)
        );
        vscode.window.showSaveDialog({
          defaultUri,
          saveLabel: 'Save ' + ext.toUpperCase(),
          filters: ext === 'csv' ? { 'CSV': ['csv'] } : { 'JSON': ['json'] },
        }).then(uri => {
          if (!uri) return;
          vscode.workspace.fs.writeFile(uri, Buffer.from(msg.data, 'utf8')).then(
            () => vscode.window.showInformationMessage('Saved ' + path.basename(uri.fsPath)),
            err => vscode.window.showErrorMessage('AI-Readability: save failed — ' + err.message)
          );
        });
        return;
      }

      // ── distill messages ───────────────────────────────────────────────────
      if (msg.command === 'writeSummaries') {
        const r = _distillRoot || root;
        if (!r) return;
        try {
          // Reuse the candidates already shown in the preview; only re-run if stale.
          const candidates =
            (_lastDistillResult && _distillRoot === r)
              ? _lastDistillResult.candidates
              : distillRepo(r, distillOptions()).candidates;
          const w = writeSummaries(r, candidates);
          _mainPanel?.webview.postMessage({ command: 'generated', written: w.written });
          const open = await vscode.window.showInformationMessage(
            'AI-Readability: wrote ' + w.written + ' context summaries to .ai/summaries/.', 'Open CONTEXT_MAP');
          if (open) {
            vscode.workspace.openTextDocument(w.indexPath).then(
              d => vscode.window.showTextDocument(d, { preview: false }), () => {});
          }
        } catch (err) {
          vscode.window.showErrorMessage('AI-Readability: could not write summaries — ' + err.message);
        }
        return;
      }
    }, null, context.subscriptions);

    _mainPanel.onDidDispose(() => {
      _mainPanel = null; _lastReport = null; _lastReportRoot = null; _lastDistillResult = null;
      if (_distillRefreshTimer) { clearTimeout(_distillRefreshTimer); _distillRefreshTimer = null; }
    }, null, context.subscriptions);
  }

  // ── open / refresh the report panel ─────────────────────────────────────────
  async function showReport(root, opts) {
    const fromTabSwitch = opts?.fromTabSwitch;
    let report;

    if (fromTabSwitch && _lastReport && _lastReportRoot === root) {
      report = _lastReport; // instant — no re-scan
    } else {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'AI-Readability: scanning…' },
        async () => { report = await computeReport(root); }
      );
      if (!report) return;
      _lastReport = report;
      _lastReportRoot = root;

      // Sync cache + status bar on a fresh compute
      fileCache.clear();
      for (const f of report.files) {
        fileCache.set(path.resolve(root, f.file), { grade: f.grade, tokens: f.tokens, value: f.value, rel: f.file });
      }
      repoSummary = { grade: report.grade, total: report.total, score: report.score, flaggedCount: report.flagged.length };
      updateStatusBar(statusBar);
      provider.refresh();
    }

    _currentRoot = root;
    _activeTab = 'report';
    const html = buildWebviewHtml(report);

    if (_mainPanel) {
      _mainPanel.reveal(vscode.ViewColumn.One);
      _mainPanel.webview.html = html;
    } else {
      createMainPanel();
      _mainPanel.webview.html = html;
    }
  }

  // ── commands ──────────────────────────────────────────────────────────────

  const scanCmd = vscode.commands.registerCommand('aiReadability.scan', async (folderUri) => {
    const root = folderUri?.fsPath || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      vscode.window.showWarningMessage('AI-Readability: No folder to scan.');
      return;
    }
    await showReport(root);
  });

  // ── session report ─────────────────────────────────────────────────────────
  async function showSessionReport(opts) {
    const o = opts || {};
    if (o.days) _sessionFilter.days = o.days;
    if (o.tool) _sessionFilter.tool = o.tool;

    const wsPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const wsName = wsPath ? path.basename(wsPath) : undefined;

    // (Re)build the wide cache on first open, workspace switch, or explicit refresh.
    if (o.refresh || !_sessionCache || _sessionCache.wsPath !== wsPath) {
      const scope = await pickSessionScope(context);
      if (!scope) return; // consent dismissed — do not read session data

      const full = parseAllSessions(wsPath, MAX_SESSION_DAYS);
      const scoped = scope === 'workspace' ? full.sessions.filter(s => s.isCurrentWs) : full.sessions;
      _sessionCache = { wsPath, allSessions: scoped, toolsDetected: full.toolsDetected, scope };
    }

    const { allSessions, toolsDetected } = _sessionCache;
    const { days, tool } = _sessionFilter;
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const filtered = allSessions.filter(s => s.lastTs >= cutoff && (tool === 'all' || s.tool === tool));
    const { totals, byTool } = summarize(filtered);

    _activeTab = 'sessions';
    const html = buildSessionHtml({ sessions: filtered, totals, byTool, toolsDetected, allSessions, wsName, days, tool });

    if (_mainPanel) {
      _mainPanel.reveal(vscode.ViewColumn.One);
      _mainPanel.webview.html = html;
    } else {
      createMainPanel();
      _mainPanel.webview.html = html;
    }
  }

  // ── context summaries (distill) ──────────────────────────────────────────────
  function distillOptions() {
    return {
      ...scanOptions(),
      minFanIn: cfg().get('distillMinFanIn', 2),
      top: cfg().get('distillTop', 30),
    };
  }

  async function showDistillReport(root) {
    let result;
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'AI-Readability: distilling…' },
        async () => {
          result = distillRepo(root, distillOptions());
        }
      );
    } catch (err) {
      console.error('AI-Readability distill error:', err);
      vscode.window.showErrorMessage('AI-Readability: failed to generate summaries — ' + err.message);
      return;
    }
    if (!result) return;

    _distillRoot = root;
    _lastDistillResult = result;
    _activeTab = 'distill';
    const html = buildDistillHtml(result, root);

    if (_mainPanel) {
      _mainPanel.reveal(vscode.ViewColumn.One);
      _mainPanel.webview.html = html;
    } else {
      createMainPanel();
      _mainPanel.webview.html = html;
    }
  }
  showDistillReportRef = showDistillReport; // let save-time refresh re-render the panel

  const fixCmd = vscode.commands.registerCommand('aiReadability.fix', async () => {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      vscode.window.showWarningMessage('AI-Readability: No workspace folder open.');
      return;
    }
    const added = await doFix(root);
    if (added > 0) {
      vscode.window.showInformationMessage(
        'AI-Readability: Written .aiignore — ' + added + ' pattern(s) added.'
      );
      scheduleScan(provider, statusBar);
    } else {
      vscode.window.showInformationMessage(
        'AI-Readability: .aiignore already up to date or nothing to exclude.'
      );
    }
  });

  const sessionCmd = vscode.commands.registerCommand('aiReadability.sessionReport', async () => {
    await showSessionReport();
  });

  const sessionScopeCmd = vscode.commands.registerCommand('aiReadability.changeSessionScope', async () => {
    const scope = await pickSessionScope(context, { force: true });
    if (!scope) return;
    _sessionCache = null; // force re-parse under the new scope
    if (_mainPanel && _activeTab === 'sessions') await showSessionReport({ refresh: true });
    else vscode.window.showInformationMessage('AI-Readability: session data scope set to "' + (scope === 'all' ? 'All sessions' : 'Current workspace only') + '".');
  });

  const distillCmd = vscode.commands.registerCommand('aiReadability.distill', async (folderUri) => {
    const root = folderUri?.fsPath || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      vscode.window.showWarningMessage('AI-Readability: No folder to summarize.');
      return;
    }
    await showDistillReport(root);
  });

  // ── listeners ──────────────────────────────────────────────────────────────

  const editorChange = vscode.window.onDidChangeActiveTextEditor(() => updateStatusBar(statusBar));

  // Save → cheap single-file re-score (no full walk) + keep any existing summary fresh.
  const fileSave = vscode.workspace.onDidSaveTextDocument((doc) => {
    if (cfg().get('autoScanOnSave', true)) rescoreFile(provider, statusBar, doc.uri);
    refreshSummaryOnSave(doc.uri);
  });

  // Structural changes (add/remove/rename files, or editing .aiignore) need a
  // full rescan — debounced so bursts collapse into one pass.
  const fileCreate = vscode.workspace.onDidCreateFiles(() => scheduleScan(provider, statusBar));
  const fileDelete = vscode.workspace.onDidDeleteFiles(() => scheduleScan(provider, statusBar));
  const fileRename = vscode.workspace.onDidRenameFiles(() => scheduleScan(provider, statusBar));

  context.subscriptions.push(
    statusBar, provider,
    scanCmd, fixCmd, sessionCmd, distillCmd, sessionScopeCmd,
    vscode.window.registerFileDecorationProvider(provider),
    editorChange, fileSave, fileCreate, fileDelete, fileRename,
  );

  // No scan runs at activation. computeReport()'s tokenization is CPU-bound —
  // even wrapped in a promise it would still freeze the extension host as
  // soon as it runs. The first scan happens on command/click (status bar,
  // "AI-Readability: Scan Folder", or the explorer context menu).
}

function deactivate() {
  console.log('AI-Readability deactivated');
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  if (_distillRefreshTimer) { clearTimeout(_distillRefreshTimer); _distillRefreshTimer = null; }
}

module.exports = { activate, deactivate };
