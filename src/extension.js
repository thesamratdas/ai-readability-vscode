'use strict';

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { parseClaudeCodeSessions, shortModelName } = require('./sessionParser');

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
let _reportPanel = null;
let _sessionPanel = null;
let _currentRoot = null; // root used for the currently displayed report

// ai-readability is ESM-only; dynamic import() bridges CJS → ESM.
let _lib = null;
async function getLib() {
  if (!_lib) _lib = await import('ai-readability');
  return _lib;
}

// ── small utilities ────────────────────────────────────────────────────────────

function fmtTokens(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000)     return (n / 1_000).toFixed(1) + 'K';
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
  const { scoreRepo, gradeOf, MODELS, reasonFor, computePatterns } = await getLib();
  const result = scoreRepo(root);
  const { total, score, grade, files } = result;

  if (!files.length) {
    return {
      root, total: 0, score: 0, grade: 'F', files: [], flagged: [],
      keptTokens: 0, keptGrade: 'F', savedTokens: 0, savedPct: 0,
      patterns: [], contextFitRows: [], fileCount: 0,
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

  // All models: context window usage + cost per run
  let lastProv = '';
  const contextFitRows = MODELS.map(m => {
    const providerHeader = m.provider !== lastProv ? (lastProv = m.provider, m.provider) : null;
    return {
      providerHeader,
      name: m.name,
      ctx: m.ctx,
      fits: total <= m.ctx,
      usagePct: +((total / m.ctx) * 100).toFixed(1),
      costUsd: +(total / 1e6 * m.usdPerMTok).toFixed(4),
    };
  });

  return {
    root, total, score, grade, files, flagged,
    keptTokens, keptGrade, savedTokens, savedPct,
    patterns, contextFitRows, fileCount: files.length,
  };
}

// ── status bar ─────────────────────────────────────────────────────────────────

function updateStatusBar(statusBar) {
  if (!repoSummary) {
    statusBar.text = '$(loading~spin) AI-Readability…';
    statusBar.tooltip = 'Scanning workspace…';
    statusBar.color = undefined;
  } else {
    statusBar.text = '🪙 Grade ' + repoSummary.grade + ' · ' + fmtTokens(repoSummary.total) + ' tok';
    const flaggedPart = repoSummary.flaggedCount > 0
      ? ' · ' + repoSummary.flaggedCount + ' file(s) flagged'
      : '';
    statusBar.tooltip = 'Score ' + repoSummary.score + '/100' + flaggedPart + ' · click to open report';
    statusBar.color = new vscode.ThemeColor('aiReadability.grade' + repoSummary.grade);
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
      fileCache.set(path.resolve(scanRoot, f.file), { grade: f.grade, tokens: f.tokens });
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

  provideFileDecoration(uri) {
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
  color: var(--ai-accent); opacity: 0.75;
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
  display: flex; height: 18px; border-radius: 4px; overflow: hidden;
  margin: 10px 0 8px;
}
.token-seg {
  display: flex; align-items: center; justify-content: center;
  font-size: 0.68em; font-weight: 700;
  color: var(--vscode-editor-background);
  overflow: hidden; white-space: nowrap; transition: width 0.4s ease;
  min-width: 0;
}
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
.no-sessions {
  padding: 24px 20px; text-align: center;
  opacity: 0.5; font-size: 0.92em;
}
`;

// ── helpers ────────────────────────────────────────────────────────────────────

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function fmtCost(usd) {
  if (usd < 0.001) return '<$0.001';
  if (usd < 0.01)  return '$' + usd.toFixed(4);
  return '$' + usd.toFixed(3);
}

// ── Session Intelligence HTML builder ─────────────────────────────────────────

function buildSessionHtml(sessions, totals, wsName) {
  const nonce = crypto.randomBytes(16).toString('hex');

  const totalTok = totals
    ? totals.inputTokens + totals.cacheReadTokens + totals.cacheCreateTokens + totals.outputTokens
    : 0;

  // ── summary card ──────────────────────────────────────────────────────────
  const summaryHtml = totals
    ? '<div class="summary-card">' +
      '<div class="summary-meta" style="flex:1">' +
      '<div class="big">Claude Code &mdash; last 14 days</div>' +
      '<div class="score-track" style="margin-top:8px"><div class="score-fill" style="width:' +
        Math.min(totals.costUsd / 5 * 100, 100).toFixed(1) + '%"></div></div>' +
      '<div class="stat-strip">' +
      '<div class="stat-block"><div class="stat-val">' + fmtCost(totals.costUsd) + '</div><div class="stat-lbl">Total cost</div></div>' +
      '<div class="stat-block"><div class="stat-val">' + totals.sessions + '</div><div class="stat-lbl">Sessions</div></div>' +
      '<div class="stat-block"><div class="stat-val">' + totals.turns + '</div><div class="stat-lbl">Turns</div></div>' +
      '<div class="stat-block"><div class="stat-val">' + fmtTokens(totalTok) + '</div><div class="stat-lbl">Tokens</div></div>' +
      '</div></div></div>'
    : '<p class="no-sessions">No Claude Code sessions found in the last 14 days.</p>';

  // ── token composition bar ─────────────────────────────────────────────────
  let compositionHtml = '';
  if (totals && totalTok > 0) {
    const crPct  = Math.round(totals.cacheReadTokens   / totalTok * 100);
    const ccPct  = Math.round(totals.cacheCreateTokens / totalTok * 100);
    const inPct  = Math.round(totals.inputTokens       / totalTok * 100);
    const outPct = Math.max(0, 100 - crPct - ccPct - inPct);
    compositionHtml =
      '<section>' +
      '<h2>Token Composition</h2>' +
      '<div class="token-bar-wrap">' +
      (crPct  ? '<div class="token-seg cr"  style="width:' + crPct  + '%" title="Cache read: '   + fmtNum(totals.cacheReadTokens)   + ' tok">' + (crPct  > 6 ? crPct  + '%' : '') + '</div>' : '') +
      (ccPct  ? '<div class="token-seg cc"  style="width:' + ccPct  + '%" title="Cache create: ' + fmtNum(totals.cacheCreateTokens) + ' tok">' + (ccPct  > 6 ? ccPct  + '%' : '') + '</div>' : '') +
      (inPct  ? '<div class="token-seg inp" style="width:' + inPct  + '%" title="Input: '        + fmtNum(totals.inputTokens)       + ' tok">' + (inPct  > 6 ? inPct  + '%' : '') + '</div>' : '') +
      (outPct ? '<div class="token-seg out" style="width:' + outPct + '%" title="Output: '       + fmtNum(totals.outputTokens)      + ' tok">' + (outPct > 6 ? outPct + '%' : '') + '</div>' : '') +
      '</div>' +
      '<div class="token-legend">' +
      '<span><span class="tok-dot cr"></span>Cache read — ' + fmtNum(totals.cacheReadTokens)   + ' tok (' + crPct  + '%)</span>' +
      '<span><span class="tok-dot cc"></span>Cache create — ' + fmtNum(totals.cacheCreateTokens) + ' tok (' + ccPct  + '%)</span>' +
      '<span><span class="tok-dot inp"></span>Input — '        + fmtNum(totals.inputTokens)       + ' tok (' + inPct  + '%)</span>' +
      '<span><span class="tok-dot out"></span>Output — '       + fmtNum(totals.outputTokens)      + ' tok (' + outPct + '%)</span>' +
      '</div>' +
      '</section>';
  }

  // ── repo scan insight ──────────────────────────────────────────────────────
  const insightHtml = repoSummary
    ? '<div class="insight-box">&#x1F4A1; Current workspace is graded <strong>' +
      repoSummary.grade + '</strong> (' + fmtTokens(repoSummary.total) + ' tokens).' +
      (repoSummary.flaggedCount > 0
        ? ' <strong>' + repoSummary.flaggedCount + ' file(s)</strong> flagged — run <em>Scan Folder</em> and click <em>Write .aiignore</em> to trim your per-session token cost.'
        : ' Repo is clean — good for AI context.') +
      '</div>'
    : '<div class="insight-box">&#x1F4A1; Run <em>AI-Readability: Scan Folder</em> to cross-reference session cost with your repo\'s token breakdown.</div>';

  // ── sessions table ─────────────────────────────────────────────────────────
  let tableHtml = '';
  if (sessions.length) {
    const rows = sessions.map(s => {
      const tok = s.inputTokens + s.cacheReadTokens + s.cacheCreateTokens + s.outputTokens;
      const highlight = s.isCurrentWs ? ' style="background:var(--ai-accent-dim)"' : '';
      return '<tr' + highlight + '>' +
        '<td>' + fmtDate(s.lastTs) + '</td>' +
        '<td class="file-path" title="' + escHtml(s.cwd) + '">' + escHtml(s.project) + '</td>' +
        '<td><span class="model-chip">' + escHtml(shortModelName(s.model)) + '</span></td>' +
        '<td class="mono" style="text-align:right">' + s.turns + '</td>' +
        '<td class="mono" style="text-align:right">' + fmtNum(tok) + '</td>' +
        '<td class="mono" style="text-align:right">' + fmtCost(s.costUsd) + '</td>' +
        '</tr>';
    }).join('');
    tableHtml =
      '<section>' +
      '<h2>Sessions</h2>' +
      '<table><thead><tr>' +
      '<th>Date</th><th>Project</th><th>Model</th>' +
      '<th style="text-align:right">Turns</th>' +
      '<th style="text-align:right">Tokens</th>' +
      '<th style="text-align:right">Est. cost</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table>' +
      '<p class="footnote">* Cost estimated from Anthropic token pricing. Cache read 0.1× input rate · Cache create 1.25× · Output 5×. Highlighted rows = current workspace.</p>' +
      '</section>';
  } else {
    tableHtml = '<p class="no-sessions">No sessions found in the last 14 days.</p>';
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI-Readability — Session Intelligence</title>
<style>${WEBVIEW_CSS}</style>
</head>
<body>
<h1>Session Intelligence</h1>
<p class="subtitle">${escHtml(wsName || 'All projects')} &mdash; Claude Code history</p>
${summaryHtml}
${insightHtml}
${compositionHtml}
${tableHtml}
</body>
</html>`;
}

// ── webview HTML builder ───────────────────────────────────────────────────────

function buildWebviewHtml(report) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const {
    root, grade, score, total, files, flagged,
    keptGrade, savedTokens, savedPct, patterns,
    contextFitRows, fileCount,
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
    '<div class="stat-block"><div class="stat-val">' + fmtNum(total) + '</div><div class="stat-lbl">Tokens</div></div>' +
    '<div class="stat-block"><div class="stat-val">' + fileCount + '</div><div class="stat-lbl">Files</div></div>' +
    '<div class="stat-block"><div class="stat-val">' + flagged.length + '</div><div class="stat-lbl">Flagged</div></div>' +
    '</div>' +
    '</div></div>' +
    '</section>';

  // ── 2. context fit per model ───────────────────────────────────────────────
  const fitRows = contextFitRows.map(m => {
    let out = '';
    if (m.providerHeader) {
      out += '<tr class="prov-row"><td colspan="5">' + escHtml(m.providerHeader) + '</td></tr>';
    }
    const uCls = m.usagePct >= 100 ? 'u-over' : m.usagePct >= 80 ? 'u-danger' : m.usagePct >= 50 ? 'u-warn' : 'u-safe';
    const uPct = m.usagePct < 1 ? '&lt;1' : String(m.usagePct);
    const uFill = Math.min(m.usagePct, 100);
    out +=
      '<tr>' +
      '<td>' + escHtml(m.name) + '</td>' +
      '<td class="mono">' + fmtCtx(m.ctx) + '</td>' +
      '<td class="usage-cell"><span class="usage-pct ' + uCls + '">' + uPct + '%</span>' +
        '<span class="usage-mini"><span class="usage-mini-fill ' + uCls + '" style="width:' + uFill + '%"></span></span></td>' +
      '<td class="mono">$' + m.costUsd.toFixed(4) + '</td>' +
      '<td><span class="fit-chip ' + (m.fits ? 'fits' : 'overflow') + '">' + (m.fits ? '✓ Fits' : '✗ Overflow') + '</span></td>' +
      '</tr>';
    return out;
  }).join('');

  const contextFitHtml =
    '<section id="context-fit">' +
    '<h2>Context Fit per Model</h2>' +
    '<table><thead><tr>' +
    '<th>Model</th><th>Context window</th><th>Usage</th><th>Cost / run</th><th>Fits?</th>' +
    '</tr></thead><tbody>' + fitRows + '</tbody></table>' +
    '<p class="footnote">* Input tokens only &middot; prices illustrative — verify at provider docs.</p>' +
    '</section>';

  // ── 3. token bar chart (top 10) ───────────────────────────────────────────
  const maxTokens = top10[0]?.tokens || 1;
  const topRows = top10.map(f => {
    const share = total ? (f.tokens / total * 100) : 0;
    const barW = Math.round(f.tokens / maxTokens * 100);
    return '<tr>' +
      '<td style="text-align:center;vertical-align:middle;padding-right:6px"><span class="grade-chip grade-' + f.grade + '">' + f.grade + '</span></td>' +
      '<td class="mono" style="text-align:right;padding-right:14px">' + fmtNum(f.tokens) + '</td>' +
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
      ' &middot; Save <strong>' + fmtNum(savedTokens) + '</strong> tokens (' + savedPct + '%)' +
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

  // ── inline script (nonce-gated): acquireVsCodeApi + Fix button wiring ─────
  const script =
    'var vscApi=acquireVsCodeApi();' +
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
    'var patList=' + JSON.stringify(patterns) + ';' +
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
    '<h1>AI-Readability Report</h1>' +
    '<p class="subtitle">' + escHtml(root) + '</p>' +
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
  statusBar.text = '$(loading~spin) AI-Readability…';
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

    const { writeAiignore } = await getLib();
    const dest = path.join(root, '.aiignore');
    return writeAiignore(dest, report.patterns);
  }

  // ── open / refresh the report panel ─────────────────────────────────────────
  async function showReport(root) {
    let report;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'AI-Readability: scanning…' },
      async () => { report = await computeReport(root); }
    );
    if (!report) return;

    _currentRoot = root;

    // Sync cache + status bar whenever we do a full compute
    fileCache.clear();
    for (const f of report.files) {
      fileCache.set(path.resolve(root, f.file), { grade: f.grade, tokens: f.tokens });
    }
    repoSummary = { grade: report.grade, total: report.total, score: report.score, flaggedCount: report.flagged.length };
    updateStatusBar(statusBar);
    provider.refresh();

    const html = buildWebviewHtml(report);

    if (_reportPanel) {
      _reportPanel.reveal(vscode.ViewColumn.One);
      _reportPanel.webview.html = html;
    } else {
      _reportPanel = vscode.window.createWebviewPanel(
        'aiReadabilityReport',
        'AI-Readability Report',
        vscode.ViewColumn.One,
        { enableScripts: true, retainContextWhenHidden: true },
      );
      _reportPanel.webview.html = html;

      // Handle Fix button messages from the webview
      _reportPanel.webview.onDidReceiveMessage(async (msg) => {
        const msgRoot = _currentRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!msgRoot) return;

        if (msg.command === 'openFile') {
          const fullPath = path.resolve(msgRoot, msg.path);
          vscode.workspace.openTextDocument(fullPath).then(
            doc => vscode.window.showTextDocument(doc, { preview: false }),
            () => {}
          );
          return;
        }

        if (msg.command === 'fix') {
          const added = await doFix(msgRoot);
          if (added > 0) {
            vscode.window.showInformationMessage(
              'AI-Readability: Written .aiignore — ' + added + ' pattern(s) added.'
            );
            await showReport(msgRoot);
          } else {
            if (_reportPanel) {
              _reportPanel.webview.postMessage({ command: 'fixDone', added: 0 });
            }
          }
        }
      }, null, context.subscriptions);

      _reportPanel.onDidDispose(() => { _reportPanel = null; }, null, context.subscriptions);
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
  function showSessionReport() {
    const wsPath  = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const wsName  = wsPath ? path.basename(wsPath) : undefined;
    const { sessions, totals } = parseClaudeCodeSessions(wsPath);
    const html = buildSessionHtml(sessions, totals, wsName);

    if (_sessionPanel) {
      _sessionPanel.reveal(vscode.ViewColumn.One);
      _sessionPanel.webview.html = html;
    } else {
      _sessionPanel = vscode.window.createWebviewPanel(
        'aiReadabilitySession',
        'AI-Readability: Sessions',
        vscode.ViewColumn.One,
        { enableScripts: false, retainContextWhenHidden: true },
      );
      _sessionPanel.webview.html = html;
      _sessionPanel.onDidDispose(() => { _sessionPanel = null; }, null, context.subscriptions);
    }
  }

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

  const sessionCmd = vscode.commands.registerCommand('aiReadability.sessionReport', () => {
    showSessionReport();
  });

  // ── listeners ──────────────────────────────────────────────────────────────

  const editorChange = vscode.window.onDidChangeActiveTextEditor(() => updateStatusBar(statusBar));
  const fileSave = vscode.workspace.onDidSaveTextDocument(() => scheduleScan(provider, statusBar));

  context.subscriptions.push(
    statusBar, provider,
    scanCmd, fixCmd, sessionCmd,
    vscode.window.registerFileDecorationProvider(provider),
    editorChange, fileSave,
  );

  // Initial background scan (async, does not block activation)
  runScan(provider, statusBar);
}

function deactivate() {
  console.log('AI-Readability deactivated');
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
}

module.exports = { activate, deactivate };
