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
  hidden: 'Not visible in the transcript',
  advisor: 'Advisor consultations',
  subagent: 'Subagents',
};
export function catName(cat) {
  return CAT_NAMES[cat] || cat;
}

export const FIXED_CATS = new Set(['unseen', 'system', 'tools', 'mcp_tools', 'listings', 'instructions']);

// One "run" of context: a shape's fixed items, or the history of one compaction segment.
// History only grows within a segment, so a request's view of it is the first n items. Each run
// keeps prefix sums of item sizes and difference arrays, so sharing out one request costs
// O(log items) instead of O(items) and long sessions stay fast.
function* replay(s) {
  const runs = [];
  const fixedRuns = new Map();
  let fixed = null;
  let hist = { idx: [], cum: [0], seen: 0, d: null };
  runs.push(hist);
  let segment = 0;
  const shapeRun = (hash) => {
    if (!fixedRuns.has(hash)) {
      const idx = s.shapes.get(hash) || [];
      const r = { idx, cum: [0], seen: 0, d: null };
      for (const i of idx) r.cum.push(r.cum[r.cum.length - 1] + s.items[i].chars);
      fixedRuns.set(hash, r);
      runs.push(r);
    }
    return fixedRuns.get(hash);
  };
  for (const ev of s.timeline) {
    if (ev.t === 'item') {
      hist.idx.push(ev.i);
      hist.cum.push(hist.cum[hist.cum.length - 1] + s.items[ev.i].chars);
    } else if (ev.t === 'shape') fixed = shapeRun(ev.hash);
    else if (ev.t === 'compact') {
      hist = { idx: [], cum: [0], seen: 0, d: null };
      runs.push(hist);
      segment++;
    } else if (ev.t === 'call') yield { c: ev.c, fixed, fn: fixed ? fixed.idx.length : 0, hist, n: hist.idx.length, segment, runs };
  }
}

