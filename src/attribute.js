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
//      baseline B are fitted per session by least squares on (context chars, reported input), so
//      the estimate is calibrated against the API's own counts. Image and document blocks are
//      counted in tokens from their pixel size (src/images.js), not in characters: their estimate is
//      taken off the reported input before the fit, so they don't move the text rate.
//   3. Content the transcript does not show (a PDF's pages, an image's pixels) appears as a step:
//      one request reports far more input than the content added since the previous request
//      explains, and the extra stays on every later request until compaction. Such steps are found
//      request by request, kept out of the fit (so they don't inflate k), and charged to their own
//      "not shown" cause on every request that carried them.
//   4. The request's reported input total T is then shared out: B first, then the hidden steps,
//      the rest across the items in proportion to their estimated size. The shares add up to T
//      exactly.
//   5. Because a prompt cache always matches a prefix, the oldest content is what was read from
//      cache; we walk the context front to back and assign cache_read first, then cache_write,
//      then uncached input. That gives every cause its own read/write/uncached split.
//   6. Output tokens go to "Model output". Subagents are attributed on their own and enter the
//      parent as one cause each.
//
// An item that stays in context is paid for on every later request: a 7k-token log printed early
// in a 200-request session costs ~1.4M input tokens. That "carry" is the main thing this reveals.

import { ratesFor, normaliseModel } from './prices.js';
import { schemeOf, capSchemeOf, DEFAULT_IMAGE_TOKENS, MAX_IMAGE_TOKENS } from './images.js';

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
  server_compaction: 'Server-side compaction',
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
  // kept: items a compaction kept from before it (they open the new run)
  // dcum: image and document blocks so far; icum: the tokens of those of known size, per pricing
  // scheme; gcum: images of unknown size; ocum: documents; mpos: the positions of the items that have any
  const newHist = () => ({ idx: [], cum: [0], dcum: [0], icum: { std: [0], high: [0], oai: [0] }, gcum: [0], ocum: [0], mpos: [], seen: 0, d: null, forkN: 0, pos: null, kept: null });
  const add = (run, i, kept = false) => {
    if (kept) (run.kept || (run.kept = new Set())).add(i);
    const md = s.items[i].media;
    if (md) run.mpos.push(run.idx.length);
    run.idx.push(i);
    run.cum.push(run.cum[run.cum.length - 1] + s.items[i].chars);
    run.dcum.push(run.dcum[run.dcum.length - 1] + (md ? md.n : 0));
    for (const sc of SCHEMES) run.icum[sc].push(run.icum[sc][run.icum[sc].length - 1] + (md ? md[sc] : 0));
    run.gcum.push(run.gcum[run.gcum.length - 1] + (md ? md.gN : 0));
    run.ocum.push(run.ocum[run.ocum.length - 1] + (md ? md.oN || 0 : 0));
  };
  let hist = newHist();
  runs.push(hist);
  let segment = 0;
  let byRewind = false; // the current segment was started by a /rewind to before a compaction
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
    if (ev.t === 'item') add(hist, ev.i, ev.kept === true);
    else if (ev.t === 'shape') fixed = shapeRun(ev.hash);
    else if (ev.t === 'compact') {
      hist = newHist();
      runs.push(hist);
      segment++;
      byRewind = ev.rewind === true;
    } else if (ev.t === 'rewind') {
      // a /rewind: the abandoned items leave the history. The rest goes on in a new run (history
      // only grows within a run); forkN is how many items it shares with the old run unchanged.
      const drop = new Set(ev.drop);
      const forkN = hist.idx.findIndex((i) => drop.has(i));
      if (forkN < 0) continue;
      const h = newHist();
      for (const i of hist.idx) if (!drop.has(i)) add(h, i, !!(hist.kept && hist.kept.has(i)));
      h.forkN = forkN;
      hist = h;
      runs.push(hist);
    } else if (ev.t === 'call') yield { c: ev.c, fixed, fn: fixed ? fixed.idx.length : 0, hist, n: hist.idx.length, segment, byRewind, runs };
  }
}

const SCHEMES = ['std', 'high', 'oai'];
// Images whose size the transcript does not give are counted at a stated default (a 1280x720
// screenshot, src/images.js) and never sized from the session: one size for every such image can be
// far off when they differ (zoom crops and full screenshots), and nothing in the report would show
// it. Instead, the image note fires when they could be IMAGE_NOTE of the input or more: their count
// times the most one image can cost on the tier, so a low default can't keep the note quiet.
export const IMAGE_NOTE = 0.1;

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
  // the rate's standard error, from the scatter of the points about the line (n, and the spread
  // of context sizes, make it smaller)
  let se;
  if (B < 0) {
    B = 0;
    k = sy / sx;
    let ssr = 0, s2 = 0;
    for (const p of points) {
      ssr += (p.T - k * p.x) ** 2;
      s2 += p.x * p.x;
    }
    se = Math.sqrt(ssr / (n - 1) / s2);
  } else {
    let ssr = 0;
    for (const p of points) ssr += (p.T - B - k * p.x) ** 2;
    se = Math.sqrt(ssr / (n - 2) / sxx);
  }
  if (!(k >= 0.1 && k <= 1.0)) return fallback();
  const minT = points.reduce((m, p) => Math.min(m, p.T), Infinity);
  return { k, B: Math.min(B, minT), method: 'fit', n, se };
}

