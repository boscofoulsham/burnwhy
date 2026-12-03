// Pattern detectors. Each returns findings: { id, kind, tokens, title, lines[], fix }
// `tokens` is how many of the session's tokens the finding accounts for, used for ranking.
// Fix text only names settings and commands that are documented; the doc is cited next to each.

import { FIXED_CATS } from './attribute.js';
import { TEST_RUNNER } from './session.js';

export const DEFAULTS = { bigTokens: 5000, rereadMin: 3, longContext: 100000 };

// Claude Code's Bash tool keeps at most BASH_MAX_OUTPUT_LENGTH characters of output, default 30000
// (https://code.claude.com/docs/en/env-vars).
const BASH_CAP = 30000;
// "By default, the cache has a 5-minute lifetime" / 1-hour option
// (https://platform.claude.com/docs/en/build-with-claude/prompt-caching).
const TTL_5M = 5 * 60 * 1000;
const TTL_1H = 60 * 60 * 1000;

/** Max of a list without spreading it into arguments (large lists overflow the stack). */
export function maxOf(arr, init = 0) {
  let m = init;
  for (const v of arr) if (v > m) m = v;
  return m;
}

export function fmtTokens(n) {
  n = Math.round(n);
  if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2).replace(/\.?0+$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return String(n);
}

