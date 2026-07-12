'use strict';

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { calcCost } = require('./cost');

const ROOT = () => path.join(os.homedir(), '.claude', 'projects');

function detect() {
  try { return fs.existsSync(ROOT()); } catch { return false; }
}

function projectLabel(cwd) {
  if (!cwd) return 'Unknown project';
  return path.basename(cwd.replace(/\\/g, '/'));
}

// Claude Code: ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl
// Each assistant line carries message.usage with per-turn token counts.
//
// Two-pass approach:
//   Pass 1 – collect ALL turns per session (tracks true session start time).
//   Pass 2 – keep sessions whose last turn >= cutoff; sum tokens only for
//             turns within the window so the "14-day cost" is accurate.
function parse(workspacePath, cutoff) {
  const root = ROOT();

  let projDirs;
  try {
    projDirs = fs.readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => path.join(root, d.name));
  } catch { return []; }

  // sid -> { cwd, minTs, maxTs, turns: [{ts, u, model}] }
  const bySession = new Map();

  for (const projPath of projDirs) {
    let files;
    try { files = fs.readdirSync(projPath).filter(f => f.endsWith('.jsonl')); }
    catch { continue; }

    for (const file of files) {
      let lines;
      try { lines = fs.readFileSync(path.join(projPath, file), 'utf8').split('\n').filter(Boolean); }
      catch { continue; }

      for (const line of lines) {
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        if (obj.type !== 'assistant' || !obj.message?.usage) continue;

        const ts = new Date(obj.timestamp).getTime();
        if (isNaN(ts)) continue;

        const sid = obj.sessionId;
        if (!bySession.has(sid)) {
          bySession.set(sid, { cwd: obj.cwd || '', minTs: ts, maxTs: ts, turns: [] });
        }
        const sd = bySession.get(sid);
        if (ts < sd.minTs) sd.minTs = ts;
        if (ts > sd.maxTs) sd.maxTs = ts;
        sd.turns.push({ ts, u: obj.message.usage, model: obj.message.model });
      }
    }
  }

  // Pass 2: keep sessions with any activity within the window.
  const result = [];
  for (const [sid, sd] of bySession) {
    if (sd.maxTs < cutoff) continue; // session's last turn is before the window

    const s = mkSession(sid, sd.cwd, sd.minTs, workspacePath);
    s.lastTs = sd.maxTs;

    for (const { ts, u, model } of sd.turns) {
      if (ts < cutoff) continue; // count only in-window turns for cost totals
      if (model) s.model = model;
      const input       = u.input_tokens || 0;
      const cacheRead   = u.cache_read_input_tokens || 0;
      const cacheCreate = u.cache_creation_input_tokens || 0;
      const output      = u.output_tokens || 0;
      s.inputTokens       += input;
      s.cacheReadTokens   += cacheRead;
      s.cacheCreateTokens += cacheCreate;
      s.outputTokens      += output;
      s.costUsd += calcCost('anthropic', s.model, { input, cacheRead, cacheCreate, output });
      s.turns++;
    }

    if (s.turns > 0) result.push(s);
  }

  return result;
}

function mkSession(sid, cwd, ts, workspacePath) {
  const isCurrentWs = workspacePath
    ? cwd.replace(/\\/g, '/').toLowerCase().startsWith(workspacePath.replace(/\\/g, '/').toLowerCase())
    : false;
  return {
    tool: 'claude', sessionId: sid, cwd, project: projectLabel(cwd),
    model: 'unknown', firstTs: ts, lastTs: ts,
    inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0,
    costUsd: 0, turns: 0, isCurrentWs, hasCost: true,
  };
}

module.exports = { id: 'claude', name: 'Claude Code', detect, parse };