// When a request's input is more than HIDDEN_RATIO times what its visible content explains, the
// visible causes are charged at most HIDDEN_RATIO times their estimated size and only the excess
// goes to its own "not visible in the transcript" cause (charging it all to visible causes would
// blame them for content we cannot see). Capping at the ratio, rather than switching to 1x above
// it, keeps every visible cause's share continuous as the reported input grows.
export const HIDDEN_RATIO = 1.5;
// Largest fixed overhead per request we are willing to label "system prompt + tool definitions"
// without seeing it. Claude Code's own is typically 15-35k tokens (HN: "sends 33k tokens before
// reading the prompt"), more with many MCP tools loaded upfront.
export const MAX_UNSEEN = 50000;
export const MAX_UNSEEN_WITH_SHAPE = 20000;

// A hidden step: one request's input rises by more than its newly visible content explains, and
// the rise is still there on the next request. Only the part above a bar is called hidden, so a
// step just over the bar moves almost nothing. The bar depends on what else arrived:
//   - with an image or document block among the new content (a PDF, a screenshot), the transcript
//     shows only a placeholder for it, so the jump is most likely that block's real size. The bar
//     is DOC_STEP_MIN tokens, or the other new content's estimated size (that content would have to
//     be twice the session's average density to explain the jump), whichever is larger.
//   - otherwise the bar is STEP_MIN tokens, 2% of the request, or STEP_VISIBLE_RATIO times the new
//     content's estimated size. The ratio keeps dense but visible content, such as a minified bundle
//     at 2-3x the session's average density, from being mistaken for hidden content.
export const STEP_MIN = 3000;
export const STEP_VISIBLE_RATIO = 2;
export const DOC_STEP_MIN = 1000;
export const DOC_VISIBLE_RATIO = 1;
const STEP_REF = 5; // a one-off dip below the median of this many earlier requests is ignored

function median(a) {
  const b = [...a].sort((x, y) => x - y);
  return b.length ? b[b.length >> 1] : 0;
}

/**
 * Finds hidden steps for a given k. Works on each request's input in the session's reference
 * tokenizer (Tn, see tokenizerScales). Returns, per request in ctx, the hidden level carried (sum
 * of the segment's steps so far), the level taken out of the rate fit, and the steps themselves
 * (where in the history they sit).
 */
