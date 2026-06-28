'use strict';

// Shared pricing + model-name helpers for every session adapter.
// All cost figures are ESTIMATES — provider prices change and local logs rarely
// record the exact billed amount.

// Per-provider token-class multipliers relative to the input rate, plus an
// input USD/MTok table keyed by model-id substring (longest/first match wins).
const PRICING = {
  anthropic: {
    mult: { input: 1, cacheRead: 0.1, cacheCreate: 1.25, output: 5 },
    prices: [
      ['claude-opus-4', 5.0], ['claude-sonnet-4', 3.0], ['claude-haiku-4', 1.0],
      ['claude-3-5-sonnet', 3.0], ['claude-3-5-haiku', 1.0],
      ['claude-3-opus', 15.0], ['claude-3-sonnet', 3.0], ['claude-3-haiku', 0.25],
    ],
    default: 3.0,
  },
  openai: {
    // Cached input ~0.25×; reasoning tokens are billed as output (folded in by
    // the adapter before calcCost).
    mult: { input: 1, cacheRead: 0.25, cacheCreate: 0, output: 4 },
    prices: [
      ['gpt-5-codex', 1.25], ['gpt-5-mini', 0.25], ['gpt-5-nano', 0.05], ['gpt-5', 1.25],
      ['gpt-4.1-mini', 0.4], ['gpt-4.1-nano', 0.1], ['gpt-4.1', 2.0],
      ['gpt-4o-mini', 0.15], ['gpt-4o', 2.5],
      ['o4-mini', 1.1], ['o3-mini', 1.1], ['o3', 2.0], ['o1', 15.0],
    ],
    default: 1.25,
  },
  google: {
    mult: { input: 1, cacheRead: 0.25, cacheCreate: 0, output: 4 },
    prices: [
      ['gemini-2.5-pro', 1.25], ['gemini-2.5-flash', 0.3], ['gemini-2.0-flash', 0.1],
      ['gemini-1.5-pro', 1.25], ['gemini-1.5-flash', 0.075],
    ],
    default: 1.0,
  },
};

function inputRate(provider, modelId) {
  const p = PRICING[provider];
  if (!p) return 0;
  if (!modelId) return p.default;
  const lower = modelId.toLowerCase();
  const match = p.prices.find(([key]) => lower.includes(key));
  return match ? match[1] : p.default;
}

/**
 * Estimate USD cost for one usage record.
 * `usage` is the normalized shape: { input, cacheRead, cacheCreate, output }.
 */
function calcCost(provider, modelId, usage) {
  const p = PRICING[provider];
  if (!p) return 0;
  const r = inputRate(provider, modelId) / 1_000_000;
  const m = p.mult;
  return (usage.input       || 0) * r * m.input
       + (usage.cacheRead   || 0) * r * m.cacheRead
       + (usage.cacheCreate || 0) * r * m.cacheCreate
       + (usage.output      || 0) * r * m.output;
}

// Compact, human-friendly model label across providers.
function shortModelName(modelId) {
  if (!modelId || modelId === 'unknown') return 'Unknown';
  const lower = modelId.toLowerCase();

  // Claude: "Opus 4.8" style — take the last two short digit groups (skip dates).
  if (/(opus|sonnet|haiku)/.test(lower)) {
    const nums = (lower.match(/\d+/g) || []).filter(n => n.length <= 2);
    const v = nums.length >= 2 ? nums[nums.length - 2] + '.' + nums[nums.length - 1]
            : nums.length === 1 ? nums[0] : '';
    if (lower.includes('opus'))   return ('Opus '   + v).trim();
    if (lower.includes('sonnet')) return ('Sonnet ' + v).trim();
    if (lower.includes('haiku'))  return ('Haiku '  + v).trim();
  }

  // OpenAI
  if (lower.includes('codex'))   return 'GPT-5 Codex';
  if (/gpt-5/.test(lower))       return 'GPT-5' + (lower.includes('mini') ? ' mini' : lower.includes('nano') ? ' nano' : '');
  if (/gpt-4\.1/.test(lower))    return 'GPT-4.1' + (lower.includes('mini') ? ' mini' : lower.includes('nano') ? ' nano' : '');
  if (/gpt-4o/.test(lower))      return 'GPT-4o' + (lower.includes('mini') ? ' mini' : '');
  if (/^o\d/.test(lower) || /[^a-z]o\d/.test(lower)) {
    const m = lower.match(/o(\d)(?:-?mini)?/);
    if (m) return 'o' + m[1] + (lower.includes('mini') ? '-mini' : '');
  }

  // Google
  if (lower.includes('gemini')) {
    const m = lower.match(/gemini-?(\d+\.\d+)/);
    const ver = m ? m[1] : '';
    const tier = lower.includes('pro') ? ' Pro' : lower.includes('flash') ? ' Flash' : '';
    return ('Gemini ' + ver + tier).replace(/\s+/g, ' ').trim();
  }

  return modelId.slice(0, 20);
}

module.exports = { calcCost, inputRate, shortModelName };