export function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, '0')}m`;
}

function itemTokens(L, i) {
  const it = L.session.items[i];
  const c = L.calibration;
  const md = it.media;
  // image and document blocks are counted in tokens (src/images.js), on the session's main model
  const sc = c.imageScheme || 'std';
  return it.chars * c.k + (md ? md[sc] + md.gN * (c.imageGuess ? c.imageGuess[sc] : 0) : 0);
}

export function detectAll(L, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const out = [
    ...fixedOverhead(L, o),
    ...bigOutputs(L, o),
    ...repeatedReads(L, o),
    ...cacheMisses(L, o),
    ...subagents(L, o),
    ...longContext(L, o),
  ];
  return out.sort((a, b) => b.tokens - a.tokens);
}

// ---------- 1. fixed overhead: system prompt, tool definitions, MCP, skills, CLAUDE.md ----------
export function fixedOverhead(L, o) {
  const n = L.calls.length;
  if (!n) return [];
  const fixed = L.causes.filter((c) => FIXED_CATS.has(c.cat));
  const total = fixed.reduce((a, c) => a + c.tokens, 0);
  const perReq = total / n;
  const out = [];
  // worth a line when each request carries a lot, or when the total is large and a big share
  if (perReq < 8000 && !(total >= 200000 && total >= 0.25 * L.totals.all)) return out;
  const lines = [];
  for (const c of fixed.slice(0, 6)) lines.push(`${c.label}: ~${fmtTokens(c.tokens / n)} per request, ${fmtTokens(c.tokens)} in total`);
  const fixes = [];
  const s = L.session;
  // count calls made anywhere in the session, subagents included: a server only subagents use
  // is still in use
  const mcpCalls = new Map();
  const countCalls = (ses) => {
    for (const t of ses.toolCalls) if (t.server) mcpCalls.set(t.server, (mcpCalls.get(t.server) || 0) + 1);
    for (const sub of ses.subagents || []) countCalls(sub);
  };
  countCalls(s);
  const servers = fixed.filter((c) => c.cat === 'mcp_tools').sort((a, b) => b.tokens - a.tokens);
  const loaded = servers.filter((c) => c.items.some((i) => !s.items[i].deferred));
  const unused = loaded.filter((c) => !mcpCalls.get(c.key.split('|')[1]));
  if (unused.length) {
    const names = unused.map((c) => c.key.split('|')[1]);
    const per = unused.reduce((a, c) => a + c.tokens, 0) / n;
    // /mcp toggle, per project: https://code.claude.com/docs/en/mcp ("Disable a server without removing it")
    fixes.push(`${plural(names.length, 'MCP server')} (${names.join(', ')}) put ~${fmtTokens(per)} of tool definitions into every request and ${names.length === 1 ? 'was' : 'were'} never called. Toggle ${names.length === 1 ? 'it' : 'them'} off for this project in /mcp.`);
  }
  if (loaded.length && !servers.some((c) => c.items.some((i) => s.items[i].deferred))) {
    // tool search is on by default and defers MCP schemas: https://code.claude.com/docs/en/mcp ("Configure tool search")
    fixes.push('MCP tool definitions were sent in full on every request, so tool search looks off for these servers (ENABLE_TOOL_SEARCH=false, alwaysLoad: true, or a model or provider without tool search). With tool search on, only tool names are sent until a tool is needed.');
  }
  const md = fixed.find((c) => c.cat === 'instructions' && /CLAUDE|AGENTS/.test(c.label));
  if (md && md.tokens / n >= 2000) {
    // path-scoped rules: https://code.claude.com/docs/en/claude-directory (.claude/rules/)
    fixes.push(`Your instruction files add ~${fmtTokens(md.tokens / n)} to every request. Move sections that only matter for some files into .claude/rules/ with a paths: frontmatter, so they load only when those files are touched.`);
  }
  const skills = fixed.find((c) => c.key === 'listings|skill_listing');
  if (skills && skills.tokens / n >= 2000) fixes.push(`The skills listing adds ~${fmtTokens(skills.tokens / n)} per request. Remove skills you no longer use from ~/.claude/skills and .claude/skills.`);
  if (!L.calibration.hasShape && s.agent === 'claude') fixes.push('This transcript does not record the system prompt and tool definitions (Claude Code before v2.1.300), so this is inferred. Run /context inside Claude Code to see what makes it up.');
  if (!fixes.length) fixes.push('This is the price of the harness itself. It is cheap when cached, but it is paid again by every subagent and after every cache expiry.');
  out.push({
    id: 'fixed-overhead',
    kind: 'fixed',
    tokens: total,
    title: `Every request starts with ~${fmtTokens(perReq)} of fixed context (system prompt, tools, instructions): ${fmtTokens(total)} over ${plural(n, 'request')}`,
    lines,
    fix: fixes.join(' '),
  });
  return out;
}

// ---------- 2. big tool outputs ----------
export function bigOutputs(L, o) {
  const out = [];
  const OUT_CATS = new Set(['shell', 'read', 'mcp_out', 'web', 'search', 'other_tool', 'subagent_result']);
  for (const c of L.causes) {
    if (!OUT_CATS.has(c.cat) || !c.items) continue;
    if (c.cat === 'read' && c.items.length >= o.rereadMin) continue; // reported as a repeated read instead
    const big = c.items.filter((i) => itemTokens(L, i) >= o.bigTokens);
    if (!big.length) continue;
    const s = L.session;
    const sizes = big.map((i) => itemTokens(L, i));
    const avg = sizes.reduce((a, b) => a + b, 0) / sizes.length;
    const carried = big.reduce((a, i) => a + (L.items.read[i] + L.items.write[i] + L.items.fresh[i]), 0);
    const maxCarry = maxOf(big.map((i) => L.items.carried[i]));
    const runs = big.length === 1 ? 'once' : `${big.length} times`;
    const atCap = c.cat === 'shell' && big.some((i) => s.items[i].chars >= BASH_CAP * 0.97 && s.items[i].chars <= BASH_CAP * 1.05);
    const name = c.cat === 'shell' ? `\`${c.key.split('|')[1]}\`` : c.label;
    const memFile = s.agent === 'codex' ? 'AGENTS.md' : 'CLAUDE.md';
    let fix;
    if (c.cat === 'shell') {
      const cmd = c.key.split('|')[1];
      const test = TEST_RUNNER.test(cmd) || TEST_RUNNER.test(s.items[big[0]].command || '');
      fix = test
        ? `Have tests print failures only: \`${cmd} 2>&1 | tail -50\`, or a quiet reporter (e.g. --silent, -q, --reporter=dot). Put that exact command in ${memFile} so the agent uses it.`
        : `Pipe it through \`| tail -50\` (or \`| head\`, \`| grep\`), or write it to a file and grep the file. Put the short form in ${memFile}.`;
      if (atCap) fix += ' It sits right at the 30,000-character Bash output cap, so the real output was probably longer and cut off. BASH_MAX_OUTPUT_LENGTH sets that cap for every command.';
    } else if (c.cat === 'read') {
      fix = s.agent === 'codex'
        ? "Ask for the lines you need (e.g. `sed -n '100,180p' file` or `rg -n pattern file` instead of `cat`), and say in AGENTS.md which big generated or vendored files to leave alone."
        : 'Ask for the lines you need: the Read tool takes offset and limit. For big generated or vendored files, add them to permissions.deny so they are never read whole.';
    } else if (c.cat === 'mcp_out') {
      // https://code.claude.com/docs/en/mcp ("MCP output limits and warnings")
      fix = 'Ask the tool for less (filters, page size, fewer fields), or lower MAX_MCP_OUTPUT_TOKENS to cap what MCP tools can return.';
    } else if (c.cat === 'subagent_result') {
      fix = 'Ask subagents to return a short summary (in the task prompt or the agent definition); the whole report stays in the main context.';
    } else if (c.cat === 'search') {
      fix = 'Narrow the search (a path or glob, or files-with-matches instead of content mode) before reading results.';
    } else {
      fix = 'Ask for a smaller result (a specific section or a summary) instead of the whole thing.';
    }
    out.push({
      id: `big:${c.key}`,
      kind: 'big-output',
      tokens: carried,
      title: `${name} returned ~${fmtTokens(avg)} per call (${runs}), and it stayed in context for up to ${plural(maxCarry, 'request')}: ${fmtTokens(carried)}`,
      lines: [],
      fix,
    });
  }
  return out;
}

