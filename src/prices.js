// Editable price table. Dollars are only ever shown with --cost, and labelled with the file they
// came from. Default file: prices.json in the package. Rates: USD per million tokens.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const DEFAULT_PRICES_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'prices.json');

export function loadPrices(path = DEFAULT_PRICES_PATH) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`could not read price table ${path}: ${e.message}`);
  }
  if (!raw || typeof raw.models !== 'object') throw new Error(`price table ${path} has no "models" object`);
  return { path, asOf: raw.as_of || null, models: raw.models };
}

/** Strips cloud-provider prefixes and returns the bare model id (lowercase). */
export function normaliseModel(id) {
  let m = String(id || '').toLowerCase();
  const at = m.indexOf('claude-');
  if (at > 0) m = m.slice(at); // us.anthropic.claude-..., anthropic.claude-..., anthropic/claude-... (gateways)
  m = m.replace(/@.*$/, '');
  // the dot form some gateways use (claude-opus-4.8, claude-3.5-sonnet) as the API's hyphen form
  return at >= 0 ? m.replace(/(\d)\.(?=\d)/g, '$1-') : m;
}

/** Longest key that is the whole id or a prefix followed by "-", "@", ":" or "[". */
export function findRate(table, model) {
  if (!table) return null;
  const id = normaliseModel(model);
  let best = null;
  for (const key of Object.keys(table.models)) {
    const k = key.toLowerCase();
    if (id === k || id.startsWith(k + '-') || id.startsWith(k + ':') || id.startsWith(k + '[')) {
      if (!best || k.length > best.length) best = k;
    }
  }
  if (!best) return null;
  const key = Object.keys(table.models).find((k) => k.toLowerCase() === best);
  return table.models[key];
}

/** Per-token rates for one request (handles the prompt-length tier some models have). */
export function ratesFor(table, model, promptTokens) {
  const r = findRate(table, model);
  if (!r) return null;
  const tier = r.above_input_tokens && promptTokens > r.above_input_tokens && r.above ? { ...r, ...r.above } : r;
  const per = (v) => (Number(v) || 0) / 1e6;
  return {
    input: per(tier.input),
    write5m: per(tier.cache_write_5m ?? tier.input * 1.25),
    write1h: per(tier.cache_write_1h ?? tier.input * 2),
    read: per(tier.cache_read ?? tier.input * 0.1),
    output: per(tier.output),
  };
}
