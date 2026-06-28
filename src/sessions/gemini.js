'use strict';

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { calcCost } = require('./cost');

const TMP_ROOT     = () => path.join(os.homedir(), '.gemini', 'tmp');
const HISTORY_ROOT = () => path.join(os.homedir(), '.gemini', 'history');

function detect() {
  try { return fs.existsSync(TMP_ROOT()); } catch { return false; }
}

// The real workspace path is stashed in a .project_root sidecar (under tmp/ or
// history/). Lets us flag the current workspace's sessions.
function readProjectRoot(dirName) {
  for (const base of [TMP_ROOT(), HISTORY_ROOT()]) {
    const p = path.join(base, dirName, '.project_root');
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
    } catch { /* ignore */ }
  }
  return '';
}

function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }

// Best-effort token extraction — Gemini CLI only persists usage if OpenTelemetry
// file output is enabled; chat logs usually carry none.
function extractTokens(obj, acc) {
  const um = obj.usageMetadata || obj.usage_metadata || obj.usage;
  if (um) {
    acc.input  += num(um.promptTokenCount || um.prompt_tokens || um.input_tokens);
    acc.output += num(um.candidatesTokenCount || um.completion_tokens || um.output_tokens);
    acc.cacheRead += num(um.cachedContentTokenCount || um.cached_content_token_count);
    acc.found = acc.found || !!(um.promptTokenCount || um.totalTokenCount || um.input_tokens);
  }
}

// Gemini CLI: ~/.gemini/tmp/<sanitized-project>/chats/session-*.jsonl
// First line is session metadata; following lines (if any) are messages.
function parse(workspacePath, cutoff) {
  let projDirs;
  try {
    projDirs = fs.readdirSync(TMP_ROOT(), { withFileTypes: true })
      .filter(d => d.isDirectory()).map(d => d.name);
  } catch { return []; }

  const sessions = [];
  for (const dirName of projDirs) {
    const chatsDir = path.join(TMP_ROOT(), dirName, 'chats');
    let files;
    try { files = fs.readdirSync(chatsDir).filter(f => f.endsWith('.jsonl')); }
    catch { continue; }

    const cwd = readProjectRoot(dirName);
    const isCurrentWs = workspacePath && cwd
      ? cwd.replace(/\\/g, '/').toLowerCase().startsWith(workspacePath.replace(/\\/g, '/').toLowerCase())
      : false;

    for (const file of files) {
      let lines;
      try { lines = fs.readFileSync(path.join(chatsDir, file), 'utf8').split('\n').filter(Boolean); }
      catch { continue; }
      if (!lines.length) continue;

      let meta = {};
      try { meta = JSON.parse(lines[0]) || {}; } catch { /* ignore */ }

      const firstTs = new Date(meta.startTime || 0).getTime();
      const lastTs  = new Date(meta.lastUpdated || meta.startTime || 0).getTime();
      if (isNaN(lastTs) || lastTs < cutoff) continue;

      const tok = { input: 0, output: 0, cacheRead: 0, found: false };
      let turns = 0, model = 'gemini';
      for (let i = 1; i < lines.length; i++) {
        let obj;
        try { obj = JSON.parse(lines[i]); } catch { continue; }
        turns++;
        if (obj.model) model = obj.model;
        extractTokens(obj, tok);
      }

      const hasCost = tok.found;
      sessions.push({
        tool: 'gemini',
        sessionId: meta.sessionId || file.replace(/\.jsonl$/, ''),
        cwd, project: cwd ? path.basename(cwd.replace(/\\/g, '/')) : dirName,
        model, firstTs: isNaN(firstTs) ? lastTs : firstTs, lastTs,
        inputTokens: tok.input, cacheReadTokens: tok.cacheRead, cacheCreateTokens: 0, outputTokens: tok.output,
        costUsd: hasCost ? calcCost('google', model, { input: tok.input, cacheRead: tok.cacheRead, cacheCreate: 0, output: tok.output }) : 0,
        turns, isCurrentWs, hasCost,
      });
    }
  }

  return sessions;
}

module.exports = { id: 'gemini', name: 'Gemini CLI', detect, parse };