export function findSteps(ctx, k, { cap = MAX_UNSEEN } = {}) {
  const level = new Float64Array(ctx.length);
  const fitLevel = new Float64Array(ctx.length);
  const steps = [];
  const live = (p) => !p.side && p.T > 0;
  const tn = (p) => p.Tn ?? p.T;
  const dOf = (p) => p.d || 0;
  // next request of the same segment and history run (a /rewind starts a new run), for the
  // persistence check
  const next = new Int32Array(ctx.length).fill(-1);
  for (let i = ctx.length - 1, nx = -1, run = null; i >= 0; i--) {
    if (!live(ctx[i])) continue;
    if (ctx[i].hist !== run) {
      run = ctx[i].hist;
      nx = -1;
    }
    next[i] = nx;
    nx = i;
  }
  // where the first image/document block that arrived in history positions [from, n) sits (not
  // one a compaction kept)
  const docPos = (p, from) => {
    const run = p.hist;
    const dc = run && run.dcum;
    if (!dc) return from;
    for (let j = from; j < p.n; j++) if (dc[j + 1] > dc[j] && !(run.kept && run.kept.has(run.idx[j]))) return j + 1;
    return from;
  };
  // The first request of each compaction segment carries the fixed part and little else, so its
  // residual is the reference for documents that arrive with a segment's first request. Starts
  // with an image or document of their own are no reference (their residual includes the block's
  // real size); with none left, the fixed part is taken as at most what a system prompt and tool
  // definitions plausibly are (the cap that also splits the inferred fixed part in the report).
  // Messages a compaction kept are not new at the stretch's first request: their characters are
  // left out of the comparison, and an image or document among them is not one arriving (its
  // hidden part, if any, is carried as a kept step).
  const keptOf = (p) => {
    let x = 0, d = 0;
    const run = p.hist;
    if (run && run.kept) {
      for (let j = 0; j < p.n; j++) {
        if (!run.kept.has(run.idx[j])) continue;
        x += run.cum[j + 1] - run.cum[j];
        d += run.dcum[j + 1] - run.dcum[j];
      }
    }
    return { x, d };
  };
  const startRef = new Map(); // segment -> reference residual from the other segments' starts
  const startNew = new Map(); // segment -> {x, d}: its first request's content less the kept messages
  {
    const st0 = [];
    for (let i = 0, sg = null; i < ctx.length; i++) {
      const p = ctx[i];
      if (!live(p) || p.segment === sg) continue;
      sg = p.segment;
      const kp = keptOf(p);
      startNew.set(sg, { x: p.x - kp.x, d: dOf(p) - kp.d });
      st0.push({ segment: sg, r: tn(p) - k * p.x, x: p.x - kp.x, d: dOf(p), dNew: dOf(p) - kp.d });
    }
    for (const z of st0) {
      if (!(z.dNew > 0)) continue;
      const pool = st0.filter((y) => !y.d && y !== z);
      const m = pool.length ? [...pool].sort((u, v) => u.r - v.r)[pool.length >> 1] : null;
      startRef.set(z.segment, m ? { r: m.r, x: m.x } : { r: cap, x: null });
    }
  }
  const extra = new Float64Array(ctx.length); // document excess at the session's first request, per request
  let seg = null, H = 0, F = 0, E = 0, prev = -1, ref = [];
  let J = 0; // the whole jump of the steps kept messages carry into a stretch (not only the part above the bar)
  let firstSeg = true;
  const segSteps = []; // steps of the current segment
  const origins = []; // every step found, in order (not the copies carried by kept messages)
  for (let i = 0; i < ctx.length; i++) {
    const p = ctx[i];
    if (!live(p)) continue;
    let first = false;
    if (p.segment !== seg) {
      if (seg !== null) firstSeg = false;
      seg = p.segment;
      H = 0;
      F = 0;
      E = 0;
      J = 0;
      prev = -1;
      ref = [];
      segSteps.length = 0;
      first = true;
      // a compaction that keeps messages keeps the hidden content that came with them (from any
      // earlier stretch: a rewind to before a compaction can bring back older messages)
      for (const stp of origins) {
        if (stepPos(stp, p.hist) < 0) continue;
        const kept = { ...stp, segment: seg, kept: true };
        H += kept.size;
        F += kept.fit;
        J += kept.jump;
        steps.push(kept);
        segSteps.push(kept);
      }
    }
    const rewound = prev >= 0 && ctx[prev].hist !== p.hist;
    if (rewound) {
      // after a /rewind only the steps whose content is still in the history are carried
      H = 0;
      F = 0;
      for (const stp of segSteps) {
        if (stepPos(stp, p.hist) < 0) continue;
        H += stp.size;
        F += stp.fit;
      }
    }
    const R = tn(p) - k * p.x;
    let base = null, dx = 0, dd = 0, pos = 0;
    if (prev >= 0) {
      // the level before this request: the previous request's, unless that was a one-off dip
      base = Math.max(ref[ref.length - 1], median(ref));
      if (rewound) {
        // compare with the history as it was at the point the conversation was rewound to
        pos = Math.min(p.hist.forkN, p.n);
        dx = p.hist.cum[p.n] - p.hist.cum[pos];
        dd = p.hist.dcum[p.n] - p.hist.dcum[pos];
      } else {
        dx = p.x - ctx[prev].x;
        dd = dOf(p) - dOf(ctx[prev]);
        pos = ctx[prev].n;
      }
    } else if (first && startRef.has(seg)) {
      const z = startRef.get(seg);
      if (firstSeg) {
        // The session's first request, with an image or document in it. Its excess over the
        // reference stays on every request of this segment like a fixed part, and is charged with
        // it (the part above the cap shows as fixed context above the expected size), but it is
        // left out of the rate fit: later segments don't carry it, and an intercept that changes
        // between segments skews the fitted rate.
        E = Math.max(0, R - z.r);
      } else {
        // first request after a compaction, with an image or document in it: no previous request
        // in this segment, so compare it with the reference. Only with a document: without one,
        // the difference between two segment starts (what Claude Code re-adds after a compaction,
        // say) is not clear evidence.
        const nw = startNew.get(seg);
        base = z.r;
        dd = nw.d;
        dx = z.x === null ? 0 : Math.max(0, nw.x - z.x);
        pos = 0;
      }
    }
    if (base !== null) {
      // Compared with another stretch's start, what the kept messages carry is taken out whole:
      // the part of their jump under the bar is in this request's residual too.
      const carried = prev < 0 ? J : H;
      const h = R - carried - base;
      const hasDoc = dd > 0;
      // (dx is the new text: image and document blocks are not counted in characters)
      const bar = hasDoc
        ? Math.max(DOC_STEP_MIN, DOC_VISIBLE_RATIO * k * Math.max(0, dx))
        : Math.max(STEP_MIN, 0.02 * tn(p), STEP_VISIBLE_RATIO * k * Math.max(0, dx));
      // For the rate fit, a jump next to an image or document is measured against the smallest
      // bar, not one raised by the other new content: the block's real size is unknown, so a
      // request that carries it says nothing about the rate. Fitted with it, a PDF that arrives
      // together with a large tool output raises the rate, the raised rate hides the PDF under the
      // bar, and the fit never comes back down.
      const fitBar = hasDoc ? DOC_STEP_MIN : bar;
      if (h > fitBar) {
        // the step is no bigger than what is still there on the next request; taking the smaller
        // of the two keeps every share continuous (no cliff where a jump stops counting as "still
        // there")
        const j = next[i];
        const hEff = j < 0 ? h : Math.min(h, tn(ctx[j]) - k * ctx[j].x - carried - base);
        if (hEff > fitBar) {
          // only the part above the bar is called hidden (it can be nothing: a jump next to a
          // document that the other new content could explain is only left out of the fit)
          const size = Math.max(0, hEff - bar);
          // The whole step is left out of the rate fit once it is clearly a step (twice the bar);
          // in between, the part left out ramps up from nothing, so the fit has no cliff either.
          const fit = Math.min(hEff, 2 * (hEff - fitBar));
          H += size;
          F += fit;
          const at = hasDoc ? docPos(p, pos) : pos;
          // the step is tied to history items, so a later /rewind can tell whether it is still
          // there: the document itself, or else the newest item the request saw
          const stp = {
            i, size, fit, jump: hEff, segment: seg, pos: at, run: p.hist,
            anchor: at > 0 ? p.hist.idx[at - 1] : -1,
            witness: hasDoc ? (at > 0 ? p.hist.idx[at - 1] : -1) : (p.n > 0 ? p.hist.idx[p.n - 1] : -1),
          };
          steps.push(stp);
          segSteps.push(stp);
          origins.push(stp);
        }
      }
    }
    level[i] = H;
    fitLevel[i] = F + E;
    extra[i] = E;
    ref.push(R - H);
    if (ref.length > STEP_REF) ref.shift();
    prev = i;
  }
  return { level, fitLevel, extra, steps, fitted: steps.length > 0 || extra.some((e) => e > 0) };
}