// ---------- 3. same file read again and again ----------
export function repeatedReads(L, o) {
  const s = L.session;
  const out = [];
  for (const c of L.causes) {
    if (c.cat !== 'read' || !c.items || c.items.length < o.rereadMin) continue;
    const path = c.key.split('|')[1];
    const edits = s.toolCalls.filter((t) => t.path === path && /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/.test(t.name)).length;
    const tokens = c.tokens;
    const howTo = s.agent === 'codex' ? "e.g. `sed -n '100,180p'` instead of `cat`" : 'Read takes offset and limit';
    const fix = edits
      ? `It was also edited ${plural(edits, 'time')}; re-reading the whole file after each edit is usually unnecessary because the edit result already shows the change. Say so in ${s.agent === 'codex' ? 'AGENTS.md' : 'CLAUDE.md'}, and read only the lines you need (${howTo}).`
      : `It did not change in between, so the earlier copies were still in context. Tell the agent it already has the file, or read only the lines needed (${howTo}).`;
    out.push({
      id: `reread:${path}`,
      kind: 'reread',
      tokens,
      title: `${path} was read ${c.items.length} times (~${fmtTokens(c.ownChars * L.calibration.k)} of file content), costing ${fmtTokens(tokens)}`,
      lines: [],
      fix,
    });
  }
  return out;
}

// ---------- 4. cache misses (idle expiry, model switch, changed prefix) ----------
/** Requests whose cache read fell well short of the previous request's input. */
export function findMisses(calls) {
  const misses = [];
  // the cache lifetime is a property of how the session writes cache: if it ever writes 1-hour
  // entries, judge pauses against an hour, not against the previous request alone
  const oneHour = calls.some((c) => c.write1h > 0);
  for (let i = 1; i < calls.length; i++) {
    const p = calls[i - 1], c = calls[i];
    // after a compaction or a /rewind the context is meant to be smaller: not a cache miss
    if (c.segment !== p.segment || c.rewound || p.T < 2000) continue;
    if (c.read >= 0.5 * p.T) continue;
    const rewritten = Math.min(c.write + c.fresh, p.T - c.read);
    if (rewritten < 1000) continue;
    const gap = c.ts && p.ts ? c.ts - p.ts : null;
    const ttl = oneHour ? TTL_1H : TTL_5M;
    let why;
    if (gap !== null && gap > ttl) why = 'idle';
    else if (c.model !== p.model) why = 'model';
    else if (c.shape !== p.shape) why = 'shape';
    else why = 'other';
    misses.push({ index: i, gap, why, rewritten, model: c.model, prevModel: p.model, ttl });
  }
  return misses;
}

export function cacheMisses(L) {
  const misses = findMisses(L.calls);
  if (!misses.length) return [];
  const out = [];
  const byWhy = (w) => misses.filter((m) => m.why === w);
  const idle = byWhy('idle');
  if (idle.length) {
    const tokens = idle.reduce((a, m) => a + m.rewritten, 0);
    out.push({
      id: 'cache-idle',
      kind: 'cache-miss',
      tokens,
      title: `The prompt cache expired ${plural(idle.length, 'time')} after a pause, and ${fmtTokens(tokens)} of context had to be written to cache again`,
      lines: idle.slice(0, 5).map((m) => `request #${m.index + 1}: ${fmtDuration(m.gap)} after the previous one, ${fmtTokens(m.rewritten)} re-written`),
      fix: `The cache lives ${idle[0].ttl === TTL_1H ? 'an hour' : '5 minutes'} without a request. After a break, a big context costs its full size again: /compact before you step away, or start a new session for the next task instead of resuming a huge one.`,
    });
  }
  const model = byWhy('model');
  if (model.length) {
    const tokens = model.reduce((a, m) => a + m.rewritten, 0);
    out.push({
      id: 'cache-model',
      kind: 'cache-miss',
      tokens,
      title: `Switching models mid-session threw the cache away ${plural(model.length, 'time')}: ${fmtTokens(tokens)} re-sent`,
      lines: model.slice(0, 5).map((m) => `request #${m.index + 1}: ${m.prevModel} -> ${m.model}`),
      fix: 'Each model has its own cache. Pick the model at the start of a task, or switch right after /clear or /compact when the context is small.',
    });
  }
  const rest = [...byWhy('shape'), ...byWhy('other')];
  if (rest.length) {
    const tokens = rest.reduce((a, m) => a + m.rewritten, 0);
    const shape = byWhy('shape').length;
    out.push({
      id: 'cache-other',
      kind: 'cache-miss',
      tokens,
      title: `The cached prefix changed ${plural(rest.length, 'time')} without a pause, so ${fmtTokens(tokens)} was re-written`,
      lines: rest.slice(0, 5).map((m) => `request #${m.index + 1}: ${fmtTokens(m.rewritten)} re-written${m.why === 'shape' ? ' (system prompt or tool list changed)' : ''}`),
      fix: shape
        ? 'The tool list or system prompt changed mid-session (an MCP server connecting or reconnecting, a settings or CLAUDE.md change). Each change invalidates everything after it.'
        : 'Something early in the context changed (an edited CLAUDE.md, a rewound or edited message). Avoid editing instruction files mid-session.',
    });
  }
  return out;
}

