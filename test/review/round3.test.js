// Independent review, round 3: attacks on the round-2 fixes (the per-request hidden-step finder,
// the 1.5x cap, Codex sub-agent/fork replay skipping, compaction iterations) with new variants.
// Tests marked { todo } reproduce findings that are still open: they run and fail, and node reports
// them as TODO without failing the suite. Each todo names its finding. The fixed ones are plain tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, utimesSync } from 'node:fs';
import { parseClaudeSession, encodeProjectDir } from '../../src/claude.js';
import { parseCodexSession } from '../../src/codex.js';
import { attribute } from '../../src/attribute.js';
import { newSession, pushItem, pushCall } from '../../src/session.js';
import { tmp, writeJsonl, run } from './helpers.js';

// ---------------------------------------------------------------------------------------------
// Claude Code 2.1.33x-shaped transcript generator (same shape as round2's: api-request-shape,
// api-request, api-request-blob, attachments, one block per line, 1h cache, compaction, error
// stub, cut last line). True token cost uses per-kind densities, not burnwhy's linear model.
// New here: a per-model tokenizer multiplier (pricing page: "Claude 4.7 and later models ... use
// a newer tokenizer ... approximately 30% more tokens for the same text. ... Claude Sonnet 4.6
// and earlier models use the previous tokenizer"), deferred MCP tools loaded by ToolSearch
// (tool_result content = [{type:"tool_reference", tool_name}], as in the Claude Code bundle's
// ToolSearch mapToolResultToToolResultBlockParam), PDFs at segment edges.
// ---------------------------------------------------------------------------------------------

function words(n, seed) {
  const w = ['const', 'return', 'order', 'await', 'expect(', ')', '{', '}', 'src/routes/x.ts', 'PASS', 'invoice', seed];
  let s = '';
  let i = 0;
  while (s.length < n) s += w[(i++ * 7 + seed.length) % w.length] + (i % 9 ? ' ' : '\n');
  return s.slice(0, n);
}

const SONNET46 = 'claude-sonnet-4-6';
const OPUS48 = 'claude-opus-4-8';

function claudeGen({ home, cwd, sid = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', steps, model = SONNET46, mult = 1, deferred = 0 }) {
  const dir = join(home, '.claude', 'projects', encodeProjectDir(cwd));
  const file = join(dir, `${sid}.jsonl`);
  const L = [];
  let t = Date.parse('2026-11-30T10:00:00Z');
  let parent = null;
  let un = 0;
  const ts = () => new Date((t += 3000)).toISOString();
  const env = (o) => {
    const uuid = `${sid.slice(0, 8)}-${String(++un).padStart(4, '0')}-4000-8000-000000000000`;
    const line = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.333', gitBranch: 'main', uuid, timestamp: ts(), ...o };
    parent = uuid;
    return line;
  };
  const sys = words(11000, 'sys');
  const tools = [];
  for (let i = 0; i < 40; i++) tools.push({ name: `Tool${i}`, description: words(700, 'd' + i), input_schema: { type: 'object', properties: { a: { type: 'string', description: words(180, 'p') } } } });
  const dtools = [];
  for (let i = 0; i < deferred; i++) dtools.push({ name: `mcp__github__tool_${i}`, description: words(2200, 'gh' + i), input_schema: { type: 'object', properties: { owner: { type: 'string', description: words(300, 'o') }, repo: { type: 'string', description: words(300, 'r') } } }, defer_loading: true });
  const fixedTrue = 0.27 * sys.length + 0.31 * tools.reduce((n, x) => n + JSON.stringify(x).length, 0) + 300 + 8 * deferred;
  L.push({ type: 'permission-mode', permissionMode: 'default', sessionId: sid });
  L.push({ type: 'api-request-shape', sessionId: sid, shapeHash: 'a'.repeat(64), timestamp: ts(), version: '2.1.333', shape: { system: [{ type: 'text', text: sys }], tools: [...tools, ...dtools] } });
  L.push(env({ type: 'attachment', attachment: { type: 'nested_memory', path: `${cwd}/CLAUDE.md`, rendered: [{ content: words(5200, 'claudemd') }] } }));
  let ctx = fixedTrue + 0.26 * 5200 + 8; // in previous-tokenizer tokens
  const truth = {};
  const carry = [];
  const calls = [];
  let prev = 0;
  let n = 0;
  const call = (blocks) => {
    const T = Math.round(ctx * mult);
    for (const c of carry) truth[c.label] = (truth[c.label] || 0) + c.tok * mult;
    truth.fixed = (truth.fixed || 0) + fixedTrue * mult;
    const read = Math.max(0, Math.min(prev, T - 3));
    const write = Math.max(0, T - read - 3);
    const out = 120 + 40 * blocks.length;
    const usage = { input_tokens: 3, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: out, service_tier: 'standard', cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } };
    L.push({ type: 'api-request', sessionId: sid, timestamp: ts(), version: '2.1.333', querySource: 'repl_main_thread', shapeHash: 'a'.repeat(64), params: { model, max_tokens: 32000 }, keep: n, tail: [`h${n}`] });
    L.push({ type: 'api-request-blob', sessionId: sid, hash: `h${n}`, message: { role: 'user', content: 'x' } });
    const id = `msg_01R3${String(++n).padStart(6, '0')}`;
    for (const b of blocks) L.push(env({ type: 'assistant', requestId: `req_011R3${n}`, message: { id, type: 'message', role: 'assistant', model, content: [b], stop_reason: null, stop_sequence: null, usage } }));
    calls.push({ T, out, model });
    prev = T;
    const outTok = blocks.reduce((a, b) => a + 0.3 * JSON.stringify(b).length, 0) + 10;
    ctx += outTok;
    carry.push({ label: 'replies', tok: outTok });
  };
  for (const st of steps) {
    if (st.k === 'prompt') {
      const s = words(st.chars, 'p');
      L.push(env({ type: 'user', message: { role: 'user', content: s } }));
      ctx += 0.25 * s.length + 8;
      carry.push({ label: 'prompts', tok: 0.25 * s.length + 8 });
    } else if (st.k === 'pdf') {
      const docs = [];
      for (let i = 0; i < (st.count || 1); i++) docs.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjcK' } });
      L.push(env({ type: 'user', message: { role: 'user', content: [...docs, { type: 'text', text: 'the spec is attached' }] } }));
      const tok = st.pages * 2000 * (st.count || 1);
      ctx += tok;
      carry.push({ label: 'PDF', tok });
    } else if (st.k === 'model') {
      // /model: Claude Code prints the switch as local-command lines; the next request is on the new model
      L.push(env({ type: 'user', message: { role: 'user', content: `<local-command-stdout>Set model to ${st.model}</local-command-stdout>` } }));
      ctx += 12;
      carry.push({ label: 'reminders', tok: 12 });
      model = st.model;
      mult = st.mult;
    } else if (st.k === 'toolsearch') {
      const tid = `toolu_01R3ts${n + 1}`;
      call([{ type: 'tool_use', id: tid, name: 'ToolSearch', input: { query: st.query || 'github issues', max_results: st.names.length } }]);
      L.push(env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: st.names.map((i) => ({ type: 'tool_reference', tool_name: dtools[i].name })) }] }, toolUseResult: { matches: st.names.map((i) => dtools[i].name), query: st.query || 'github issues' } }));
      // the API expands each tool_reference into the tool's full definition at this point
      const { defer_loading, ...def } = dtools[0];
      void defer_loading;
      const tok = st.names.reduce((a, i) => a + 0.31 * JSON.stringify({ ...def, name: dtools[i].name, description: dtools[i].description }).length, 0) + 10;
      ctx += tok;
      carry.push({ label: 'loaded tools', tok });
    } else if (st.k === 'tool') {
      const tid = `toolu_01R3${n + 1}x`;
      call([{ type: 'thinking', thinking: words(300, 'th'), signature: 'sig' }, { type: 'tool_use', id: tid, name: st.name, input: st.input }]);
      const body = words(st.chars, st.label);
      L.push(env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: body }] }, toolUseResult: { stdout: 'x', stderr: '', interrupted: false } }));
      const tok = (st.dens ?? 0.27) * body.length + 8;
      ctx += tok;
      carry.push({ label: st.label, tok });
    } else if (st.k === 'compact') {
      L.push(env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', compactMetadata: { trigger: 'auto', preTokens: Math.round(ctx) } }));
      const sum = words(9000, 'summary');
      L.push(env({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: sum } }));
      ctx = fixedTrue + 0.26 * sum.length + 8;
      carry.length = 0;
      carry.push({ label: 'summary', tok: 0.26 * sum.length + 8 });
    } else if (st.k === 'end') {
      call([{ type: 'text', text: words(400, 'done') }]);
    }
  }
  L.push(env({ type: 'assistant', isApiErrorMessage: true, message: { id: 'err1', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'API Error' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }));
  const lines = L.map((x) => JSON.stringify(x));
  lines.push(JSON.stringify(env({ type: 'user', message: { role: 'user', content: 'half' } })).slice(0, 40));
  writeJsonl(file, lines, { trailing: false });
  return { file, truth, calls, total: calls.reduce((a, c) => a + c.T + c.out, 0) };
}

