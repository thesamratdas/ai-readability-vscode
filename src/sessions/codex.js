'use strict';

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { calcCost } = require('./cost');

const SESSION_DIRS = () => [
  path.join(os.homedir(), '.codex', 'sessions'),
  path.join(os.homedir(), '.codex', 'archived_sessions'),
];

function detect() {
  try { return SESSION_DIRS().some(d => fs.existsSync(d)); } catch { return false; }
}

// Recursively collect rollout-*.jsonl files under the YYYY/MM/DD layout.
function collectRollouts(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collectRollouts(p, out);
    else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) out.push(p);
  }
}

function projectLabel(cwd) {
  if (!cwd) return 'Unknown project';
  return path.basename(cwd.replace(/\\/g, '/'));
}

function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }

// OpenAI Codex CLI: ~/.codex/sessions/YYYY/MM/DD/rollout-<id>.jsonl
// Lines: { type, payload }. session_meta → id/cwd/timestamp; turn_context → model;
// event_msg payload.type "token_count" → info.total_token_usage (CUMULATIVE).
function parse(workspacePath, cutoff) {
  const files = [];
  for (const d of SESSION_DIRS()) collectRollouts(d, files);

  const sessions = [];
  for (const file of files) {
    let lines;
    try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); }
    catch { continue; }

    let sid = path.basename(file).replace(/^rollout-/, '').replace(/\.jsonl$/, '');
    let cwd = '', model = 'unknown';
    let firstTs = Infinity, lastTs = 0, turns = 0;
    let cumulative = null; // last token_count total_token_usage wins (cumulative)

    for (const line of lines) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const payload = obj.payload || obj;

      const ts = new Date(obj.timestamp || payload.timestamp || 0).getTime();
      if (!isNaN(ts) && ts > 0) { firstTs = Math.min(firstTs, ts); lastTs = Math.max(lastTs, ts); }

      const ptype = obj.type || payload.type;
      if (ptype === 'session_meta') {
        if (payload.id) sid = payload.id;
        if (payload.cwd) cwd = payload.cwd;
        if (payload.model) model = payload.model;
      } else if (ptype === 'turn_context') {
        if (payload.cwd) cwd = payload.cwd;
        if (payload.model) model = payload.model;
      } else if (payload.type === 'token_count' && payload.info) {
        const t = payload.info.total_token_usage || payload.info;
        cumulative = {
          input:     num(t.input_tokens),
          cached:    num(t.cached_input_tokens),
          output:    num(t.output_tokens),
          reasoning: num(t.reasoning_output_tokens),
        };
        turns++;
      }
    }

    if (firstTs === Infinity) continue;
    if (lastTs < cutoff) continue;

    const hasCost = !!cumulative;
    const cacheRead = cumulative ? cumulative.cached : 0;
    // input_tokens usually includes cached; bill non-cached separately.
    const input = cumulative ? Math.max(0, cumulative.input - cumulative.cached) : 0;
    const output = cumulative ? cumulative.output + cumulative.reasoning : 0;

    const isCurrentWs = workspacePath && cwd
      ? cwd.replace(/\\/g, '/').toLowerCase().startsWith(workspacePath.replace(/\\/g, '/').toLowerCase())
      : false;

    sessions.push({
      tool: 'codex', sessionId: sid, cwd, project: projectLabel(cwd),
      model, firstTs, lastTs,
      inputTokens: input, cacheReadTokens: cacheRead, cacheCreateTokens: 0, outputTokens: output,
      costUsd: hasCost ? calcCost('openai', model, { input, cacheRead, cacheCreate: 0, output }) : 0,
      turns: turns || 1, isCurrentWs, hasCost,
    });
  }

  return sessions;
}

module.exports = { id: 'codex', name: 'Codex CLI', detect, parse };
