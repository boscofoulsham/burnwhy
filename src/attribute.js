// Attribution: split every token the API reported into causes.
//
// The API reports, per request, how many input tokens were read from cache, written to cache and
// sent uncached, plus output tokens (https://platform.claude.com/docs/en/build-with-claude/prompt-caching:
// total input = cache_read + cache_creation + input). It does not say which content they were.
// We know what content was in the request because we replay the transcript. So for each request:
//
//   1. Context = fixed part (system prompt + tool definitions, when the transcript records them)
//               + every item since the last compaction, in order.
//   2. Each item's size is estimated from its characters at k tokens/char. k and an unseen fixed
//      baseline B are fitted per session by least squares on (context chars, reported input) over
//      all requests, so the estimate is calibrated against the API's own counts.
//   3. The request's reported input total T is then shared out: B first, the rest across the items
//      in proportion to their estimated size. This makes the shares add up to T exactly.
//   4. Because a prompt cache always matches a prefix, the oldest content is what was read from
//      cache; we walk the context front to back and assign cache_read first, then cache_write,
//      then uncached input. That gives every cause its own read/write/uncached split.
//   5. Output tokens go to "Model output". Subagents are attributed on their own and enter the
//      parent as one cause each.
//
// An item that stays in context is paid for on every later request: a 7k-token log printed early
// in a 200-request session costs ~1.4M input tokens. That "carry" is the main thing this reveals.

import { ratesFor } from './prices.js';

export const DEFAULT_TOKENS_PER_CHAR = 0.25;

const CAT_NAMES = {
  unseen: 'Fixed context not in the transcript',
  system: 'System prompt',
  tools: 'Built-in tool definitions',
  mcp_tools: 'MCP tool definitions',
  listings: 'Skill, agent and MCP listings',
  instructions: 'CLAUDE.md, AGENTS.md and reminders',
  prompt: 'Your messages',
  reply: 'Model replies kept in context',
  tool_input: 'Tool call inputs kept in context',
  read: 'File reads',
  shell: 'Shell output',
  search: 'Search results',
  web: 'Web fetches and searches',
  mcp_out: 'MCP tool output',
  subagent_result: 'Subagent reports',
  other_tool: 'Other tool output',
  compact_summary: 'Compaction summaries',
  output: 'Model output (billed as output)',
  subagent: 'Subagents',
};
export function catName(cat) {
  return CAT_NAMES[cat] || cat;
}

export const FIXED_CATS = new Set(['unseen', 'system', 'tools', 'mcp_tools', 'listings', 'instructions']);

/**
 * Walks the timeline and yields, for each call, the item indexes in its context (fixed first).
 * `history` is append-only within a segment (a new array starts at each compaction), so a call's
 * history is history[0..n) and we can keep a reference instead of copying.
 */
function* replay(s) {
  let fixed = [];
  let history = [];
  let segment = 0;
  for (const ev of s.timeline) {
    if (ev.t === 'item') history.push(ev.i);
    else if (ev.t === 'shape') fixed = s.shapes.get(ev.hash) || [];
    else if (ev.t === 'compact') {
      history = [];
      segment++;
    } else if (ev.t === 'call') yield { c: ev.c, fixed, history, n: history.length, segment };
  }
}

/** Least-squares fit of reported input = B + k * chars. Falls back to k=0.25 when the fit is not credible. */
export function calibrate(points) {
  const n = points.length;
  const fallback = () => {
    const k = DEFAULT_TOKENS_PER_CHAR;
    const resid = points.map((p) => p.T - k * p.x).sort((a, b) => a - b);
    const minT = points.reduce((m, p) => Math.min(m, p.T), Infinity);
    const med = n ? resid[Math.floor(n / 2)] : 0;
    return { k, B: Math.max(0, Math.min(med, Number.isFinite(minT) ? minT : 0)), method: 'default' };
  };
  if (n < 5) return fallback();
  let sx = 0, sy = 0;
  for (const p of points) {
    sx += p.x;
    sy += p.T;
  }
  const mx = sx / n, my = sy / n;
  let sxx = 0, sxy = 0;
  for (const p of points) {
    sxx += (p.x - mx) ** 2;
    sxy += (p.x - mx) * (p.T - my);
  }
  if (sxx <= 0) return fallback();
  let k = sxy / sxx;
  let B = my - k * mx;
  if (B < 0) {
    B = 0;
    k = sy / sx;
  }
  if (!(k >= 0.1 && k <= 1.0)) return fallback();
  const minT = points.reduce((m, p) => Math.min(m, p.T), Infinity);
  return { k, B: Math.min(B, minT), method: 'fit' };
}