function steps({ n = 40, at = {} } = {}) {
  const out = [{ k: 'prompt', chars: 900 }];
  for (let i = 0; i < n; i++) {
    for (const s of at[i] || []) out.push(s);
    const m = i % 4;
    if (m === 0) out.push({ k: 'tool', name: 'Read', input: { file_path: `/w/app/src/f${i % 5}.ts` }, chars: 7000, dens: 0.31, label: `src/f${i % 5}.ts` });
    else if (m === 1) out.push({ k: 'tool', name: 'Bash', input: { command: 'npm test 2>&1', description: 'Run tests' }, chars: 9500, dens: 0.28, label: 'npm test' });
    else if (m === 2) out.push({ k: 'tool', name: 'Grep', input: { pattern: 'getOrder', output_mode: 'content' }, chars: 3000, dens: 0.27, label: 'Grep' });
    else out.push({ k: 'tool', name: 'Edit', input: { file_path: `/w/app/src/f${i % 5}.ts`, old_string: 'a', new_string: 'b' }, chars: 400, dens: 0.26, label: 'edit' });
  }
  out.push({ k: 'end' });
  return out;
}

function setup() {
  const base = tmp('bw-review3-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  return { home, cwd };
}

const hiddenOf = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
const sumExact = (L) => L.causes.reduce((a, c) => a + c.exact, 0);
const near = (a, b, tol) => Math.abs(a - b) <= tol;

/** Runs the CLI on the newest session and checks that totals and causes are exact. */
function exactThroughCli(home, cwd, total) {
  const r = run(['--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.totals.all, total, 'CLI total = independent sum of every response once');
  assert.equal(j.causes.reduce((a, c) => a + c.tokens, 0), total, 'causes add up to the total');
  return j;
}

// ================================================================ hidden-step finder: normal jumps

test('round3: a very large ordinary file Read (120k chars) mid-session is not called hidden content', async () => {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, steps: steps({ at: { 18: [{ k: 'tool', name: 'Read', input: { file_path: '/w/app/src/huge.ts' }, chars: 120000, dens: 0.31, label: 'huge' }] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.calibration.steps, 0, 'no hidden step');
  assert.ok(L.confidence.hiddenShare < 0.01, `hidden share ${L.confidence.hiddenShare}`);
  exactThroughCli(home, cwd, g.total);
});

test('round3: a big MCP JSON result (90k chars, denser than the session average) is not called hidden content', async () => {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, steps: steps({ at: { 22: [{ k: 'tool', name: 'mcp__github__search_issues', input: { q: 'is:open' }, chars: 90000, dens: 0.4, label: 'mcp json' }] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  assert.ok(L.confidence.hiddenShare < 0.01, `hidden share ${L.confidence.hiddenShare}`);
  exactThroughCli(home, cwd, g.total);
});

test('round3: several big tool results on consecutive requests are not called hidden content', async () => {
  const { home, cwd } = setup();
  const big = (i) => ({ k: 'tool', name: 'Bash', input: { command: `cat logs/${i}.log` }, chars: 40000, dens: 0.3, label: `log${i}` });
  const g = claudeGen({ home, cwd, steps: steps({ at: { 10: [big(1)], 11: [big(2)], 12: [big(3)], 13: [big(4)] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  assert.ok(L.confidence.hiddenShare < 0.01, `hidden share ${L.confidence.hiddenShare}`);
});

// Finding R3-M1 (fixed): a /model switch between tokenizers (Sonnet 4.6 -> Opus 4.7+) was a "hidden step".
// Fixed: requests are put in one tokenizer's units, at a ratio measured at the switch.
test('round3: a /model switch from Sonnet 4.6 to Opus 4.8 mid-session is not reported as content the transcript does not show',
  async () => {
    const { home, cwd } = setup();
    const g = claudeGen({ home, cwd, steps: steps({ at: { 20: [{ k: 'model', model: OPUS48, mult: 1.3 }] } }) });
    const L = attribute(await parseClaudeSession(g.file));
    const j = exactThroughCli(home, cwd, g.total); // totals stay exact
    void j;
    // nothing in this session is hidden: every token is visible content in a denser tokenizer
    assert.ok(L.confidence.hiddenShare < 0.05, `hidden ${Math.round(hiddenOf(L))} tokens = ${(100 * L.confidence.hiddenShare).toFixed(1)}% of input, steps=${L.calibration.steps}`);
  });

test('round3: opusplan-style switching (Opus 4.8 to plan, Sonnet 4.6 to execute) is not reported as hidden content',
  async () => {
    const { home, cwd } = setup();
    const at = {};
    for (let i = 4; i < 40; i += 8) {
      at[i] = [{ k: 'model', model: OPUS48, mult: 1.3 }];
      at[i + 4] = [{ k: 'model', model: SONNET46, mult: 1 }];
    }
    const g = claudeGen({ home, cwd, steps: steps({ at }) });
    const L = attribute(await parseClaudeSession(g.file));
    exactThroughCli(home, cwd, g.total);
    assert.ok(L.confidence.hiddenShare < 0.05, `hidden ${(100 * L.confidence.hiddenShare).toFixed(1)}% of input, steps=${L.calibration.steps}`);
  });

test('round3: a switch to a model with the same tokenizer (Opus 4.8 -> Opus 5.5) creates no hidden step', async () => {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, model: OPUS48, mult: 1.3, steps: steps({ at: { 20: [{ k: 'model', model: 'claude-opus-5-5', mult: 1.3 }] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.calibration.steps, 0);
  assert.ok(L.confidence.hiddenShare < 0.01);
});

// Finding R3-M2 (fixed): deferred MCP tools loaded by ToolSearch were charged as hidden content.
test('round3: MCP tools loaded on demand by tool search are charged to their MCP server, not to "content the transcript does not show"',
  async () => {
    const { home, cwd } = setup();
    const g = claudeGen({ home, cwd, deferred: 30, steps: steps({ at: { 8: [{ k: 'toolsearch', names: [0, 1, 2, 3, 4] }], 24: [{ k: 'toolsearch', names: [5, 6, 7], query: 'pull requests' }] } }) });
    const L = attribute(await parseClaudeSession(g.file));
    exactThroughCli(home, cwd, g.total);
    const gh = L.causes.filter((c) => c.cat === 'mcp_tools' || (c.label || '').includes('github') || c.label === 'Tool output: ToolSearch').reduce((a, c) => a + c.exact, 0);
    const hidden = hiddenOf(L);
    assert.ok(hidden < 0.1 * g.truth['loaded tools'], `hidden ${Math.round(hidden)} of ${Math.round(g.truth['loaded tools'])} loaded-tool tokens; github/ToolSearch causes ${Math.round(gh)}; steps=${L.calibration.steps}`);
  });

// ================================================================ PDFs: two, and at compaction edges

// Finding R3-M3 (fixed): only 25% (10 pages) to 66% (30 pages) of a mid-session PDF was found, and
// the rest stayed in the rate fit and landed on visible causes.
test('round3: a 10-page PDF mid-session: most of its tokens are found', async () => {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, steps: steps({ at: { 14: [{ k: 'pdf', pages: 10 }] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  const h = hiddenOf(L);
  assert.ok(h > 0.6 * g.truth.PDF, `hidden ${Math.round(h)} of the PDF's ${Math.round(g.truth.PDF)} (${(100 * h / g.truth.PDF).toFixed(0)}%)`);
});

test('round3: a mid-session PDF does not inflate the fitted rate or the visible causes (README: "left out of the rate fit")', async () => {
  const a = setup();
  const g0 = claudeGen({ ...a, steps: steps() });
  const L0 = attribute(await parseClaudeSession(g0.file));
  const b = setup();
  const g1 = claudeGen({ ...b, steps: steps({ at: { 14: [{ k: 'pdf', pages: 20 }] } }) });
  const L1 = attribute(await parseClaudeSession(g1.file));
  const npm = (L) => L.causes.filter((c) => /^Shell: npm test/.test(c.label)).reduce((x, c) => x + c.exact, 0);
  assert.ok(L1.calibration.k < 1.1 * L0.calibration.k, `k ${L0.calibration.k.toFixed(3)} without the PDF, ${L1.calibration.k.toFixed(3)} with it`);
  assert.ok(npm(L1) < 1.1 * npm(L0), `npm test ${Math.round(npm(L0))} without the PDF, ${Math.round(npm(L1))} with it (same visible content)`);
});

test('round3: a PDF attached on Opus 4.8 and followed by a switch to Sonnet 4.6 is still found', async () => {
  // the switch lowers the next request's input by ~23%, so the step fails the "still there on the
  // next request" check and the whole PDF is spread over visible content
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, model: OPUS48, mult: 1.3, steps: steps({ at: { 14: [{ k: 'pdf', pages: 20 }], 15: [{ k: 'model', model: SONNET46, mult: 1 }] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  assert.ok(hiddenOf(L) > 0.5 * g.truth.PDF, `hidden ${Math.round(hiddenOf(L))} of ${Math.round(g.truth.PDF)}, steps=${L.calibration.steps}`);
});

test('round3: two PDFs on consecutive requests are both found, totals exact', async () => {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, steps: steps({ at: { 14: [{ k: 'pdf', pages: 15 }], 15: [{ k: 'pdf', pages: 10 }] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.calibration.steps, 2);
  const h = hiddenOf(L);
  assert.ok(h > 0.6 * g.truth.PDF && h < g.truth.PDF, `hidden ${Math.round(h)} vs PDFs ${Math.round(g.truth.PDF)}`);
  exactThroughCli(home, cwd, g.total);
});

test('round3: two PDFs in one message are found as one step', async () => {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, steps: steps({ at: { 14: [{ k: 'pdf', pages: 12, count: 2 }] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.calibration.steps, 1);
  const h = hiddenOf(L);
  assert.ok(h > 0.6 * g.truth.PDF && h < g.truth.PDF, `hidden ${Math.round(h)} vs PDFs ${Math.round(g.truth.PDF)}`);
});

test('round3: a PDF on the last request before a compaction is found there and not carried past it', async () => {
  const { home, cwd } = setup();
  // PDF at request 20, compaction straight after the response to it
  const g = claudeGen({ home, cwd, steps: steps({ at: { 20: [{ k: 'pdf', pages: 20 }], 21: [{ k: 'compact' }] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  const seg1 = L.calls.findIndex((c) => c.segment === 1);
  assert.ok(seg1 > 0);
  assert.ok(L.calls[seg1 - 1].unexplained > 20000, `PDF request unexplained ${Math.round(L.calls[seg1 - 1].unexplained)}`);
  assert.ok(L.calls.slice(seg1).every((c) => c.unexplained < 1000), 'nothing hidden after the compaction');
  assert.ok(L.calls.slice(0, seg1 - 1).every((c) => c.unexplained < 1000), 'nothing hidden before the PDF');
  exactThroughCli(home, cwd, g.total);
});

test('round3: a PDF in the first message after a compaction is found', async () => {
  // the first request of a segment has no previous request to compare with, so no step check;
  // the 1.5x ratio check and the per-segment comparison have to catch it
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, steps: steps({ at: { 20: [{ k: 'compact' }, { k: 'pdf', pages: 20 }] } }) });
  const L = attribute(await parseClaudeSession(g.file));
  const h = hiddenOf(L);
  assert.ok(h > 0.5 * g.truth.PDF, `hidden ${Math.round(h)} vs PDF ${Math.round(g.truth.PDF)} (steps=${L.calibration.steps})`);
  const npm = L.causes.filter((c) => /^Shell: npm test/.test(c.label)).reduce((a, c) => a + c.exact, 0);
  assert.ok(npm < 1.2 * g.truth['npm test'], `npm test ${Math.round(npm)} vs true ${Math.round(g.truth['npm test'])}`);
});

test('round3: a PDF in the very first message of the session is caught (fixed-part cap), totals exact', async () => {
  const { home, cwd } = setup();
  const st = steps();
  st.splice(1, 0, { k: 'pdf', pages: 30 });
  const g = claudeGen({ home, cwd, steps: st });
  const L = attribute(await parseClaudeSession(g.file));
  assert.ok(hiddenOf(L) > 0.5 * g.truth.PDF, `hidden ${Math.round(hiddenOf(L))} vs ${Math.round(g.truth.PDF)}`);
  exactThroughCli(home, cwd, g.total);
});

// ================================================================ 1.5x cap and step continuity

function synth({ n = 30, at = 20, extra = 0, nextExtra = null, chars = 8000 }) {
  // n requests, each adding `chars` of shell output explained exactly at 0.25 tok/char; request
  // `at` reports `extra` more; request at+1 reports `nextExtra` more (default: the same), later
  // ones carry `extra`
  const s = newSession('claude', 'mem');
  let x = 0;
  for (let i = 0; i < n; i++) {
    pushItem(s, { cat: 'shell', group: 'c' + i, label: 'Shell: c' + i, chars });
    x += chars;
    const e = i < at ? 0 : i === at + 1 && nextExtra !== null ? nextExtra : extra;
    pushCall(s, { model: SONNET46, fresh: 0, read: 0, write5m: Math.round(0.25 * x + e), output: 10 });
  }
  return attribute(s);
}

test('round3: visible causes are continuous in the size of a jump (no cliff where the step check flips)', () => {
  // the persistence check ("still there on the next request, at least half of it") is a switch:
  // with the next request fixed, growing the jump past twice the next request's residual turns
  // the step off, and the hidden share of the earlier requests vanishes at once
  let last = null;
  let worst = 0, where = 0;
  for (let e = 0; e <= 60000; e += 250) {
    const L = synth({ extra: e, nextExtra: 12000 });
    const v = L.causes.filter((c) => c.cat === 'shell').reduce((a, c) => a + c.exact, 0);
    if (last !== null && Math.abs(v - last) > worst) {
      worst = Math.abs(v - last);
      where = e;
    }
    last = v;
  }
  // The extra applies to request 20 and to requests 22-29, so each 250-token change adds 2,250
  // tokens of input in all. Visible causes should move by about that much, not by a cliff (it was
  // 128k before the fix). The earlier bound of 2,000 was below the input change itself.
  const inputStep = 250 * 9;
  assert.ok(worst < 1.5 * inputStep, `largest jump ${Math.round(worst)} tokens at extra=${where}`);
});

test('round3: the 1.5x cap: visible causes never get less as one request reports more, across both paths and with a fixed part', () => {
  // a step changes the global fit (k), which can move every share by a fraction of a percent; that
  // is not a cliff. Anything over 0.5% would be.
  for (const chars of [200, 8000]) {
    let last = -Infinity;
    for (let e = 0; e <= 80000; e += 400) {
      const L = synth({ extra: e, chars, n: 25, at: 24 }); // last request only: ratio path or step without a next request
      const v = L.causes.find((c) => c.label === 'Shell: c0').exact;
      assert.ok(v >= last - 0.005 * Math.abs(last), `chars=${chars}: drop at extra=${e}: ${last} -> ${v}`);
      last = v;
    }
  }
});

test('round3: the hidden share is exact and causes add up when the cap and a step apply in the same request', () => {
  const L = synth({ extra: 50000, nextExtra: 50000 });
  assert.ok(near(sumExact(L), L.totals.all, 1e-6 * L.totals.all));
  assert.ok(L.calls.every((c) => c.scale <= 1.5 + 1e-12));
});

// ================================================================ compaction iterations

function oneLine(dir, lines) {
  return writeJsonl(join(dir, 's.jsonl'), lines);
}

test('round3: a compaction iteration repeated on every block line of one response counts once', async () => {
  const d = tmp('bw-review3-');
  const u = { input_tokens: 23000, output_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: [{ type: 'compaction', input_tokens: 180000, output_tokens: 3500 }, { type: 'message', input_tokens: 23000, output_tokens: 1000 }] };
  const a = (b) => ({ type: 'assistant', requestId: 'req_1', message: { id: 'm1', model: 'claude-opus-4-8', content: [b], usage: u } });
  const p = oneLine(d, [
    { type: 'user', message: { role: 'user', content: 'hi' } },
    a({ type: 'thinking', thinking: 'hmm', signature: 's' }), a({ type: 'text', text: 'ok' }), a({ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }),
  ]);
  const L = attribute(await parseClaudeSession(p));
  assert.equal(L.totals.all, 180000 + 3500 + 23000 + 1000);
  assert.equal(L.causes.find((c) => c.cat === 'server_compaction').tokens, 183500);
});

test('round3: compaction and advisor iterations in one response, both on top of executor iterations, exact', async () => {
  const d = tmp('bw-review3-');
  const u = {
    input_tokens: 30, output_tokens: 900, cache_creation_input_tokens: 5000, cache_read_input_tokens: 20000,
    iterations: [
      { type: 'compaction', input_tokens: 150000, output_tokens: 3000 },
      { type: 'message', input_tokens: 20, output_tokens: 400, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0 },
      { type: 'advisor_message', model: 'claude-opus-5-5', input_tokens: 26000, output_tokens: 1200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { type: 'message', input_tokens: 10, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 20000 },
    ],
  };
  const p = oneLine(d, [
    { type: 'user', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }], usage: u } },
  ]);
  const L = attribute(await parseClaudeSession(p));
  assert.equal(L.totals.all, 153000 + 27200 + 25930);
  assert.equal(L.calls.length, 2, 'two executor requests');
  assert.ok(near(sumExact(L), L.totals.all, 1e-6));
});

test('round3: a compaction iteration in a subagent transcript is counted in the subagent', async () => {
  const d = tmp('bw-review3-');
  const dir = join(d, 'projects', '-w-p');
  const sid = '44444444-0000-4000-8000-000000000001';
  writeJsonl(join(dir, `${sid}.jsonl`), [
    { type: 'user', sessionId: sid, message: { role: 'user', content: 'go' } },
    { type: 'assistant', sessionId: sid, message: { id: 'mm1', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 5 } } },
  ]);
  writeJsonl(join(dir, sid, 'subagents', 'agent-abc.jsonl'), [
    { type: 'user', isSidechain: true, sessionId: sid, agentId: 'abc', message: { role: 'user', content: 'dig' } },
    { type: 'assistant', isSidechain: true, sessionId: sid, agentId: 'abc', message: { id: 'sub1', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'k' }], usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: [{ type: 'compaction', input_tokens: 9000, output_tokens: 300 }] } } },
  ]);
  const L = attribute(await parseClaudeSession(join(dir, `${sid}.jsonl`)));
  assert.equal(L.totals.all, 1010 + 110 + 9300);
  assert.equal(L.subagents[0].totals.all, 9410);
});

// ================================================================ Codex: realistic rollout, exact totals

const cx = (type, payload, timestamp) => ({ timestamp, type, payload });
const iso = (base, sec) => new Date(base + sec * 1000).toISOString();
function tcInfo(last, total) {
  const u = (x) => ({ input_tokens: x.input, cached_input_tokens: x.cached, output_tokens: x.output, reasoning_output_tokens: x.reasoning, total_tokens: x.input + x.output });
  return { type: 'token_count', info: { total_token_usage: u(total), last_token_usage: u(last), model_context_window: 272000 }, rate_limits: { primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1764500000 }, secondary: null } };
}

/**
 * Codex rollout in the current shape (protocol.rs): session_meta with base_instructions, turn_context,
 * event_msg (task_started, user_message, agent_reasoning, agent_message, token_count repeated and
 * rate-limit-only with info null), response_items (message, reasoning with encrypted_content,
 * function_call exec_command + output, custom_tool_call apply_patch), and a compacted line.
 * Returns the lines and the sum of every response's usage once.
 */
function codexRollout({ id, cwd, base, responses = 30, compactAt = -1, meta = {}, startTotals = null, ownStart = 0, salt = 0 }) {
  const lines = [];
  let sec = ownStart;
  lines.push(cx('session_meta', { id, timestamp: iso(base, sec), cwd, originator: 'codex_cli_rs', cli_version: '0.131.0', instructions: null, base_instructions: { text: words(9000, 'codexsys') }, git: { branch: 'main' }, ...meta }, iso(base, sec)));
  const tot = startTotals ? { ...startTotals } : { input: 0, cached: 0, output: 0, reasoning: 0 };
  let sum = 0;
  let ctxTok = 4000;
  for (let r = 0; r < responses; r++) {
    if (r % 5 === 0) {
      sec += 20;
      lines.push(cx('turn_context', { cwd, approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' }, model: 'gpt-5.1-codex', effort: 'medium', summary: 'auto' }, iso(base, sec)));
      lines.push(cx('event_msg', { type: 'task_started', model_context_window: 272000 }, iso(base, sec)));
      lines.push(cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: words(300, 'ask' + r) }] }, iso(base, sec)));
      lines.push(cx('event_msg', { type: 'user_message', message: 'ask', images: [] }, iso(base, sec)));
      ctxTok += 90;
    }
    if (r === compactAt) {
      sec += 5;
      lines.push(cx('compacted', { message: words(6000, 'csum'), replacement_history: [] }, iso(base, sec)));
      ctxTok = 4000 + 1600;
    }
    sec += 2;
    // rate-limit-only token_count at the start of the response (same info as before, or null)
    lines.push(cx('event_msg', { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1764500000 } } }, iso(base, sec)));
    sec += 3;
    lines.push(cx('event_msg', { type: 'agent_reasoning', text: 'Planning the change' }, iso(base, sec)));
    lines.push(cx('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: words(400, 'rs' + r) }], content: null, encrypted_content: 'gAAAA' + 'x'.repeat(1200) }, iso(base, sec)));
    const cached = Math.max(0, ctxTok - 700);
    // salt makes a second rollout's responses differ from the first's: real responses never repeat
    // a thread's cumulative totals exactly, and identical totals would be deduped as one response
    const last = { input: ctxTok + salt, cached, output: 300 + (r % 7) * 20 + salt, reasoning: 120 };
    if (r % 3 === 2) {
      lines.push(cx('response_item', { type: 'custom_tool_call', name: 'apply_patch', input: `*** Begin Patch\n*** Update File: src/a${r}.rs\n${words(800, 'patch')}\n*** End Patch`, call_id: `call_${r}`, status: 'completed' }, iso(base, sec)));
    } else {
      lines.push(cx('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: r % 3 === 0 ? 'cargo test' : `sed -n 1,200p src/a${r}.rs`, workdir: cwd }), call_id: `call_${r}` }, iso(base, sec)));
    }
    tot.input += last.input;
    tot.cached += last.cached;
    tot.output += last.output;
    tot.reasoning += last.reasoning;
    sum += last.input + last.output;
    // the same count is re-emitted (Codex does this several times per response)
    lines.push(cx('event_msg', tcInfo(last, tot), iso(base, sec)));
    lines.push(cx('event_msg', tcInfo(last, tot), iso(base, sec + 0.01)));
    sec += 2;
    const outLen = r % 3 === 0 ? 6000 : 2500;
    lines.push(cx('response_item', r % 3 === 2 ? { type: 'custom_tool_call_output', call_id: `call_${r}`, output: JSON.stringify({ output: 'Success. Updated the following files:\nM src/a.rs\n', metadata: { exit_code: 0, duration_seconds: 0.1 } }) } : { type: 'function_call_output', call_id: `call_${r}`, output: words(outLen, 'out' + r) }, iso(base, sec)));
    ctxTok += 450 + Math.round(outLen * 0.28) + 60;
  }
  sec += 3;
  lines.push(cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }, iso(base, sec)));
  lines.push(cx('event_msg', { type: 'agent_message', message: 'Done.' }, iso(base, sec)));
  return { lines, sum, totals: tot, endSec: sec };
}

const BASE = Date.parse('2026-11-30T09:00:00Z');
const day = (home) => join(home, '.codex', 'sessions', '2026', '11', '30');

test('round3: a realistic current-format Codex rollout (repeats, rate-limit-only counts, compaction, apply_patch) has exact totals', () => {
  const { home, cwd } = setup();
  const id = '019ad111-0000-7000-8000-000000000001';
  const r = codexRollout({ id, cwd, base: BASE, responses: 60, compactAt: 35 });
  writeJsonl(join(day(home), `rollout-2026-11-30T09-00-00-${id}.jsonl`), r.lines);
  const out = run(['--agent', 'codex', '--json'], { home, cwd });
  assert.equal(out.code, 0, out.err);
  const j = JSON.parse(out.out);
  assert.equal(j.totals.all, r.sum);
  assert.equal(j.requests, 60);
  assert.equal(j.causes.reduce((a, c) => a + c.tokens, 0), r.sum);
});

/** A sub-agent or fork rollout: replay of the parent's lines, then its own work. */
function childRollout({ id, cwd, parent, metaAtSec, meta, restamp, own, ownGapSec = 6, startTotals = null, salt = 7 }) {
  const lines = [cx('session_meta', { id, timestamp: iso(BASE, metaAtSec), cwd, originator: 'codex_cli_rs', cli_version: '0.131.0', base_instructions: { text: words(9000, 'codexsys') }, ...meta }, iso(BASE, metaAtSec))];
  // replay: the parent's lines after its session_meta, either with their original timestamps or
  // re-stamped as a burst right after the child's session_meta
  parent.lines.slice(1).forEach((l, i) => lines.push({ ...l, timestamp: restamp ? iso(BASE, metaAtSec + 0.001 * (i + 1)) : l.timestamp }));
  const o = codexRollout({ id, cwd, base: BASE, responses: own, startTotals, ownStart: 0, salt });
  // shift the child's own work to start ownGapSec after the replay's last line
  const lastReplay = restamp ? metaAtSec + 0.001 * parent.lines.length : metaAtSec;
  const shift = lastReplay + ownGapSec;
  for (const l of o.lines.slice(1)) lines.push({ ...l, timestamp: new Date(Date.parse(l.timestamp) + shift * 1000 - 20000).toISOString() });
  return { lines, sum: o.sum };
}

test('round3: Codex --days counts a parent, a re-stamped sub-agent and an original-timestamp fork that does real work, each once', () => {
  const { home, cwd } = setup();
  const pid = '019ad222-0000-7000-8000-00000000000a';
  const p = codexRollout({ id: pid, cwd, base: BASE, responses: 20 });
  writeJsonl(join(day(home), `rollout-2026-11-30T09-00-00-${pid}.jsonl`), p.lines);
  const sub = childRollout({ id: '019ad222-0000-7000-8000-00000000000b', cwd, parent: p, metaAtSec: p.endSec + 30, restamp: true, own: 6, meta: { source: { subagent: { thread_spawn: { parent_thread_id: pid, depth: 1, agent_role: 'worker' } } } } });
  writeJsonl(join(day(home), 'rollout-2026-11-30T09-30-00-019ad222-0000-7000-8000-00000000000b.jsonl'), sub.lines);
  // the fork keeps cumulative totals from the parent (Codex rebuilds them from the replayed history)
  const fork = childRollout({ id: '019ad222-0000-7000-8000-00000000000c', cwd, parent: p, metaAtSec: p.endSec + 600, restamp: false, own: 8, meta: { forked_from_id: pid }, startTotals: p.totals });
  writeJsonl(join(day(home), 'rollout-2026-11-30T09-40-00-019ad222-0000-7000-8000-00000000000c.jsonl'), fork.lines);
  const r = run(['--days', '1', '--agent', 'codex', '--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).totals.all, p.sum + sub.sum + fork.sum);
});

test('round3: a parent opened on its own folds in the re-stamped sub-agent, counting only the child\'s own work', () => {
  const { home, cwd } = setup();
  const pid = '019ad333-0000-7000-8000-00000000000a';
  const p = codexRollout({ id: pid, cwd, base: BASE, responses: 12 });
  const pf = writeJsonl(join(day(home), `rollout-2026-11-30T09-00-00-${pid}.jsonl`), p.lines);
  const sub = childRollout({ id: '019ad333-0000-7000-8000-00000000000b', cwd, parent: p, metaAtSec: p.endSec + 30, restamp: true, own: 5, meta: { source: { subagent: { thread_spawn: { parent_thread_id: pid, agent_role: 'explorer' } } } } });
  const sf = writeJsonl(join(day(home), 'rollout-2026-11-30T09-30-00-019ad333-0000-7000-8000-00000000000b.jsonl'), sub.lines);
  const now = Date.now() / 1000;
  utimesSync(sf, now, now);
  utimesSync(pf, now - 5, now - 5);
  const j = JSON.parse(run(['--agent', 'codex', '--json'], { home, cwd }).out);
  assert.equal(j.id, pid);
  assert.equal(j.totals.all, p.sum + sub.sum);
  assert.equal(j.subagents[0].tokens, sub.sum);
});

test('round3: a fork opened on its own (--session) skips a replay that keeps the parent\'s original, spaced-out timestamps', async () => {
  // kills a mutation found in round 3: without the "stamped before session_meta" rule, the burst
  // rule alone ends the replay at the first gap over a second, and the parent's usage leaks in
  const { home, cwd } = setup();
  const pid = '019ad888-0000-7000-8000-00000000000a';
  const p = codexRollout({ id: pid, cwd, base: BASE, responses: 8 });
  const fork = childRollout({ id: '019ad888-0000-7000-8000-00000000000f', cwd, parent: p, metaAtSec: p.endSec + 120, restamp: false, own: 4, meta: { forked_from_id: pid }, startTotals: p.totals });
  const f = writeJsonl(join(day(home), 'rollout-2026-11-30T09-20-00-019ad888-0000-7000-8000-00000000000f.jsonl'), fork.lines);
  const L = attribute(await parseCodexSession(f));
  assert.equal(L.totals.all, fork.sum);
  const r = run(['--agent', 'codex', '--session', f, '--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).totals.all, fork.sum);
});

// Finding R3-L: the one-second burst rule swallows a sub-agent's first real response if it is quick.
// Not fixed: with the parent's totals continued and no parent file to compare with, nothing but the
// timestamp tells this response from the replay. Stated in the README's Limits.
test('round3: a sub-agent whose first real response lands within a second of its re-stamped replay keeps that usage',
  { todo: 'R3-L1: documented limit (README Limits, Codex sub-agents and forks)' },
  async () => {
    const { home, cwd } = setup();
    const pid = '019ad444-0000-7000-8000-00000000000a';
    const p = codexRollout({ id: pid, cwd, base: BASE, responses: 4 });
    const cid = '019ad444-0000-7000-8000-00000000000b';
    const m = p.endSec + 30;
    const lines = [cx('session_meta', { id: cid, timestamp: iso(BASE, m), cwd, source: { subagent: { thread_spawn: { parent_thread_id: pid } } } }, iso(BASE, m))];
    p.lines.slice(1).forEach((l, i) => lines.push({ ...l, timestamp: iso(BASE, m + 0.001 * (i + 1)) }));
    // the child's own turn starts at once (spawned with a task) and a short first answer comes back fast
    let t = m + 0.1;
    lines.push(cx('turn_context', { cwd, model: 'gpt-5.1-codex-mini' }, iso(BASE, t)));
    lines.push(cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list the crates' }] }, iso(BASE, t)));
    t += 0.8;
    lines.push(cx('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls crates"}', call_id: 'c1' }, iso(BASE, t)));
    const own = { input: 9000, cached: 8000, output: 40, reasoning: 0 };
    const tot = { input: p.totals.input + own.input, cached: p.totals.cached + own.cached, output: p.totals.output + own.output, reasoning: p.totals.reasoning };
    lines.push(cx('event_msg', tcInfo(own, tot), iso(BASE, t + 0.01)));
    lines.push(cx('response_item', { type: 'function_call_output', call_id: 'c1', output: 'a\nb\nc' }, iso(BASE, t + 0.2)));
    const file = writeJsonl(join(day(home), `rollout-2026-11-30T09-30-00-${cid}.jsonl`), lines);
    const s = await parseCodexSession(file);
    const L = attribute(s);
    assert.equal(L.totals.all, own.input + own.output, `own usage counted: got ${L.totals.all}`);
  });

// Fixed: a cumulative total below the highest replayed one is the child's own usage.
test('round3: a sub-agent whose clock stepped back below its session_meta time keeps its own usage',
  async () => {
    const { home, cwd } = setup();
    const pid = '019ad555-0000-7000-8000-00000000000a';
    const p = codexRollout({ id: pid, cwd, base: BASE, responses: 4 });
    const cid = '019ad555-0000-7000-8000-00000000000b';
    const m = p.endSec + 30;
    const lines = [cx('session_meta', { id: cid, timestamp: iso(BASE, m), cwd, source: { subagent: { thread_spawn: { parent_thread_id: pid } } } }, iso(BASE, m))];
    p.lines.slice(1).forEach((l) => lines.push(l)); // original timestamps
    // NTP stepped the clock back 4 s right after the spawn; the child's first 2 responses are stamped before m
    const own = [{ input: 5000, cached: 0, output: 100, reasoning: 0 }, { input: 6000, cached: 5000, output: 100, reasoning: 0 }, { input: 7000, cached: 6000, output: 100, reasoning: 0 }];
    const tot = { input: 0, cached: 0, output: 0, reasoning: 0 };
    own.forEach((u, i) => {
      for (const k of Object.keys(tot)) tot[k] += u[k];
      lines.push(cx('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: `k${i}` }, iso(BASE, m - 4 + 1.5 * i)));
      lines.push(cx('event_msg', tcInfo(u, { ...tot }), iso(BASE, m - 4 + 1.5 * i + 0.01)));
    });
    const file = writeJsonl(join(day(home), `rollout-2026-11-30T09-30-00-${cid}.jsonl`), lines);
    const L = attribute(await parseCodexSession(file));
    assert.equal(L.totals.all, 5100 + 6100 + 7100, `got ${L.totals.all}`);
  });

test('round3: a fork that continues the parent\'s cumulative totals and a parent that continues too are both counted in --days', () => {
  const { home, cwd } = setup();
  const pid = '019ad666-0000-7000-8000-00000000000a';
  const fid = '019ad666-0000-7000-8000-00000000000f';
  const p1 = codexRollout({ id: pid, cwd, base: BASE, responses: 10 });
  // parent goes on after the fork point with more responses
  const p2 = codexRollout({ id: pid, cwd, base: BASE, responses: 6, startTotals: p1.totals, ownStart: p1.endSec + 900, salt: 3 });
  writeJsonl(join(day(home), `rollout-2026-11-30T09-00-00-${pid}.jsonl`), [...p1.lines, ...p2.lines.slice(1)]);
  const fork = childRollout({ id: fid, cwd, parent: p1, metaAtSec: p1.endSec + 60, restamp: true, own: 6, meta: { forked_from_id: pid }, startTotals: p1.totals });
  writeJsonl(join(day(home), `rollout-2026-11-30T09-20-00-${fid}.jsonl`), fork.lines);
  const r = run(['--days', '1', '--agent', 'codex', '--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).totals.all, p1.sum + p2.sum + fork.sum);
});

test('round3: Codex token_usage_record rollouts: a re-stamped child replay is skipped and its own records count, exact in --days', () => {
  const { home, cwd } = setup();
  const pid = '019ad777-0000-7000-8000-00000000000a';
  const rec = (rid, input, cached, output, t) => cx('token_usage_record', { response_id: rid, model: 'gpt-5.1-codex', usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output } }, t);
  const parent = [cx('session_meta', { id: pid, cwd, timestamp: iso(BASE, 0) }, iso(BASE, 0))];
  let sum = 0;
  for (let i = 0; i < 6; i++) {
    parent.push(cx('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: `p${i}` }, iso(BASE, 5 + 5 * i)));
    parent.push(rec(`resp_p${i}`, 3000 + 500 * i, 2500 + 500 * i, 80, iso(BASE, 5 + 5 * i)));
    sum += 3080 + 500 * i;
  }
  writeJsonl(join(day(home), `rollout-2026-11-30T09-00-00-${pid}.jsonl`), parent);
  const cid = '019ad777-0000-7000-8000-00000000000b';
  const child = [cx('session_meta', { id: cid, cwd, timestamp: iso(BASE, 100), parent_thread_id: pid }, iso(BASE, 100))];
  parent.slice(1).forEach((l, i) => child.push({ ...l, timestamp: iso(BASE, 100 + 0.002 * (i + 1)) }));
  for (let i = 0; i < 3; i++) {
    child.push(cx('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"pwd"}', call_id: `c${i}` }, iso(BASE, 110 + 4 * i)));
    child.push(rec(`resp_c${i}`, 7000, 6000, 50, iso(BASE, 110 + 4 * i)));
    sum += 7050;
  }
  writeJsonl(join(day(home), `rollout-2026-11-30T09-01-40-${cid}.jsonl`), child);
  const r = run(['--days', '1', '--agent', 'codex', '--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).totals.all, sum);
});