/** Where a hidden step sits in a history run, or -1 when its content is not in that run (a /rewind dropped it). */
export function stepPos(stp, run) {
  if (stp.run === run) return stp.pos;
  if (!run.pos) {
    run.pos = new Map();
    run.idx.forEach((it, j) => run.pos.set(it, j));
  }
  if (stp.witness >= 0 && !run.pos.has(stp.witness)) return -1;
  if (stp.anchor < 0) return 0;
  const j = run.pos.has(stp.anchor) ? run.pos.get(stp.anchor) : run.pos.get(stp.witness);
  return j === undefined ? -1 : j + 1;
}

// Tokenizers. "Claude 4.7 and later models and Claude Mythos Preview use a newer tokenizer ...
// This tokenizer produces approximately 30% more tokens for the same text. The exact increase
// depends on the content and workload shape. Claude Sonnet 4.6 and earlier models use the previous
// tokenizer." (https://platform.claude.com/docs/en/about-claude/pricing)
export const NEW_TOKENIZER_RATIO = 1.3;
const RATIO_RANGE = [1.0, 1.6];

/** 'claude-new' | 'claude-old' | 'other' */
export function tokenizerOf(model) {
  const id = normaliseModel(model);
  if (!id.startsWith('claude-')) return 'other';
  if (/mythos/.test(id)) return 'claude-new';
  const m = /^claude-(?:opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(id);
  if (m) return Number(m[1]) * 100 + Number(m[2] || 0) >= 407 ? 'claude-new' : 'claude-old';
  if (/^claude-(?:\d|instant)/.test(id)) return 'claude-old'; // claude-3-5-sonnet-..., claude-2.1
  return 'other';
}

/**
 * Per-request tokenizer scale m, so that T / m is every request's input in one tokenizer (the one
 * most requests used). When a session switches between the two Claude tokenizers within a
 * segment, the ratio is measured at the switch: the context is almost the same on both sides, so
 * the jump in reported input is the tokenizer's (median over all switches). Without a switch inside
 * a segment, the published ~1.3 is used.
 *
 * A switch is no measure when content the transcript does not show is involved: an image or
 * document arriving with the switch (its real size is unknown), an image of unknown size in
 * context (it is counted at a default size on both sides, but its real cost changes with the image
 * tier: a 1920x1080 screenshot is 1,560 tokens on Sonnet 4.6 and 2,691 on Opus 4.8), or hidden
 * content already carried (`hidden`, per request, from a first pass). Images and PDF pages are priced largely by their
 * pixels (https://platform.claude.com/docs/en/build-with-claude/vision), which the text tokenizer
 * does not change, so they would pull the measured ratio towards 1. Such switches are counted in
 * `skipped`, with what blocked them (for the footer, src/render.js): content arriving with the
 * switch (`skippedArrive`, of which `skippedArriveUnknown` brought a document or an image of
 * unknown size), an image of unknown size in context (`skippedImage`), else hidden content in
 * context; and which way they went (`skippedUp`: to the newer tokenizer).
 *
 * `skippedSure` counts the switches for which the way alone decides where a difference between the
 * real ratio and the one used goes: a real ratio above it after a switch to the newer tokenizer (or
 * below it after a switch to the older one) makes the input jump by more than the content explains,
 * which is found as hidden content; the other way, the input jumps by less, which comes out of
 * hidden content already found and is otherwise spread over the visible causes. That holds only
 * with nothing else uncertain in context (test/footer-sweep.test.js): no hidden content carried at
 * all, no document (its page images don't scale with the tokenizer), and, on a switch to the older
 * tokenizer, no image of unknown size (its excess on the high tier was found under the ratio used,
 * and it goes when the tier drops). Every other switch mixes the difference with that content's own
 * error, and it can go either way (burnwhy.review11.md, R11-L1 and R11b-L1).
 */
export function tokenizerScales(ctx, calls, k, hidden = null) {
  const fam = ctx.map((p) => tokenizerOf(calls[p.c].model));
  const live = (p) => !p.side && p.T > 0;
  let nOld = 0, nNew = 0;
  ctx.forEach((p, i) => {
    if (!live(p)) return;
    if (fam[i] === 'claude-old') nOld++;
    else if (fam[i] === 'claude-new') nNew++;
  });
  if (!nOld || !nNew) return { m: null, ratio: null, measured: 0, skipped: 0, skippedDoc: 0, skippedArrive: 0, skippedArriveUnknown: 0, skippedImage: 0, skippedUp: 0, skippedSure: 0 };
  const est = [];
  let skipped = 0, skippedDoc = 0, skippedArrive = 0, skippedArriveUnknown = 0, skippedImage = 0, skippedUp = 0, skippedSure = 0;
  for (let i = 0, prev = -1; i < ctx.length; i++) {
    const p = ctx[i];
    if (!live(p)) continue;
    if (prev >= 0 && ctx[prev].segment === p.segment && ctx[prev].hist === p.hist && fam[prev] !== fam[i] && fam[prev] !== 'other' && fam[i] !== 'other') {
      const a = ctx[prev];
      // hidden content carried into the switch, as a share of the request (1% skews the ratio by
      // well under 0.01)
      const carried = hidden ? hidden[prev] * (a.m || 1) : 0;
      if ((p.d || 0) > (a.d || 0) || (p.g || 0) > 0 || carried > 0.01 * a.T) {
        skipped++;
        if (fam[i] === 'claude-new') skippedUp++;
        // with a document or an image of unknown size arriving or in context (the footer names them
        // only then), or with other content only
        if ((p.o || 0) > 0 || (p.g || 0) > 0) skippedDoc++;
        // what blocked it (the footer says): content arriving with the switch (a document or an
        // image of unknown size, or only images of known size), an image of unknown size in context,
        // or hidden content in context
        const arrives = (p.d || 0) > (a.d || 0);
        if (arrives) {
          skippedArrive++;
          if ((p.o || 0) > (a.o || 0) || (p.g || 0) > (a.g || 0)) skippedArriveUnknown++;
        } else if (!(carried > 0.01 * a.T)) skippedImage++;
        // whether the way of the switch alone decides where the difference goes (see above)
        if (!(carried > 0) && !((a.o || 0) > 0) && (fam[i] === 'claude-new' || !((a.g || 0) > 0))) skippedSure++;
        prev = i;
        continue;
      }
      const d = k * (p.x - a.x); // new content, in the previous tokenizer's units (close enough)
      // images are priced by their pixels, not the tokenizer: compare the rest
      const Ta = a.T - (a.I || 0), Tp = p.T - (p.I || 0);
      const r = fam[prev] === 'claude-old' ? Tp / (Ta + d) : Ta / (Tp - d);
      if (Number.isFinite(r) && r > 0) est.push(r);
    }
    prev = i;
  }
  let ratio = est.length ? median(est) : NEW_TOKENIZER_RATIO;
  ratio = Math.min(RATIO_RANGE[1], Math.max(RATIO_RANGE[0], ratio));
  const ref = nNew > nOld ? ratio : 1; // the scale of the tokenizer most requests used
  const m = fam.map((f) => (f === 'claude-new' ? ratio : 1) / (f === 'other' ? 1 : ref));
  return { m, ratio, measured: est.length, skipped, skippedDoc, skippedArrive, skippedArriveUnknown, skippedImage, skippedUp, skippedSure };
}

/** The pricing scheme most requests used (for reporting). */
function mainScheme(ctx) {
  const n = { std: 0, high: 0, oai: 0 };
  for (const p of ctx) if (!p.side) n[p.sc]++;
  return Object.keys(n).sort((a, b) => n[b] - n[a])[0];
}

// The rate note: a fitted rate this far from the rate on the requests with no image or document in
// context, measured on at least RATE_NOTE_MIN increments of document-free content and at least
// RATE_NOTE_Z standard errors away (see rateShiftOf).
export const RATE_SHIFT_NOTE = 0.1;
export const RATE_NOTE_MIN = 15;
export const RATE_NOTE_Z = 3;

/**
 * Whether the fitted rate k is meaningfully far from the document-free rate kc. Different content
 * has different densities (code, logs, JSON, prose), so a rate fitted on a few requests can be well
 * off the session's even when nothing is hidden. Each increment of context between two requests
 * (with no image, document or hidden step arriving) is one sample of density: the spread of those
 * samples, weighted by size, gives each rate's standard error, and the shift counts only when it
 * is several of those away, measured on enough document-free increments.
 */
export function rateShiftOf(ctx, st, k, kc) {
  const grp = [{ dx: 0, dt: 0, list: [] }, { dx: 0, dt: 0, list: [] }];
  for (let i = 0, prev = -1; i < ctx.length; i++) {
    const p = ctx[i];
    if (p.side || !(p.T > 0)) continue;
    const a = prev >= 0 ? ctx[prev] : null;
    const ai = prev;
    prev = i;
    if (!a || a.hist !== p.hist || a.segment !== p.segment || a.m !== p.m || p.d !== a.d) continue;
    if (st.level[i] !== st.level[ai] || st.fitLevel[i] !== st.fitLevel[ai]) continue;
    const dx = p.x - a.x;
    if (!(dx > 0)) continue;
    const g = grp[p.d > 0 ? 1 : 0];
    const dt = p.Tn - a.Tn;
    g.dx += dx;
    g.dt += dt;
    g.list.push([dx, dt]);
  }
  const se = (g) => {
    if (g.list.length < 2 || !(g.dx > 0)) return 0;
    const m = g.dt / g.dx;
    let v = 0;
    for (const [dx, dt] of g.list) v += (dt - m * dx) ** 2;
    return Math.sqrt(v) / g.dx;
  };
  const sd = Math.sqrt(se(grp[0]) ** 2 + se(grp[1]) ** 2) / kc;
  const shift = k / kc - 1;
  const n = grp[0].list.length;
  return { se: sd, n, note: n >= RATE_NOTE_MIN && Math.abs(shift) >= RATE_SHIFT_NOTE && Math.abs(shift) >= RATE_NOTE_Z * sd };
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
  const zero = () => ({ read: 0, write: 0, fresh: 0, output: 0, cost: 0, carried: 0 });
  const base = zero();
  const hidden = zero(); // content the transcript does not show (steps, and requests over the ratio)
  const overFixed = zero(); // an inferred fixed part bigger than a system prompt + tools plausibly is
  const side = { advisor: zero(), compaction: zero() };
  const output = { tokens: 0, cost: 0 };
  // content that jumped in like hidden content (left out of the rate fit) but could not be told
  // apart from visible content, so it was spread over the visible causes
  let spread = 0, worstSpread = null;
  // input charged to image and document blocks at their estimated size, and the part of it for
  // images whose size the transcript did not give (counted at the default size); guessedMax is what
  // those images would be at the most one image can cost on each request's tier
  let media = 0, guessed = 0, guessedMax = 0;
  const guessedSchemes = new Set(); // the schemes whose cap bounded them (capSchemeOf), per request that carried them
  const guess = DEFAULT_IMAGE_TOKENS;

  // pass 1: context size of each request
  const ctx = [];
  let runs = [];
  for (const r of replay(s)) {
    runs = r.runs;
    const c = s.calls[r.c];
    const T = c.fresh + c.write5m + c.write1h + c.read;
    const x = (r.fixed ? r.fixed.cum[r.fn] : 0) + r.hist.cum[r.n];
    // image and document blocks in context, in tokens on this request's model (src/images.js):
    // those of known size, and the number of images of unknown size
    const tz = tokenizerOf(c.model);
    const sc = schemeOf(s.agent, tz);
    ctx.push({ ...r, x, d: r.hist.dcum[r.n], Ik: r.hist.icum[sc][r.n], g: r.hist.gcum[r.n], o: r.hist.ocum[r.n], sc, cap: capSchemeOf(s.agent, tz), T, side: c.side || (c.advisor ? 'advisor' : null) });
  }
  const live = (p) => p.T > 0 && !p.side;
  const hasShape = s.shapes.size > 0;
  const stepOpts = { cap: hasShape ? MAX_UNSEEN_WITH_SHAPE : MAX_UNSEEN };
  // put every request in one tokenizer's units (sessions that switch between Claude tokenizers)
  const fitOn = (level) => calibrate(ctx.flatMap((p, i) => (live(p) ? [{ x: p.x, T: (p.Tn ?? p.T) - (level ? level[i] : 0) }] : [])));
  // the rate fitted on requests with no image or document in context, or null when there are too
  // few of them for a fit
  const docFreeFit = () => {
    const pts = ctx.flatMap((p) => (live(p) && !(p.d > 0) ? [{ x: p.x, T: p.Tn ?? p.T }] : []));
    if (pts.length === ctx.filter(live).length) return null; // no documents: the same as fitOn(null)
    const c = calibrate(pts);
    return c.method === 'fit' ? c : null;
  };
  let tok, cal, clean, st;
  const applyTok = () => ctx.forEach((p, i) => {
    p.m = tok.m ? tok.m[i] : 1;
    p.Tn = (p.T - p.I) / p.m;
  });
  for (const p of ctx) {
    p.I = p.Ik + p.g * guess[p.sc];
    p.Tn = p.T - p.I;
  }
  tok = tokenizerScales(ctx, s.calls, fitOn(null).k);
  applyTok();
  cal = fitOn(null);
  if (tok.m) {
    // once more, with the rate fitted in one tokenizer's units (converted to the old tokenizer's)
    const oldAt = ctx.findIndex((p) => tokenizerOf(s.calls[p.c].model) === 'claude-old');
    tok = tokenizerScales(ctx, s.calls, cal.k * tok.m[oldAt]);
    applyTok();
    cal = fitOn(null);
    // and once more without the switches that had hidden content in context (see tokenizerScales)
    const pre = findSteps(ctx, cal.k, stepOpts);
    if (pre.steps.length) {
      // the rate for this measurement is fitted without the hidden content too
      tok = tokenizerScales(ctx, s.calls, fitOn(pre.fitLevel).k * tok.m[oldAt], pre.level);
      applyTok();
      cal = fitOn(null);
    }
  }
  // Find hidden steps, refit without them, find steps again with the new rate, until the fit
  // settles. Running to a settled fit (rather than stopping when the same requests are flagged)
  // keeps the result continuous in the input: a step that grows from nothing moves the fit a little,
  // never at once.
  // The search starts from a rate fitted without the hidden content: on the requests with no image
  // or document in context. A rate fitted with it (a PDF's pages raise every later request) is too
  // high, and when the PDF arrives together with a lot of other new content (a large tool output),
  // that rate can put the PDF under the bar: no step is found, nothing is refitted, and the whole
  // session is charged at the inflated rate.
  clean = docFreeFit();
  if (clean) cal = clean;
  st = findSteps(ctx, cal.k, stepOpts);
  for (let it = 0; it < 40; it++) {
    const cal2 = fitOn(st.fitted ? st.fitLevel : null);
    const settled = Math.abs(cal2.k - cal.k) < 1e-9 && Math.abs(cal2.B - cal.B) < 1e-6;
    cal = cal2;
    st = findSteps(ctx, cal.k, stepOpts);
    if (settled) break;
  }
  const { k, B } = cal;
  const shift = clean ? rateShiftOf(ctx, st, k, clean.k) : null;

  // pass 2: share out each request
  const perCall = [];
  let priced = 0, unpriced = 0;
  const unpricedModels = new Set();
  for (let ci = 0; ci < ctx.length; ci++) {
    const r = ctx[ci];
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
    if (!r.side && r.g > 0 && T > 0) {
      guessedMax += Math.min(T, r.g * MAX_IMAGE_TOKENS[r.cap]);
      guessedSchemes.add(r.cap);
    }
    if (r.side) {
      // advisor and server-side compaction sub-inferences read their own copy of the context;
      // we only know their totals
      const a = side[r.side] || side.advisor;
      a.read += c.read;
      a.write += write;
      a.fresh += c.fresh;
      a.output += c.output;
      if (rate) a.cost += c.read * rate.read + write * wRate + c.fresh * rate.input + c.output * rate.output;
      a.carried++;
      continue;
    }
    // k, B and the hidden levels are in the reference tokenizer's units; mi converts to this request's.
    // Image and document blocks are estimated in tokens and not rescaled by the tokenizer.
    const mi = r.m || 1;
    const S = r.x * k * mi + r.I;
    // hidden steps carried by this request, never more than what its visible content leaves over
    // the fixed part, plus a document's excess carried from the session's first request
    const Bi = (B + st.extra[ci]) * mi;
    const H = Math.min(st.level[ci] * mi, Math.max(0, T - Math.min(Bi, T) - S));
    const Tv = T - H;
    let b = Math.min(Bi, Tv);
    let scale;
    if (S <= 0) {
      b = Tv;
      scale = 0;
    } else scale = Math.min(HIDDEN_RATIO, (Tv - b) / S);
    const f = k * mi * scale; // tokens per character for this request
    const u = Math.min(Math.max(0, st.fitLevel[ci] - st.extra[ci] - st.level[ci]) * mi, Math.max(0, Tv - b - S));
    if (u > 0) {
      spread += u;
      if (!worstSpread || u / T > worstSpread.share) worstSpread = { request: perCall.length + 1, share: u / T, tokens: u };
    }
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
    const hiddenBefore = hidden.read + hidden.write + hidden.fresh + overFixed.read + overFixed.write + overFixed.fresh;
    // The inferred fixed part is plausible as a system prompt + tool definitions only up to a
    // point; beyond that it is more likely something else (a large tool set, a PDF in the first
    // message), so the excess gets its own line rather than the system prompt's.
    const bSys = Math.min(b, hasShape ? MAX_UNSEEN_WITH_SHAPE : MAX_UNSEEN);
    split(0, bSys, base);
    if (bSys > 0) base.carried++;
    if (b > bSys) split(bSys, b, overFixed);
    let pos = b;
    // assigns run items [jA, jB) to the token range starting at pos
    const place = (run, jA, jB) => {
      if (jB <= jA) return;
      const cA = run.cum[jA];
      const len = (run.cum[jB] - cA) * f;
      if (len > 0) {
        const d = diffs(run);
        for (const [kind, r0, r1, pr] of regions) {
          const a = Math.max(pos, r0), z = Math.min(pos + len, r1);
          if (z <= a) continue;
          const ca = cA + (a - pos) / f, cz = cA + (z - pos) / f; // character positions within the run
          const j0 = locate(run.cum, ca, jB), j1 = locate(run.cum, cz, jB);
          const direct = (j, chars) => {
            if (j >= jB || chars <= 0) return;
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
    };
    const touch = (run, n) => {
      rangeAdd(diffs(run).cnt, 0, n, 1);
      if (run.seen < n) {
        for (let j = run.seen; j < n; j++) if (acc.firstCall[run.idx[j]] < 0) acc.firstCall[run.idx[j]] = perCall.length;
        run.seen = n;
      }
    };
    if (r.fixed && r.fn) {
      touch(r.fixed, r.fn);
      place(r.fixed, 0, r.fn);
    }
    if (r.n) touch(r.hist, r.n);
    // history, with each image or document block right after its item's text, and each hidden step
    // at the point in the history where it entered
    let j = 0, left = H, mp = 0;
    const run = r.hist;
    const upTo = (to) => {
      for (; mp < run.mpos.length && run.mpos[mp] < to; mp++) {
        const jm = run.mpos[mp];
        place(run, j, jm + 1);
        j = Math.max(j, jm + 1);
        const it = run.idx[jm];
        const md = s.items[it].media;
        const amt = (md[r.sc] + md.gN * guess[r.sc]) * scale;
        for (const [kind, r0, r1, pr] of regions) {
          const a = Math.max(pos, r0), z = Math.min(pos + amt, r1);
          if (z <= a) continue;
          acc[kind][it] += z - a;
          acc.cost[it] += (z - a) * pr;
        }
        pos += amt;
        media += amt;
        guessed += md.gN * guess[r.sc] * scale;
      }
      place(run, j, to);
      j = Math.max(j, to);
    };
    if (left > 0) {
      for (const stp of st.steps) {
        if (stp.segment !== r.segment || stp.i > ci || left <= 0) continue;
        const sp = stepPos(stp, r.hist);
        if (sp < 0) continue; // left the context at a /rewind
        upTo(Math.min(sp, r.n));
        const amt = Math.min(stp.size * mi, left);
        split(pos, pos + amt, hidden);
        pos += amt;
        left -= amt;
      }
    }
    upTo(r.n);
    split(pos, T, hidden);
    const unexplained = hidden.read + hidden.write + hidden.fresh + overFixed.read + overFixed.write + overFixed.fresh - hiddenBefore;
    if (b > bSys) overFixed.carried++;
    if (unexplained - (b - bSys) > 1e-9) hidden.carried++;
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
      rewound: ci > 0 && (ctx[ci - 1].segment === r.segment ? ctx[ci - 1].hist !== r.hist : r.byRewind),
      // the first request after a compaction (not after a /rewind to before one)
      compacted: ci > 0 && ctx[ci - 1].segment !== r.segment && !r.byRewind,
      scale,
      unexplained: unexplained > 1e-9 ? unexplained : 0,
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
    const label = s.agent === 'codex'
      ? 'Content the rollout does not show (images, encrypted reasoning, server-side)'
      : 'Content the transcript does not show (PDFs, images, server-side)';
    const x = addCause('hidden|', 'hidden', label, hidden);
    x.count = hidden.carried;
  }
  if (overFixed.read + overFixed.write + overFixed.fresh > 0) {
    // what this is depends on the agent: a large tool set, MCP schemas or a file attached at the start
    const x = addCause('hidden|fixed', 'hidden', 'Fixed context above the expected size (not in the transcript)', overFixed);
    x.count = overFixed.carried;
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
  if (side.advisor.carried > 0) {
    const x = addCause('advisor|', 'advisor', 'Advisor consultations (/advisor)', side.advisor);
    x.count = side.advisor.carried;
  }
  if (side.compaction.carried > 0) {
    const x = addCause('server_compaction|', 'server_compaction', 'Server-side compaction (usage.iterations)', side.compaction);
    x.count = side.compaction.carried;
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
  let cost = base.cost + hidden.cost + overFixed.cost + output.cost + side.advisor.cost + side.compaction.cost;
  for (let i = 0; i < N; i++) cost += acc.cost[i];
  let guessedCount = 0;
  for (let i = 0; i < N; i++) if (s.items[i].media) guessedCount += s.items[i].media.gN;
  let hiddenAll = hidden.read + hidden.write + hidden.fresh + overFixed.read + overFixed.write + overFixed.fresh;
  for (const sl of subs) {
    totals.read += sl.totals.read;
    totals.write += sl.totals.write;
    totals.fresh += sl.totals.fresh;
    totals.output += sl.totals.output;
    cost += sl.totals.cost;
    hiddenAll += sl.confidence.hidden;
    media += sl.confidence.media;
    guessed += sl.confidence.guessedImages;
    guessedMax += sl.confidence.guessedImagesMax;
    guessedCount += sl.confidence.guessedImageCount;
    for (const sc of sl.confidence.guessedImageSchemes) guessedSchemes.add(sc);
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
    calibration: { ...cal, hasShape, imageGuess: { ...guess }, imageScheme: mainScheme(ctx), steps: st.steps.filter((x) => !x.kept && x.size > 0).length, tokenizerRatio: tok.ratio, tokenizerSwitches: tok.measured, tokenizerSwitchesSkipped: tok.skipped || 0, tokenizerSwitchesSkippedDoc: tok.skippedDoc || 0, tokenizerSwitchesSkippedArrive: tok.skippedArrive || 0, tokenizerSwitchesSkippedArriveUnknown: tok.skippedArriveUnknown || 0, tokenizerSwitchesSkippedImage: tok.skippedImage || 0, tokenizerSwitchesSkippedUp: tok.skippedUp || 0, tokenizerSwitchesSkippedSure: tok.skippedSure || 0 },
    calls: perCall,
    items: acc,
    causes,
    totals,
    drift: exactSum - totals.all,
    confidence: {
      hidden: hiddenAll, hiddenShare: totals.input > 0 ? hiddenAll / totals.input : 0, worst,
      spread, spreadShare: totals.input > 0 ? spread / totals.input : 0, worstSpread,
      // the rate fitted on the requests with no image or document in context, when there are enough
      cleanK: clean ? clean.k : null, rateShift: clean ? k / clean.k - 1 : 0,
      // how far the two rates could be apart from the content's own mix of densities alone (one
      // standard error, as a share of the document-free rate), from how many increments
      rateShiftSE: shift ? shift.se : 0, cleanSteps: shift ? shift.n : 0,
      rateNote: !!shift && shift.note,
      media, mediaShare: totals.input > 0 ? media / totals.input : 0,
      // images of unknown size: how many, the input charged to them at the default size, and the
      // input they would take at the most one image can cost (the note is judged on that)
      guessedImageCount: guessedCount,
      guessedImages: guessed, guessedImageShare: totals.input > 0 ? guessed / totals.input : 0,
      guessedImageSchemes: SCHEMES.filter((sc) => guessedSchemes.has(sc)),
      guessedImagesMax: guessedMax, guessedImageMaxShare: totals.input > 0 ? guessedMax / totals.input : 0,
      imageNote: totals.input > 0 && guessedMax / totals.input >= IMAGE_NOTE,
    },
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