// ---------- 5. subagents ----------
export function subagents(L) {
  const subs = L.subagents || [];
  if (!subs.length) return [];
  const out = [];
  const all = L.totals.all || 1;
  const total = subs.reduce((a, x) => a + x.totals.all, 0);
  const heavy = subs.filter((x) => x.totals.all / all >= 0.2 || x.calls.length >= 40);
  for (const x of heavy.sort((a, b) => b.totals.all - a.totals.all).slice(0, 3)) {
    const top = x.causes.find((c) => c.cat !== 'output') || x.causes[0];
    out.push({
      id: `subagent:${x.session.agentId}`,
      kind: 'subagent',
      tokens: x.totals.all,
      title: `Subagent "${x.session.description}" made ${plural(x.calls.length, 'request')} and used ${fmtTokens(x.totals.all)} (${pct(x.totals.all, all)} of the session)`,
      lines: top ? [`its biggest cause: ${top.label} (${fmtTokens(top.tokens)})`] : [],
      // agent frontmatter fields `model` and `maxTurns`: https://code.claude.com/docs/en/claude-directory
      fix: 'Give it a narrower task and a stopping point. For a reusable agent, set model: (a cheaper one such as haiku) and maxTurns: in its .claude/agents/*.md frontmatter.',
    });
  }
  if (subs.length >= 5 && !heavy.length) {
    const fixedEach = subs.reduce((a, x) => a + (x.calls[0] ? x.calls[0].T : 0), 0) / subs.length;
    out.push({
      id: 'subagent:many',
      kind: 'subagent',
      tokens: total,
      title: `${subs.length} subagents used ${fmtTokens(total)} (${pct(total, all)}); each one starts from ~${fmtTokens(fixedEach)} of its own context`,
      lines: [],
      fix: 'Fan-out pays the fixed context once per agent. For small lookups, a direct Grep or Read in the main thread is cheaper than spawning an agent.',
    });
  }
  return out;
}

// ---------- 6. long context ----------
export function longContext(L, o) {
  const big = L.calls.filter((c) => c.T >= o.longContext);
  const comps = L.session.compactions;
  if (!big.length && !comps.length) return [];
  const tokens = big.reduce((a, c) => a + c.T, 0);
  const peak = Math.max(maxOf(L.calls.map((c) => c.T)), maxOf(comps.map((c) => c.preTokens || 0)));
  const lines = [];
  if (comps.length) lines.push(`compacted ${plural(comps.length, 'time')}${comps.some((c) => c.preTokens) ? `, at up to ${fmtTokens(maxOf(comps.map((c) => c.preTokens || 0)))}` : ''}`);
  return [{
    id: 'long-context',
    kind: 'long-context',
    tokens,
    title: big.length
      ? `${plural(big.length, 'request')} carried more than ${fmtTokens(o.longContext)} of context each (peak ${fmtTokens(peak)}): ${fmtTokens(tokens)}`
      : `The context was compacted ${plural(comps.length, 'time')} (peak ${fmtTokens(peak)})`,
    lines,
    fix: 'Context only grows until /clear or compaction, and every request pays for all of it. Use /clear when you move to an unrelated task, and /compact with a focus when you need to keep going.',
  }];
}

export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
export function pct(a, b) {
  if (!b) return '0%';
  const p = (100 * a) / b;
  return p >= 10 || p === 0 ? `${Math.round(p)}%` : `${p.toFixed(1)}%`;
}