/** Largest j with cum[j] <= x (cum is non-decreasing, cum[0] = 0). */
function locate(cum, x, hi) {
  let lo = 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= x) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function diffs(run) {
  if (!run.d) run.d = { read: [], write: [], fresh: [], cost: [], cnt: [] };
  return run.d;
}
function rangeAdd(arr, from, to, v) {
  if (to <= from || v === 0) return;
  arr[from] = (arr[from] || 0) + v;
  arr[to] = (arr[to] || 0) - v;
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

// When the visible content explains less than 1/HIDDEN_RATIO of a request's input, the excess is
// not spread over visible causes (that would blame them for content we cannot see, such as PDFs or
// server-side expansions); it goes to its own "not visible in the transcript" cause instead.
export const HIDDEN_RATIO = 1.5;
// Largest fixed overhead per request we are willing to label "system prompt + tool definitions"
// without seeing it. Claude Code's own is typically 15-35k tokens (HN: "sends 33k tokens before
// reading the prompt"), more with many MCP tools loaded upfront.
export const MAX_UNSEEN = 50000;
export const MAX_UNSEEN_WITH_SHAPE = 20000;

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
  const zero = () => ({ read: 0, write: 0, fresh: 0, output: 0, cost: 0, carried: 0 });
  const base = zero();
  const hidden = zero();
  const advisor = zero();
  const output = { tokens: 0, cost: 0 };

  // pass 1: calibration points (requests the transcript's content can explain)
  const ctx = [];
  let runs = [];
  for (const r of replay(s)) {
    runs = r.runs;
    const c = s.calls[r.c];
    const T = c.fresh + c.write5m + c.write1h + c.read;
    const x = (r.fixed ? r.fixed.cum[r.fn] : 0) + r.hist.cum[r.n];
    ctx.push({ ...r, x, T, advisor: !!c.advisor });
  }
  const cal = calibrate(ctx.filter((p) => p.T > 0 && !p.advisor));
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
    const wRate = rate ? (c.write5m + c.write1h > 0 ? (c.write5m * rate.write5m + c.write1h * rate.write1h) / (c.write5m + c.write1h) : rate.write5m) : 0;
    const write = c.write5m + c.write1h;
    if (r.advisor) {
      // advisor sub-inferences read their own transcript copy; we only know their totals
      advisor.read += c.read;
      advisor.write += write;
      advisor.fresh += c.fresh;
      advisor.output += c.output;
      if (rate) advisor.cost += c.read * rate.read + write * wRate + c.fresh * rate.input + c.output * rate.output;
      advisor.carried++;
      continue;
    }
    const S = r.x * k;
    let b = Math.min(B, T);
    let scale, unexplained = 0;
    if (S <= 0) {
      b = T;
      scale = 0;
    } else if (T - b > HIDDEN_RATIO * S) {
      scale = 1;
      unexplained = T - b - S;
    } else scale = (T - b) / S;
    const f = k * scale; // tokens per character for this request
    // token-space regions, oldest content first: cache read, then cache write, then uncached
    const regions = [
      ['read', 0, c.read, rate ? rate.read : 0],
      ['write', c.read, c.read + write, wRate],
      ['fresh', c.read + write, T, rate ? rate.input : 0],
    ];
    const split = (from, to, into) => {
      for (const [kind, r0, r1, pr] of regions) {
        const a = Math.max(from, r0), z = Math.min(to, r1);
        if (z > a) {
          into[kind] += z - a;
          into.cost += (z - a) * pr;
        }
      }
    };
    // The inferred fixed part is plausible as a system prompt + tool definitions only up to a
    // point; beyond that it is more likely hidden content (a PDF in the first message, say), so the
    // excess is reported as not visible rather than labelled as system prompt.
    const bSys = Math.min(b, hasShape ? MAX_UNSEEN_WITH_SHAPE : MAX_UNSEEN);
    split(0, bSys, base);
    if (bSys > 0) base.carried++;
    if (b > bSys) {
      split(bSys, b, hidden);
      hidden.carried++;
    }
    let pos = b;
    const segs = [];
    if (r.fixed && r.fn) segs.push([r.fixed, r.fn]);
    if (r.n) segs.push([r.hist, r.n]);
    for (const [run, n] of segs) {
      const len = run.cum[n] * f;
      const d = diffs(run);
      rangeAdd(d.cnt, 0, n, 1);
      if (run.seen < n) {
        for (let j = run.seen; j < n; j++) if (acc.firstCall[run.idx[j]] < 0) acc.firstCall[run.idx[j]] = perCall.length;
        run.seen = n;
      }
      if (len > 0) {
        for (const [kind, r0, r1, pr] of regions) {
          const a = Math.max(pos, r0), z = Math.min(pos + len, r1);
          if (z <= a) continue;
          const ca = (a - pos) / f, cz = (z - pos) / f; // character positions within the run
          const j0 = locate(run.cum, ca, n), j1 = locate(run.cum, cz, n);
          const direct = (j, chars) => {
            if (j >= n || chars <= 0) return;
            const i = run.idx[j];
            acc[kind][i] += chars * f;
            acc.cost[i] += chars * f * pr;
          };
          if (j0 === j1) direct(j0, cz - ca);
          else {
            direct(j0, run.cum[j0 + 1] - ca);
            rangeAdd(d[kind], j0 + 1, j1, f);
            if (pr) rangeAdd(d.cost, j0 + 1, j1, f * pr);
            direct(j1, cz - run.cum[j1]);
          }
        }
      }
      pos += len;
    }
    split(pos, T, hidden);
    if (unexplained > 0) hidden.carried++;
    output.tokens += c.output;
    if (rate) output.cost += c.output * rate.output;
    perCall.push({
      c: r.c,
      ts: c.ts ? Date.parse(c.ts) : null,
      model: c.model,
      T,
      read: c.read,
      write,
      write1h: c.write1h,
      fresh: c.fresh,
      output: c.output,
      shape: c.shape,
      segment: r.segment,
      scale,
      unexplained: (T - pos > 1e-9 ? T - pos : 0) + (b - bSys),
      contextItems: r.fn + r.n,
    });
  }
  // fold the difference arrays back onto items
  for (const run of runs) {
    if (!run.d) continue;
    const d = run.d;
    let rd = 0, wr = 0, fr = 0, co = 0, cn = 0;
    for (let j = 0; j < run.idx.length; j++) {
      rd += d.read[j] || 0;
      wr += d.write[j] || 0;
      fr += d.fresh[j] || 0;
      co += d.cost[j] || 0;
      cn += d.cnt[j] || 0;
      const i = run.idx[j];
      const ch = s.items[i].chars;
      acc.read[i] += rd * ch;
      acc.write[i] += wr * ch;
      acc.fresh[i] += fr * ch;
      acc.cost[i] += co * ch;
      acc.carried[i] += Math.round(cn);
    }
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
  if (hidden.read + hidden.write + hidden.fresh > 0) {
    const x = addCause('hidden|', 'hidden', 'Content the transcript does not show (PDFs, images, server-side)', hidden);
    x.count = hidden.carried;
  }
  for (let i = 0; i < N; i++) {
    const it = s.items[i];
    if (acc.carried[i] === 0 && it.chars === 0) continue;
    const x = addCause(`${it.cat}|${it.group}`, it.cat, it.label, { read: acc.read[i], write: acc.write[i], fresh: acc.fresh[i], cost: acc.cost[i] });
    x.items.push(i);
    x.count++;
    x.ownChars += it.chars;
    if (acc.carried[i] > x.maxCarried) x.maxCarried = acc.carried[i];
  }
  if (output.tokens > 0) addCause('output|', 'output', 'Model output (replies, thinking, tool calls)', { output: output.tokens, cost: output.cost });
  if (advisor.carried > 0) {
    const x = addCause('advisor|', 'advisor', 'Advisor consultations (/advisor)', advisor);
    x.count = advisor.carried;
  }

  // subagents
  const subs = (s.subagents || []).map((sub) => attribute(sub, opts));
  for (const sl of subs) {
    const t = sl.totals;
    const x = addCause(`subagent|${sl.session.agentId}`, 'subagent', `Subagent: ${sl.session.description || sl.session.agentId}`, { read: t.read, write: t.write, fresh: t.fresh, output: t.output, cost: t.cost });
    x.count = sl.calls.length;
    x.sub = sl;
  }

  // totals come straight from the reported usage, independently of the attribution above
  const totals = { read: 0, write: 0, fresh: 0, output: 0 };
  for (const c of s.calls) {
    totals.read += c.read;
    totals.write += c.write5m + c.write1h;
    totals.fresh += c.fresh;
    totals.output += c.output;
  }
  let cost = base.cost + hidden.cost + output.cost + advisor.cost;
  for (let i = 0; i < N; i++) cost += acc.cost[i];
  let hiddenAll = hidden.read + hidden.write + hidden.fresh;
  for (const sl of subs) {
    totals.read += sl.totals.read;
    totals.write += sl.totals.write;
    totals.fresh += sl.totals.fresh;
    totals.output += sl.totals.output;
    cost += sl.totals.cost;
    hiddenAll += sl.confidence.hidden;
    priced += sl.pricing.priced;
    unpriced += sl.pricing.unpriced;
    for (const m of sl.pricing.unpricedModels) unpricedModels.add(m);
  }
  totals.input = totals.read + totals.write + totals.fresh;
  totals.all = totals.input + totals.output;
  totals.cost = cost;

  const causes = [...causeMap.values()];
  for (const x of causes) x.tokens = x.read + x.write + x.fresh + x.output;
  const exactSum = causes.reduce((a, x) => a + x.tokens, 0);
  roundCauses(causes, totals.all);
  causes.sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));

  // how much of the input the transcript could not account for, and the worst request
  let worst = null;
  for (let j = 0; j < perCall.length; j++) {
    const pc = perCall[j];
    const share = pc.T > 0 ? pc.unexplained / pc.T : 0;
    if (share > 0 && (!worst || share > worst.share)) worst = { request: j + 1, share, tokens: pc.unexplained };
  }

  return {
    session: s,
    calibration: { ...cal, hasShape },
    calls: perCall,
    items: acc,
    causes,
    totals,
    drift: exactSum - totals.all,
    confidence: { hidden: hiddenAll, hiddenShare: totals.input > 0 ? hiddenAll / totals.input : 0, worst },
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