/**
 * @param {object} s parsed session
 * @param {{prices?: object}} opts
 */
export function attribute(s, opts = {}) {
  const prices = opts.prices || null;
  const N = s.items.length;
  const acc = {
    read: new Float64Array(N),
    write: new Float64Array(N),
    fresh: new Float64Array(N),
    cost: new Float64Array(N),
    carried: new Uint32Array(N),
    firstCall: new Int32Array(N).fill(-1),
  };
  const base = { read: 0, write: 0, fresh: 0, cost: 0, carried: 0 };
  const output = { tokens: 0, cost: 0 };

  // pass 1: calibration points
  const ctx = [];
  for (const r of replay(s)) {
    let x = 0;
    for (const i of r.fixed) x += s.items[i].chars;
    for (let j = 0; j < r.n; j++) x += s.items[r.history[j]].chars;
    const c = s.calls[r.c];
    const T = c.fresh + c.write5m + c.write1h + c.read;
    ctx.push({ ...r, x, T });
  }
  const cal = calibrate(ctx.filter((p) => p.T > 0));
  const { k, B } = cal;
  const hasShape = s.shapes.size > 0;

  // pass 2: share out each request
  const perCall = [];
  let priced = 0, unpriced = 0;
  const unpricedModels = new Set();
  for (const r of ctx) {
    const c = s.calls[r.c];
    const T = r.T;
    const rate = prices ? ratesFor(prices, c.model, T) : null;
    if (prices) {
      if (rate) priced++;
      else {
        unpriced++;
        unpricedModels.add(c.model);
      }
    }
    const S = r.x * k;
    let b = Math.min(B, T);
    let scale = S > 0 ? (T - b) / S : 0;
    if (S <= 0) b = T;
    let readLeft = c.read;
    let writeLeft = c.write5m + c.write1h;
    const wRate = rate ? (c.write5m + c.write1h > 0 ? (c.write5m * rate.write5m + c.write1h * rate.write1h) / (c.write5m + c.write1h) : rate.write5m) : 0;
    const take = (amount) => {
      const rd = Math.min(amount, readLeft);
      readLeft -= rd;
      const rest = amount - rd;
      const wr = Math.min(rest, writeLeft);
      writeLeft -= wr;
      return [rd, wr, rest - wr];
    };
    const [br, bw, bf] = take(b);
    base.read += br;
    base.write += bw;
    base.fresh += bf;
    if (rate) base.cost += br * rate.read + bw * wRate + bf * rate.input;
    if (b > 0) base.carried++;
    const visit = (i) => {
      const a = s.items[i].chars * k * scale;
      const [rd, wr, fr] = take(a);
      acc.read[i] += rd;
      acc.write[i] += wr;
      acc.fresh[i] += fr;
      if (rate) acc.cost[i] += rd * rate.read + wr * wRate + fr * rate.input;
      acc.carried[i]++;
      if (acc.firstCall[i] < 0) acc.firstCall[i] = perCall.length;
    };
    for (const i of r.fixed) visit(i);
    for (let j = 0; j < r.n; j++) visit(r.history[j]);
    output.tokens += c.output;
    if (rate) output.cost += c.output * rate.output;
    perCall.push({
      c: r.c,
      ts: c.ts ? Date.parse(c.ts) : null,
      model: c.model,
      T,
      read: c.read,
      write: c.write5m + c.write1h,
      write1h: c.write1h,
      fresh: c.fresh,
      output: c.output,
      shape: c.shape,
      segment: r.segment,
      scale,
      contextItems: r.fixed.length + r.n,
    });
  }

  // causes: group items by (cat, group)
  const causeMap = new Map();
  const addCause = (key, cat, label, v) => {
    let x = causeMap.get(key);
    if (!x) {
      x = { key, cat, label, read: 0, write: 0, fresh: 0, output: 0, cost: 0, items: [], count: 0, ownChars: 0, maxCarried: 0 };
      causeMap.set(key, x);
    }
    x.read += v.read || 0;
    x.write += v.write || 0;
    x.fresh += v.fresh || 0;
    x.output += v.output || 0;
    x.cost += v.cost || 0;
    return x;
  };
  if (base.read + base.write + base.fresh > 0) {
    const label = s.agent === 'codex'
      ? 'Tool definitions + context not in the rollout (inferred)'
      : hasShape ? 'Fixed context not visible in the transcript' : 'System prompt + tool definitions (inferred)';
    const x = addCause('unseen|', 'unseen', label, base);
    x.count = base.carried;
    x.perCall = B;
  }
  for (let i = 0; i < N; i++) {
    const it = s.items[i];
    if (acc.carried[i] === 0 && it.chars === 0) continue;
    const x = addCause(`${it.cat}|${it.group}`, it.cat, it.label, { read: acc.read[i], write: acc.write[i], fresh: acc.fresh[i], cost: acc.cost[i] });
    x.items.push(i);
    x.count++;
    x.ownChars += it.chars;
    x.maxCarried = Math.max(x.maxCarried, acc.carried[i]);
  }
  if (output.tokens > 0) addCause('output|', 'output', 'Model output (replies, thinking, tool calls)', { output: output.tokens, cost: output.cost });

  // subagents
  const subs = (s.subagents || []).map((sub) => attribute(sub, opts));
  for (const sl of subs) {
    const t = sl.totals;
    const x = addCause(`subagent|${sl.session.agentId}`, 'subagent', `Subagent: ${sl.session.description || sl.session.agentId}`, { read: t.read, write: t.write, fresh: t.fresh, output: t.output, cost: t.cost });
    x.count = sl.calls.length;
    x.sub = sl;
  }

  const own = perCall.reduce((a, c) => ({ read: a.read + c.read, write: a.write + c.write, fresh: a.fresh + c.fresh, output: a.output + c.output }), { read: 0, write: 0, fresh: 0, output: 0 });
  const totals = { ...own };
  let cost = base.cost + output.cost;
  for (let i = 0; i < N; i++) cost += acc.cost[i];
  for (const sl of subs) {
    totals.read += sl.totals.read;
    totals.write += sl.totals.write;
    totals.fresh += sl.totals.fresh;
    totals.output += sl.totals.output;
    cost += sl.totals.cost;
    priced += sl.pricing.priced;
    unpriced += sl.pricing.unpriced;
    for (const m of sl.pricing.unpricedModels) unpricedModels.add(m);
  }
  totals.input = totals.read + totals.write + totals.fresh;
  totals.all = totals.input + totals.output;
  totals.cost = cost;

  const causes = [...causeMap.values()];
  for (const x of causes) x.tokens = x.read + x.write + x.fresh + x.output;
  roundCauses(causes, totals.all);
  causes.sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));

  return {
    session: s,
    calibration: { ...cal, hasShape },
    calls: perCall,
    items: acc,
    causes,
    totals,
    subagents: subs,
    pricing: { enabled: !!prices, priced, unpriced, unpricedModels: [...unpricedModels], path: prices ? prices.path : null, asOf: prices ? prices.asOf : null },
  };
}

