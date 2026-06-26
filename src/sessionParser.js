'use strict';

const fs   = require('fs');
const path = require('path');
const os   = require('os');

// Anthropic token price multipliers relative to the input rate.
// Input: 1×  |  Cache read: 0.1×  |  Cache creation: 1.25×  |  Output: 5×
const MULT = { input: 1, cacheRead: 0.1, cacheCreate: 1.25, output: 5 };

// Input USD/MTok by model-id substring, longest match wins.
const INPUT_PRICE = [
  ['claude-opus-4',    5.000],
  ['claude-sonnet-4',  3.000],
  ['claude-haiku-4',   1.000],
  ['claude-3-5-sonnet',3.000],
  ['claude-3-5-haiku', 1.000],
  ['claude-3-opus',   15.000],
  ['claude-3-sonnet',  3.000],
  ['claude-3-haiku',   0.250],
];

function inputRate(modelId) {
  if (!modelId) return 3.0;
  const lower = modelId.toLowerCase();
  const match = INPUT_PRICE.find(([key]) => lower.includes(key));
  return match ? match[1] : 3.0;
}

function calcCostUsd(usage, modelId) {
  const r = inputRate(modelId) / 1_000_000;
  return (usage.input_tokens               || 0) * r * MULT.input
       + (usage.cache_read_input_tokens    || 0) * r * MULT.cacheRead
       + (usage.cache_creation_input_tokens|| 0) * r * MULT.cacheCreate
       + (usage.output_tokens              || 0) * r * MULT.output;
}

function shortModelName(modelId) {
  if (!modelId) return 'Unknown';
  const lower = modelId.toLowerCase();
  // Extract version: take last two short digit groups, skip 8-digit dates
  const nums = (lower.match(/\d+/g) || []).filter(n => n.length <= 2);
  const v = nums.length >= 2 ? nums[nums.length - 2] + '.' + nums[nums.length - 1]
          : nums.length === 1 ? nums[0] : '';
  if (lower.includes('opus'))   return 'Opus '   + v;
  if (lower.includes('sonnet')) return 'Sonnet ' + v;
  if (lower.includes('haiku'))  return 'Haiku '  + v;
  return modelId.slice(0, 20);
}

function projectLabel(cwd) {
  if (!cwd) return 'Unknown project';
  return path.basename(cwd.replace(/\\/g, '/'));
}

/**
 * Parse all Claude Code sessions from ~/.claude/projects/ (last `days` days).
 * Returns { sessions, totals } where sessions are sorted newest-first.
 * If workspacePath is provided, sessions matching that cwd are flagged.
 */
function parseClaudeCodeSessions(workspacePath, days = 14) {
  const claudeDir = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(claudeDir)) return { sessions: [], totals: null };

  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const map    = new Map(); // sessionId → session object

  let projDirs;
  try {
    projDirs = fs.readdirSync(claudeDir, { withFileTypes: true })
                 .filter(d => d.isDirectory())
                 .map(d => path.join(claudeDir, d.name));
  } catch { return { sessions: [], totals: null }; }

  for (const projPath of projDirs) {
    let files;
    try {
      files = fs.readdirSync(projPath).filter(f => f.endsWith('.jsonl'));
    } catch { continue; }

    for (const file of files) {
      let lines;
      try {
        const raw = fs.readFileSync(path.join(projPath, file), 'utf8');
        lines = raw.split('\n').filter(Boolean);
      } catch { continue; }

      for (const line of lines) {
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }

        if (obj.type !== 'assistant' || !obj.message?.usage) continue;

        const ts = new Date(obj.timestamp).getTime();
        if (isNaN(ts) || ts < cutoff) continue;

        const sid = obj.sessionId;
        if (!map.has(sid)) {
          const cwd = obj.cwd || '';
          const isCurrentWs = workspacePath
            ? cwd.replace(/\\/g, '/').toLowerCase().startsWith(
                workspacePath.replace(/\\/g, '/').toLowerCase())
            : false;
          map.set(sid, {
            sessionId:     sid,
            cwd,
            project:       projectLabel(cwd),
            model:         obj.message.model || 'unknown',
            firstTs:       ts,
            lastTs:        ts,
            inputTokens:   0,
            cacheReadTokens:   0,
            cacheCreateTokens: 0,
            outputTokens:  0,
            costUsd:       0,
            turns:         0,
            isCurrentWs,
          });
        }

        const s = map.get(sid);
        s.firstTs = Math.min(s.firstTs, ts);
        s.lastTs  = Math.max(s.lastTs,  ts);
        if (obj.message.model) s.model = obj.message.model;

        const u = obj.message.usage;
        s.inputTokens       += (u.input_tokens                || 0);
        s.cacheReadTokens   += (u.cache_read_input_tokens     || 0);
        s.cacheCreateTokens += (u.cache_creation_input_tokens || 0);
        s.outputTokens      += (u.output_tokens               || 0);
        s.costUsd           += calcCostUsd(u, s.model);
        s.turns++;
      }
    }
  }

  const sessions = Array.from(map.values()).sort((a, b) => b.lastTs - a.lastTs);

  const totals = sessions.reduce((acc, s) => {
    acc.costUsd           += s.costUsd;
    acc.inputTokens       += s.inputTokens;
    acc.cacheReadTokens   += s.cacheReadTokens;
    acc.cacheCreateTokens += s.cacheCreateTokens;
    acc.outputTokens      += s.outputTokens;
    acc.turns             += s.turns;
    acc.sessions++;
    return acc;
  }, { costUsd: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0, turns: 0, sessions: 0 });

  return { sessions, totals, shortModelName };
}

module.exports = { parseClaudeCodeSessions, shortModelName };
