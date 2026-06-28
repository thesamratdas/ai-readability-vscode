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
function parse(workspacePath, cutoff) {
  const root = ROOT();
  const map = new Map();

  let projDirs;
  try {
    projDirs = fs.readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => path.join(root, d.name));
  } catch { return []; }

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
        if (isNaN(ts) || ts < cutoff) continue;

        const sid = obj.sessionId;
        if (!map.has(sid)) {
          const cwd = obj.cwd || '';
          map.set(sid, mkSession(sid, cwd, ts, workspacePath));
        }
        const s = map.get(sid);
        s.firstTs = Math.min(s.firstTs, ts);
        s.lastTs  = Math.max(s.lastTs, ts);
        if (obj.message.model) s.model = obj.message.model;

        const u = obj.message.usage;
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
    }
  }

  return [...map.values()];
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
