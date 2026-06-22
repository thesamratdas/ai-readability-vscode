'use strict';

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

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
let _currentRoot = null; // root used for the currently displayed report

// ai-readability is ESM-only; dynamic import() bridges CJS → ESM.
let _lib = null;
async function getLib() {
  if (!_lib) _lib = await import('ai-readability');
  return _lib;
}

// ── small utilities ────────────────────────────────────────────────────────────

function fmtTokens(n) {
  return n >= 1000 ? (n / 1000).toFixed(1) + 'K' : String(n);
}

function fmtNum(n) {
  return n.toLocaleString();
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
  } else {
    statusBar.text = '🪙 Grade ' + repoSummary.grade + ' · ' + fmtTokens(repoSummary.total) + ' tok';
    statusBar.tooltip = 'AI-Readability: click to open report';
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
    repoSummary = { grade: report.grade, total: report.total };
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
body {
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  background: var(--vscode-editor-background);
  color: var(--vscode-editor-foreground);
  padding: 24px 32px 56px;
  max-width: 980px;
  margin: 0;
}
h1 { font-size: 1.35em; font-weight: 600; margin: 0 0 4px; }
h2 {
  font-size: 0.78em; font-weight: 600; text-transform: uppercase;
  letter-spacing: 0.07em; opacity: 0.5; margin: 28px 0 12px;
  border-bottom: 1px solid var(--vscode-panel-border);
  padding-bottom: 6px;
}
section { margin-bottom: 6px; }
.subtitle {
  opacity: .45; font-size: .85em; margin-bottom: 22px;
  font-family: var(--vscode-editor-font-family);
}
.mono { font-family: var(--vscode-editor-font-family); }

/* ── summary card ── */
.summary-card {
  display: flex; align-items: center; gap: 18px;
  padding: 16px 20px;
  background: var(--vscode-sideBar-background);
  border: 1px solid var(--vscode-panel-border);
  border-radius: 6px;
}
.grade-badge {
  font-size: 2.2em; font-weight: 800; width: 52px; height: 52px;
  border-radius: 8px; display: flex; align-items: center; justify-content: center;
  background: var(--vscode-badge-background);
  flex-shrink: 0;
}
.summary-meta .big { font-size: 1.1em; font-weight: 600; margin-bottom: 4px; }
.summary-meta .dim { opacity: .55; font-size: .88em; }

/* ── grade colours (VS Code charts namespace, available since VS Code 1.63) ── */
.grade-A { color: var(--vscode-charts-green); }
.grade-B { color: var(--vscode-charts-blue); }
.grade-C { color: var(--vscode-charts-yellow); }
.grade-D { color: var(--vscode-charts-orange); }
.grade-F { color: var(--vscode-charts-red); }
.gi { font-weight: 700; }

/* ── tables ── */
table { border-collapse: collapse; width: 100%; }
th {
  text-align: left; padding: 5px 10px;
  font-size: .78em; text-transform: uppercase; letter-spacing: .05em;
  opacity: .5; border-bottom: 1px solid var(--vscode-panel-border);
}
td {
  padding: 5px 10px;
  border-bottom: 1px solid var(--vscode-list-hoverBackground);
}
td.grade { font-weight: 700; text-align: center; }
.file-path {
  opacity: .8; max-width: 440px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

/* ── token bar chart ── */
.bar-cell { width: 90px; }
.bar-bg {
  height: 5px;
  background: var(--vscode-editorWidget-background);
  border: 1px solid var(--vscode-panel-border);
  border-radius: 3px; overflow: hidden;
}
.bar-fill {
  height: 100%;
  background: var(--vscode-progressBar-background);
  border-radius: 3px;
}

/* ── context fit table ── */
.prov-row td {
  font-weight: 600; font-size: .82em;
  padding-top: 14px; padding-bottom: 2px;
  border-bottom: none; opacity: .55;
  text-transform: uppercase; letter-spacing: .04em;
}
.fits     { color: var(--vscode-charts-green); font-weight: 600; }
.overflow { color: var(--vscode-charts-red);   font-weight: 600; }

/* ── exclusion recommendation ── */
.excl-box {
  padding: 11px 16px; line-height: 1.65; margin-bottom: 12px;
  background: var(--vscode-inputValidation-infoBackground);
  border-left: 3px solid var(--vscode-inputValidation-infoBorder);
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
  background: var(--vscode-diffEditor-insertedLineBackground);
  border-left: 3px solid var(--vscode-charts-green);
  border-radius: 0 4px 4px 0;
}
.footnote { opacity: .35; font-size: .78em; margin-top: 10px; }

/* ── Fix button ── */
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
`;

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
    '<div class="grade-badge grade-' + grade + '">' + grade + '</div>' +
    '<div class="summary-meta">' +
    '<div class="big">Score ' + score + '/100 — Grade ' + grade + '</div>' +
    '<div class="dim">' + fmtNum(total) + ' tokens &bull; ' + fileCount + ' files scanned</div>' +
    '</div></div>' +
    '</section>';

  // ── 2. context fit per model ───────────────────────────────────────────────
  const fitRows = contextFitRows.map(m => {
    let out = '';
    if (m.providerHeader) {
      out += '<tr class="prov-row"><td colspan="5">' + escHtml(m.providerHeader) + '</td></tr>';
    }
    out +=
      '<tr>' +
      '<td>' + escHtml(m.name) + '</td>' +
      '<td class="mono">' + fmtCtx(m.ctx) + ' tok</td>' +
      '<td class="mono">' + m.usagePct + '%</td>' +
      '<td class="mono">$' + m.costUsd.toFixed(4) + '/run</td>' +
      '<td class="mono ' + (m.fits ? 'fits' : 'overflow') + '">' + (m.fits ? '✓ fits' : '✗ over') + '</td>' +
      '</tr>';
    return out;
  }).join('');

  const contextFitHtml =
    '<section id="context-fit">' +
    '<h2>Context Fit per Model</h2>' +
    '<table><thead><tr>' +
    '<th>Model</th><th>Context</th><th>Usage</th><th>$/run</th><th>Fits?</th>' +
    '</tr></thead><tbody>' + fitRows + '</tbody></table>' +
    '<p class="footnote">* Input tokens only &middot; prices illustrative — verify at provider docs.</p>' +
    '</section>';

  // ── 3. token bar chart (top 10) ───────────────────────────────────────────
  const maxTokens = top10[0]?.tokens || 1;
  const topRows = top10.map(f => {
    const share = total ? (f.tokens / total * 100) : 0;
    const barW = Math.round(f.tokens / maxTokens * 100);
    return '<tr>' +
      '<td class="grade grade-' + f.grade + '">' + f.grade + '</td>' +
      '<td class="mono">' + fmtNum(f.tokens) + '</td>' +
      '<td class="mono">' + share.toFixed(1) + '%</td>' +
      '<td class="bar-cell"><div class="bar-bg"><div class="bar-fill" style="width:' + barW + '%"></div></div></td>' +
      '<td class="file-path" title="' + escHtml(f.file) + '">' + escHtml(f.file) + '</td>' +
      '</tr>';
  }).join('');

  const topFilesHtml =
    '<section id="top-files">' +
    '<h2>Top 10 Worst Offenders</h2>' +
    '<table><thead><tr>' +
    '<th>Grade</th><th>Tokens</th><th>Share</th><th></th><th>File</th>' +
    '</tr></thead><tbody>' + topRows + '</tbody></table>' +
    '</section>';

  // ── 4. exclusion recommendation + Fix button ──────────────────────────────
  let exclusionHtml;
  if (flagged.length) {
    exclusionHtml =
      '<section id="exclusions">' +
      '<h2>Exclusion Recommendation</h2>' +
      '<p class="excl-box">' +
      'Exclude <strong>' + flagged.length + '</strong> file(s) &rarr; ' +
      'Grade <span class="gi grade-' + keptGrade + '">' + keptGrade + '</span>' +
      ' &middot; Save <strong>' + fmtNum(savedTokens) + '</strong> tokens (' + savedPct + '%)' +
      '</p>' +
      '<p class="pat-hint">Patterns to add to <code>.aiignore</code>:</p>' +
      '<pre class="patterns">' + patterns.map(escHtml).join('\n') + '</pre>' +
      '<button class="fix-btn" id="fix-btn">Write .aiignore</button>' +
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
    'var btn=document.getElementById("fix-btn");' +
    'if(btn){' +
    '  btn.addEventListener("click",function(){' +
    '    btn.disabled=true;' +
    '    btn.textContent="Writing…";' +
    '    vscApi.postMessage({command:"fix"});' +
    '  });' +
    '}' +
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
    repoSummary = { grade: report.grade, total: report.total };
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
        if (msg.command !== 'fix') return;
        const fixRoot = _currentRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!fixRoot) return;

        const added = await doFix(fixRoot);

        if (added > 0) {
          vscode.window.showInformationMessage(
            'AI-Readability: Written .aiignore — ' + added + ' pattern(s) added.'
          );
          // Re-scan with the new .aiignore applied and replace the entire webview HTML
          await showReport(fixRoot);
        } else {
          // Nothing new written — update the button to "Already up to date"
          if (_reportPanel) {
            _reportPanel.webview.postMessage({ command: 'fixDone', added: 0 });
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

  // ── listeners ──────────────────────────────────────────────────────────────

  const editorChange = vscode.window.onDidChangeActiveTextEditor(() => updateStatusBar(statusBar));
  const fileSave = vscode.workspace.onDidSaveTextDocument(() => scheduleScan(provider, statusBar));

  context.subscriptions.push(
    statusBar, provider,
    scanCmd, fixCmd,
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