/**
 * Rounds cause token counts to integers so that they add up to the integer total exactly
 * (largest-remainder method). Keeps the unrounded value in `exact`.
 */
export function roundCauses(causes, total) {
  const target = Math.round(total);
  let sum = 0;
  for (const x of causes) {
    x.exact = x.tokens;
    x.tokens = Math.floor(x.tokens + 1e-9);
    sum += x.tokens;
  }
  let left = target - sum;
  const order = [...causes].sort((a, b) => (b.exact - b.tokens) - (a.exact - a.tokens));
  for (let i = 0; left > 0 && order.length; i = (i + 1) % order.length, left--) order[i].tokens++;
  // floating-point noise can overshoot by a token: take it back from the smallest remainders
  for (let i = order.length - 1; left < 0 && i >= 0; i--) {
    if (order[i].tokens > 0) {
      order[i].tokens--;
      left++;
    }
  }
}

/** Merges several ledgers (for --days) into one list of causes keyed the same way. */
export function mergeLedgers(ledgers) {
  const causeMap = new Map();
  const totals = { read: 0, write: 0, fresh: 0, output: 0, input: 0, all: 0, cost: 0 };
  for (const l of ledgers) {
    for (const k of Object.keys(totals)) totals[k] += l.totals[k] || 0;
    for (const c of l.causes) {
      // subagents are merged by description so "Explore" agents across sessions group together
      const key = c.cat === 'subagent' ? `subagent|${c.label}` : c.key;
      let x = causeMap.get(key);
      if (!x) {
        x = { key, cat: c.cat, label: c.label, read: 0, write: 0, fresh: 0, output: 0, cost: 0, count: 0, sessions: 0, tokens: 0, ownChars: 0 };
        causeMap.set(key, x);
      }
      x.read += c.read;
      x.write += c.write;
      x.fresh += c.fresh;
      x.output += c.output;
      x.cost += c.cost;
      x.count += c.count;
      x.ownChars += c.ownChars || 0;
      x.tokens += c.exact ?? c.tokens;
      x.sessions++;
    }
  }
  const causes = [...causeMap.values()];
  roundCauses(causes, totals.all);
  causes.sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
  return { causes, totals };
}
