'use strict';

// Multi-tool session intelligence.
//
// Each adapter in ./sessions/ self-detects its data directory and parses local
// session logs into ONE normalized shape:
//
//   { tool, sessionId, cwd, project, model, firstTs, lastTs,
//     inputTokens, cacheReadTokens, cacheCreateTokens, outputTokens,
//     costUsd, turns, isCurrentWs, hasCost }
//
// To support a new tool, drop a module in ./sessions/ exporting
// { id, name, detect(), parse(workspacePath, cutoff) } and register it below.
//
// Note: GitHub Copilot, Cursor, and Amazon Kiro are subscription-based and do
// not write local per-token usage logs, so they cannot report cost the way the
// CLI tools can — they are surfaced in the UI as "no local usage data".

const { shortModelName } = require('./sessions/cost');

const ADAPTERS = [
  require('./sessions/claude'),
  require('./sessions/codex'),
  require('./sessions/gemini'),
];

// Tools we know about that can't expose local token usage (shown for context).
const NO_LOCAL_USAGE_TOOLS = ['GitHub Copilot', 'Cursor', 'Amazon Kiro', 'Windsurf'];

// id → display name, for filtered re-aggregation in the UI.
const TOOL_NAMES = ADAPTERS.reduce((m, a) => (m[a.id] = a.name, m), {});

function emptyTotals() {
  return {
    costUsd: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
    outputTokens: 0, turns: 0, sessions: 0,
  };
}

function addToTotals(acc, s) {
  acc.costUsd           += s.costUsd;
  acc.inputTokens       += s.inputTokens;
  acc.cacheReadTokens   += s.cacheReadTokens;
  acc.cacheCreateTokens += s.cacheCreateTokens;
  acc.outputTokens      += s.outputTokens;
  acc.turns             += s.turns;
  acc.sessions++;
}

/**
 * Parse sessions across every registered AI tool (last `days` days).
 * @returns { sessions, totals, byTool, toolsDetected }
 *   - sessions: normalized, newest-first
 *   - totals:   aggregate across all tools
 *   - byTool:   [{ id, name, ...totals, hasCost }] for tools with ≥1 session
 *   - toolsDetected: [{ id, name, detected, sessions, hasCost }] for ALL adapters
 */
function parseAllSessions(workspacePath, days = 14) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let sessions = [];
  const toolsDetected = [];

  for (const adapter of ADAPTERS) {
    let detected = false;
    try { detected = adapter.detect(); } catch { detected = false; }

    let parsed = [];
    if (detected) {
      try { parsed = adapter.parse(workspacePath, cutoff) || []; }
      catch (err) { console.error('AI-Readability: ' + adapter.id + ' adapter failed:', err); parsed = []; }
    }

    toolsDetected.push({
      id: adapter.id, name: adapter.name, detected,
      sessions: parsed.length, hasCost: parsed.some(s => s.hasCost),
    });
    sessions = sessions.concat(parsed);
  }

  sessions.sort((a, b) => b.lastTs - a.lastTs);

  const { totals, byTool } = summarize(sessions);
  return { sessions, totals, byTool, toolsDetected };
}

/**
 * Aggregate an arbitrary subset of normalized sessions into totals + per-tool
 * rollups. Used to re-aggregate after the UI applies day/tool filters.
 */
function summarize(sessions) {
  const totals = sessions.reduce((acc, s) => (addToTotals(acc, s), acc), emptyTotals());

  const toolMap = new Map();
  for (const s of sessions) {
    if (!toolMap.has(s.tool)) {
      toolMap.set(s.tool, { id: s.tool, name: TOOL_NAMES[s.tool] || s.tool, hasCost: false, ...emptyTotals() });
    }
    const t = toolMap.get(s.tool);
    addToTotals(t, s);
    if (s.hasCost) t.hasCost = true;
  }
  const byTool = [...toolMap.values()].sort((a, b) => b.costUsd - a.costUsd || b.sessions - a.sessions);

  return { totals: sessions.length ? totals : null, byTool };
}

// Back-compat alias for older callers.
function parseClaudeCodeSessions(workspacePath, days = 14) {
  const all = parseAllSessions(workspacePath, days);
  const sessions = all.sessions.filter(s => s.tool === 'claude');
  return { sessions, totals: sessions.length ? all.byTool.find(t => t.id === 'claude') : null, shortModelName };
}

module.exports = {
  parseAllSessions,
  parseClaudeCodeSessions,
  summarize,
  shortModelName,
  NO_LOCAL_USAGE_TOOLS,
  TOOL_NAMES,
};
