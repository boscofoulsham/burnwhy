// Independent review, round 2: new variants of the round-1 findings, realistic transcripts,
// Codex sub-agent rollouts and scale. The tests that reproduced open findings in
// burnwhy.review2.md (R2-M1, R2-M2, R2-L1, R2-L2) were marked { todo }; the findings are fixed and
// the tests now run as ordinary tests.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, utimesSync, rmSync } from 'node:fs';
import { parseClaudeSession, encodeProjectDir } from '../../src/claude.js';
import { attribute } from '../../src/attribute.js';
import { loadPrices } from '../../src/prices.js';
import { tmp as makeTmp, writeJsonl, writeBig, run } from './helpers.js';

// every temp folder this file makes is removed at the end (the 150k-request test writes ~150 MB)
const made = [];
const tmp = (prefix) => {
  const d = makeTmp(prefix);
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// A transcript generator in the Claude Code 2.1.33x shape (see src/claude.js for the field
// sources; checked here against the strings in the shipped 2.1.333 bundle: api-request-shape,
// api-request {querySource, shapeHash, params, keep, tail}, api-request-blob {hash, message}).
// Unlike the builder's fixtures, the "true" token cost of each piece of content uses its own
// density (code, logs, JSON, prose differ), plus a per-block overhead, so the reported usage does
// NOT follow burnwhy's own linear model. That is what real usage looks like.
// ---------------------------------------------------------------------------------------------

function words(n, seed) {
  const w = ['const', 'return', 'order', 'await', 'expect(', ')', '{', '}', 'src/routes/x.ts', 'PASS', 'invoice', seed];
  let s = '';
  let i = 0;
  while (s.length < n) s += w[(i++ * 7 + seed.length) % w.length] + (i % 9 ? ' ' : '\n');
  return s.slice(0, n);
}

/**
 * @param {object} o
 *   steps: [{k:'prompt', chars}, {k:'tool', name, input, chars, dens, label}, {k:'pdf', pages},
 *           {k:'compact'}, {k:'end'}, {k:'advisor'}]
 */
function claudeSession({ home, cwd, sid = '5e0f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5b', steps, withShape = true, model = 'claude-sonnet-4-6', oneHour = true, extraSub = null, t0 = Date.parse('2026-11-30T10:00:00Z') }) {
  const dir = join(home, '.claude', 'projects', encodeProjectDir(cwd));
  const file = join(dir, `${sid}.jsonl`);
  const L = [];
  let t = t0;
  let parent = null;
  let un = 0;
  const ts = () => new Date((t += 3000)).toISOString();
  const env = (o, side = {}) => {
    const uuid = `${sid.slice(0, 8)}-${String(++un).padStart(4, '0')}-4000-8000-000000000000`;
    const line = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.333', gitBranch: 'main', uuid, timestamp: ts(), ...side, ...o };
    parent = uuid;
    return line;
  };
  // fixed part: system prompt + ~45 tool definitions, two of them from an MCP server
  const sys = words(11000, 'sys');
  const tools = [];
  for (let i = 0; i < 45; i++) tools.push({ name: i < 2 ? `mcp__linear__t${i}` : `Tool${i}`, description: words(700, 'd' + i), input_schema: { type: 'object', properties: { a: { type: 'string', description: words(180, 'p') } } } });
  const fixedTrue = 0.27 * sys.length + 0.31 * tools.reduce((n, x) => n + JSON.stringify(x).length, 0) + 300; // +300: API tool-use system prompt overhead
  L.push({ type: 'permission-mode', permissionMode: 'default', sessionId: sid });
  L.push({ type: 'file-history-snapshot', messageId: 'fh1', snapshot: { messageId: 'fh1', trackedFileBackups: {}, timestamp: ts() }, isSnapshotUpdate: false });
  if (withShape) L.push({ type: 'api-request-shape', sessionId: sid, shapeHash: 'f'.repeat(64), timestamp: ts(), version: '2.1.333', shape: { system: [{ type: 'text', text: sys }], tools } });
  L.push(env({ type: 'attachment', attachment: { type: 'skill_listing', rendered: [{ content: words(2400, 'skills') }] } }));
  L.push(env({ type: 'attachment', attachment: { type: 'nested_memory', path: `${cwd}/CLAUDE.md`, rendered: [{ content: words(5200, 'claudemd') }] } }));
  let ctx = fixedTrue + 0.26 * (2400 + 5200) + 16;
  const truth = {};
  const carry = [];
  const calls = [];
  let prev = 0;
  let n = 0;
  let lastCall = t;
  const call = (blocks, { advisor = false } = {}) => {
    const T = Math.round(ctx);
    for (const c of carry) truth[c.label] = (truth[c.label] || 0) + c.tok;
    const idle = t - lastCall > 300000 && !oneHour;
    const read = idle ? 0 : Math.max(0, Math.min(prev, T - 3));
    const write = Math.max(0, T - read - 3);
    const out = 120 + 40 * blocks.length;
    const usage = {
      input_tokens: 3, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: out,
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 }, service_tier: 'standard',
      cache_creation: oneHour ? { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } : { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: write },
    };
    let adv = 0;
    if (advisor) {
      // executor iteration 1, advisor sub-inference, executor iteration 2 (advisor-tool docs)
      const a = { type: 'advisor_message', model: 'claude-opus-5-5', input_tokens: T + 600, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1500 };
      usage.iterations = [
        { type: 'message', input_tokens: 2, cache_creation_input_tokens: Math.floor(write / 2), cache_read_input_tokens: read, output_tokens: 60, cache_creation: { ephemeral_1h_input_tokens: oneHour ? Math.floor(write / 2) : 0, ephemeral_5m_input_tokens: oneHour ? 0 : Math.floor(write / 2) } },
        a,
        { type: 'message', input_tokens: 1, cache_creation_input_tokens: write - Math.floor(write / 2), cache_read_input_tokens: 0, output_tokens: out - 60, cache_creation: { ephemeral_1h_input_tokens: oneHour ? write - Math.floor(write / 2) : 0, ephemeral_5m_input_tokens: oneHour ? 0 : write - Math.floor(write / 2) } },
      ];
      adv = a.input_tokens + a.output_tokens;
    }
    if (withShape) L.push({ type: 'api-request', sessionId: sid, id: `areq${n}`, timestamp: ts(), version: '2.1.333', querySource: 'repl_main_thread', shapeHash: 'f'.repeat(64), params: { model, max_tokens: 32000 }, keep: n, tail: [`h${n}`] });
    if (withShape) L.push({ type: 'api-request-blob', sessionId: sid, hash: `h${n}`, message: { role: 'user', content: 'x' } });
    const id = `msg_01R2${String(++n).padStart(6, '0')}`;
    for (const b of blocks) L.push(env({ type: 'assistant', requestId: `req_011R2${n}`, message: { id, type: 'message', role: 'assistant', model, content: [b], stop_reason: null, stop_sequence: null, usage } }));
    calls.push({ T, read, write, fresh: 3, out, adv });
    prev = T;
    lastCall = t;
    const outTok = blocks.reduce((a, b) => a + 0.3 * JSON.stringify(b).length, 0) + 10;
    ctx += outTok;
    carry.push({ label: 'replies', tok: outTok });
  };
  let sub = null;
  for (const st of steps) {
    if (st.k === 'prompt') {
      const s = words(st.chars, 'p');
      L.push(env({ type: 'user', message: { role: 'user', content: s } }));
      const tok = 0.25 * s.length + 8;
      ctx += tok;
      carry.push({ label: 'prompts', tok });
    } else if (st.k === 'pdf') {
      L.push(env({ type: 'user', message: { role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjcK' } }, { type: 'text', text: 'the spec is attached' }] } }));
      const tok = st.pages * 2000; // vision/PDF docs: ~1,500-3,000 tokens per page
      ctx += tok;
      carry.push({ label: 'PDF', tok });
    } else if (st.k === 'tool') {
      const tid = `toolu_01R2${n + 1}x`;
      call([{ type: 'thinking', thinking: words(300, 'th'), signature: 'sig' }, { type: 'tool_use', id: tid, name: st.name, input: st.input }], { advisor: !!st.advisor });
      const body = words(st.chars, st.label);
      L.push(env({ type: 'progress', data: { type: 'bash_progress', output: 'running' }, toolUseID: tid, parentToolUseID: tid }));
      const extra = st.name === 'Agent' ? { toolUseResult: { agentId: 'a1b2c3d4e5f6', status: 'completed', totalTokens: 1 } } : { toolUseResult: { stdout: 'x', stderr: '', interrupted: false } };
      L.push(env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: body }] }, ...extra }));
      const tok = (st.dens ?? 0.27) * body.length + 8;
      ctx += tok;
      carry.push({ label: st.label, tok });
      if (st.name === 'Agent') sub = st;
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
  // a local API-error stub (never billed) and a crash-truncated last line
  L.push(env({ type: 'assistant', isApiErrorMessage: true, message: { id: 'err1', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'API Error' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }));
  const lines = L.map((x) => JSON.stringify(x));
  lines.push(JSON.stringify(env({ type: 'user', message: { role: 'user', content: 'half' } })).slice(0, 40));
  writeJsonl(file, lines, { trailing: false });
  // subagent transcript in <session>/subagents/, its own shape and usage
  let subTotal = 0;
  if (sub) {
    const sl = [];
    sl.push({ type: 'api-request-shape', sessionId: sid, agentId: 'a1b2c3d4e5f6', shapeHash: 'e'.repeat(64), timestamp: ts(), version: '2.1.333', shape: { system: [{ type: 'text', text: words(4000, 'subsys') }], tools: tools.slice(0, 10) } });
    let p = 0;
    for (let i = 0; i < 8; i++) {
      const T = 9000 + i * 2500;
      const u = { input_tokens: 3, cache_creation_input_tokens: T - p - 3, cache_read_input_tokens: p, output_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: T - p - 3, ephemeral_1h_input_tokens: 0 } };
      subTotal += T + 200;
      p = T;
      sl.push({ type: 'api-request', sessionId: sid, agentId: 'a1b2c3d4e5f6', shapeHash: 'e'.repeat(64), timestamp: ts() });
      sl.push({ type: 'assistant', isSidechain: true, agentId: 'a1b2c3d4e5f6', sessionId: sid, cwd, uuid: `sub-${i}`, timestamp: ts(), message: { id: `msg_01SUB${i}`, model: 'claude-haiku-4-5-20251001', role: 'assistant', content: [{ type: 'tool_use', id: `toolu_sub${i}`, name: 'Grep', input: { pattern: 'getOrder' } }], usage: u } });
      sl.push({ type: 'user', isSidechain: true, agentId: 'a1b2c3d4e5f6', sessionId: sid, cwd, uuid: `subr-${i}`, timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_sub${i}`, content: words(9000, 'grep' + i) }] } });
    }
    writeJsonl(join(dir, sid, 'subagents', 'agent-a1b2c3d4e5f6.jsonl'), sl);
  }
  if (extraSub) extraSub(dir, sid);
  const mainTotal = calls.reduce((a, c) => a + c.T + c.out + c.adv, 0);
  return { file, truth, calls, total: mainTotal + subTotal, subTotal };
}

function standardSteps({ n = 32, pdfAt = -1, pdfPages = 20, compactAt = -1, advisorAt = -1, agentAt = -1 } = {}) {
  const out = [{ k: 'prompt', chars: 900 }];
  for (let i = 0; i < n; i++) {
    if (i === pdfAt) out.push({ k: 'pdf', pages: pdfPages });
    if (i === compactAt) out.push({ k: 'compact' });
    if (i === agentAt) {
      out.push({ k: 'tool', name: 'Agent', input: { description: 'Find callers', prompt: 'find callers of getOrder', subagent_type: 'Explore' }, chars: 2500, dens: 0.26, label: 'report' });
      continue;
    }
    const m = i % 4;
    if (m === 0) out.push({ k: 'tool', name: 'Read', input: { file_path: `/w/app/src/f${i % 5}.ts` }, chars: 7000, dens: 0.31, label: `src/f${i % 5}.ts`, advisor: i === advisorAt });
    else if (m === 1) out.push({ k: 'tool', name: 'Bash', input: { command: 'npm test 2>&1', description: 'Run tests' }, chars: 9500, dens: 0.28, label: 'npm test', advisor: i === advisorAt });
    else if (m === 2) out.push({ k: 'tool', name: 'Grep', input: { pattern: 'getOrder', output_mode: 'content' }, chars: 3000, dens: 0.27, label: 'Grep', advisor: i === advisorAt });
    else out.push({ k: 'tool', name: 'Edit', input: { file_path: `/w/app/src/f${i % 5}.ts`, old_string: 'a', new_string: 'b' }, chars: 400, dens: 0.26, label: 'edit', advisor: i === advisorAt });
  }
  out.push({ k: 'end' });
  return out;
}

function setup() {
  const base = tmp('bw-review2-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  return { home, cwd };
}

const sumExact = (L) => L.causes.reduce((a, c) => a + c.exact, 0);
const causeTokens = (j, re) => j.causes.filter((c) => re.test(c.label)).reduce((a, c) => a + c.tokens, 0);

// ---------------------------------------------------------------- realistic transcripts

test('round2: realistic 2.1.333 transcript (shape, blobs, 1h cache, advisor, subagent file, compaction, error stub, cut line) has exact totals through the CLI', () => {
  const { home, cwd } = setup();
  const g = claudeSession({ home, cwd, steps: standardSteps({ compactAt: 20, advisorAt: 9, agentAt: 6 }) });
  const r = run(['--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.totals.all, g.total, 'totals = independent sum of every response once, advisor iterations included');
  assert.equal(j.causes.reduce((a, c) => a + c.tokens, 0), g.total, 'causes add up to the total');
  for (const k of ['cacheRead', 'cacheWrite', 'uncachedInput', 'output']) {
    const want = { cacheRead: j.totals.read, cacheWrite: j.totals.write, uncachedInput: j.totals.fresh, output: j.totals.output }[k];
    assert.ok(Math.abs(j.causes.reduce((a, c) => a + c[k], 0) - want) <= j.causes.length, `${k}`);
  }
  assert.equal(j.subagents.length, 1);
  assert.equal(j.subagents[0].tokens, g.subTotal);
  assert.equal(j.subagents[0].description, 'Find callers');
  assert.equal(j.compactions, 1);
  const adv = j.causes.find((c) => c.cat === 'advisor');
  assert.ok(adv, 'advisor cause present');
  // the cut last line is the only bad line; the error stub is not a request
  assert.ok(!j.models.includes('<synthetic>'));
});

test('round2: per-cause split is plausible on a realistic session (within 15% of the true carried tokens, no hidden content invented)', async () => {
  const { home, cwd } = setup();
  const g = claudeSession({ home, cwd, steps: standardSteps() });
  const L = attribute(await parseClaudeSession(g.file));
  assert.ok(Math.abs(sumExact(L) - L.totals.all) < 1e-6 * L.totals.all);
  const near = (label, re) => {
    const got = L.causes.filter((c) => re.test(c.label)).reduce((a, c) => a + c.exact, 0);
    const want = g.truth[label];
    assert.ok(Math.abs(got - want) / want < 0.15, `${label}: got ${Math.round(got)} want ${Math.round(want)}`);
  };
  near('npm test', /^Shell: npm test/);
  near('Grep', /^Search results: Grep/);
  near('src/f0.ts', /^Read \/w\/app\/src\/f0\.ts$/);
  assert.ok(L.confidence.hiddenShare < 0.02, `hidden ${L.confidence.hiddenShare}`);
});

test('round2: content that is visible but denser than average is not moved into the "transcript does not show" cause', async () => {
  // a minified bundle read mid-session tokenizes at ~2.5x the session average
  const { home, cwd } = setup();
  const steps = standardSteps();
  steps.splice(12, 0, { k: 'tool', name: 'Read', input: { file_path: '/w/app/dist/bundle.min.js' }, chars: 60000, dens: 0.75, label: 'bundle' });
  const g = claudeSession({ home, cwd, steps });
  const L = attribute(await parseClaudeSession(g.file));
  assert.ok(L.confidence.hiddenShare < 0.05, `hidden ${L.confidence.hiddenShare}`);
});

// Finding R2-M1: a PDF attached mid-session is silently spread over visible causes.
test('round2: a 20-page PDF attached mid-session is reported as content the transcript does not show',
  async () => {
    const { home, cwd } = setup();
    const g = claudeSession({ home, cwd, steps: standardSteps({ pdfAt: 16 }) });
    const L = attribute(await parseClaudeSession(g.file));
    const pdfTruth = g.truth.PDF;
    const hidden = L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
    // README: "When the transcript can't explain part of a request (a PDF, say), those tokens get
    // their own cause and a low-confidence note instead of being blamed on whatever was visible."
    assert.ok(hidden > 0.5 * pdfTruth, `hidden ${Math.round(hidden)} of the PDF's ${Math.round(pdfTruth)}`);
    assert.ok(L.confidence.hiddenShare >= 0.05, 'low-confidence note would be printed');
    const npm = L.causes.filter((c) => /^Shell: npm test/.test(c.label)).reduce((a, c) => a + c.exact, 0);
    assert.ok(npm < 1.2 * g.truth['npm test'], `npm test inflated: ${Math.round(npm)} vs true ${Math.round(g.truth['npm test'])}`);
  });

test('round2: a PDF mid-session no longer inflates the fitted rate (k stays at the content\'s 0.25-0.35 tokens/char)', async () => {
  // R2-M1's symptom was k ~0.43 (the footer claimed ~2.3 chars/token) with no hidden content
  const { home, cwd } = setup();
  const g = claudeSession({ home, cwd, steps: standardSteps({ pdfAt: 16 }) });
  const L = attribute(await parseClaudeSession(g.file));
  assert.ok(L.calibration.k > 0.25 && L.calibration.k < 0.35, `k=${L.calibration.k}`);
  assert.equal(L.calibration.steps, 1);
  assert.ok(L.confidence.hiddenShare >= 0.05);
  // the PDF tokens are charged on every request that carried it, and on no request before it
  const pdfReq = L.calls.findIndex((c) => c.unexplained > 20000);
  assert.ok(pdfReq > 10, `first request with the PDF: ${pdfReq}`);
  assert.ok(L.calls.slice(0, pdfReq).every((c) => c.unexplained < 1000));
  assert.ok(L.calls.slice(pdfReq).every((c) => c.unexplained > 30000));
});

test('round2: hidden content stops being charged after a compaction, and two PDFs are both found', async () => {
  const { home, cwd } = setup();
  const steps = standardSteps({ n: 40, pdfAt: 8, compactAt: 20 });
  steps.splice(steps.findIndex((x) => x.k === 'compact') + 8, 0, { k: 'pdf', pages: 12 });
  const g = claudeSession({ home, cwd, steps });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.calibration.steps, 2);
  const hidden = L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
  // most of the PDFs' tokens; the rest is their ~1.6k-token visible block each, plus each step's
  // bar (the part that cannot be told apart from dense visible content), spread over visible causes
  assert.ok(hidden > 0.6 * g.truth.PDF && hidden < g.truth.PDF, `hidden ${Math.round(hidden)} vs PDFs ${Math.round(g.truth.PDF)}`);
  // right after the compaction nothing is hidden (the first PDF left with the old history)
  const seg1 = L.calls.findIndex((c) => c.segment === 1);
  assert.ok(L.calls[seg1].unexplained < 1000 && L.calls[seg1 + 1].unexplained < 1000);
  assert.ok(Math.abs(sumExact(L) - L.totals.all) < 1e-6 * L.totals.all);
});

test('round2: a one-off dip in reported input does not create hidden content on the next request', async () => {
  const { newSession, pushItem, pushCall } = await import('../../src/session.js');
  const s = newSession('claude', 'mem');
  let x = 0;
  for (let i = 0; i < 30; i++) {
    pushItem(s, { cat: 'shell', group: 'c' + i, label: 'Shell: c' + i, chars: 4000 });
    x += 4000;
    // request 15 reports far less than its context (a side request), then things go back to normal
    pushCall(s, { model: 'claude-sonnet-4-6', fresh: 0, read: 0, write5m: Math.round(0.25 * x * (i === 15 ? 0.2 : 1)), output: 10 });
  }
  const L = attribute(s);
  assert.equal(L.calibration.steps, 0);
  assert.ok(L.confidence.hidden < 1, `hidden ${L.confidence.hidden}`);
});

// Finding R2-L: the 1.5x switch is a cliff: slightly more unexplained input can take a third off a visible cause.
test('round2: a visible cause never gets less when its request reports more input',
  async () => {
    const { newSession, pushItem, pushCall } = await import('../../src/session.js');
    // 30 requests whose content explains them exactly, then the last one reports `ratio` times
    // its visible content
    const got = (ratio, chars = 4000) => {
      const s = newSession('claude', 'mem');
      let x = 0;
      for (let i = 0; i < 30; i++) {
        pushItem(s, { cat: 'shell', group: 'c' + i, label: 'Shell: c' + i, chars });
        x += chars;
        pushCall(s, { model: 'claude-sonnet-4-6', fresh: 0, read: 0, write5m: Math.round(0.25 * x * (i === 29 ? ratio : 1)), output: 10 });
      }
      return attribute(s).causes.find((c) => c.label === 'Shell: c0').exact;
    };
    assert.ok(got(1.65) >= got(1.55), `${got(1.55)} -> ${got(1.65)}`);
    // and across the whole range in small steps: with big requests the excess becomes a hidden
    // step; with small ones (under the step's 3k-token floor) it crosses the 1.5x line instead
    // A step that grows is gradually taken out of the global rate fit, which moves every share by
    // a tiny amount (worst seen: 0.18% in a 5-request session, 0.0004% here); the round-3 cap test
    // allows 0.5% for the same refit effect. A cliff would be far larger.
    for (const chars of [4000, 100]) {
      let last = -Infinity;
      for (let r = 1.0; r <= 2.5; r += 0.05) {
        const v = got(r, chars);
        assert.ok(v >= last - 1e-4 * Math.abs(last), `${chars} chars/item: drop at ${r.toFixed(2)}: ${last} -> ${v}`);
        last = v;
      }
    }
  });

// ---------------------------------------------------------------- advisor and iterations

test('round2: advisor iteration is priced at the advisor model (Opus 5.5) and executor iterations at the executor model', async () => {
  const { home, cwd } = setup();
  const g = claudeSession({ home, cwd, steps: standardSteps({ n: 8, advisorAt: 4 }), model: 'claude-sonnet-5-5', oneHour: false });
  const prices = loadPrices();
  const L = attribute(await parseClaudeSession(g.file), { prices });
  const adv = L.causes.find((c) => c.cat === 'advisor');
  const a = g.calls.find((c) => c.adv);
  // pricing docs, Opus 5.5: $4 input, $20 output per MTok
  const want = ((a.T + 600) * 4 + 1500 * 20) / 1e6;
  assert.ok(Math.abs(adv.cost - want) < 1e-9, `${adv.cost} vs ${want}`);
  assert.equal(L.pricing.unpriced, 0);
});

test('round2: iterations of type "fallback_message" count as executor requests', async () => {
  const d = tmp('bw-review2-');
  const u = { input_tokens: 30, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 70,
    iterations: [{ type: 'fallback_message', input_tokens: 30, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 70 }] };
  const p = writeJsonl(join(d, 's.jsonl'), [
    { type: 'user', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5', content: [{ type: 'text', text: 'ok' }], usage: u } },
  ]);
  const L = attribute(await parseClaudeSession(p));
  assert.equal(L.totals.all, 2100);
});

// Finding R2-L2: server-side compaction iterations are not in the top-level usage (compaction-threshold
// docs: "The top-level input_tokens and output_tokens do not include compaction iteration usage";
// "sum across all entries in the usage.iterations array"). Claude Code 2.1.333's own usage code
// treats "compaction" like "advisor_message" (an extra iteration).
test('round2: a "compaction" iteration in usage.iterations is counted on top of the executor usage',
  async () => {
    const d = tmp('bw-review2-');
    const u = { input_tokens: 23000, output_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
      iterations: [{ type: 'compaction', input_tokens: 180000, output_tokens: 3500 }, { type: 'message', input_tokens: 23000, output_tokens: 1000 }] };
    const p = writeJsonl(join(d, 's.jsonl'), [
      { type: 'user', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5', content: [{ type: 'text', text: 'ok' }], usage: u } },
    ]);
    const L = attribute(await parseClaudeSession(p));
    assert.equal(L.totals.all, 180000 + 3500 + 23000 + 1000);
    // it gets its own cause, and the executor request is not blamed for it
    const comp = L.causes.find((c) => c.cat === 'server_compaction');
    assert.ok(comp, 'server-side compaction cause');
    assert.equal(comp.tokens, 183500);
    assert.equal(L.calls.length, 1, 'one executor request shared out over the context');
    assert.equal(sumExact(L).toFixed(3), L.totals.all.toFixed(3));
  });

test('round2: advisor iterations that only appear on a later block line still count, totals exact', async () => {
  const d = tmp('bw-review2-');
  const top = { input_tokens: 10, cache_creation_input_tokens: 3000, cache_read_input_tokens: 0, output_tokens: 80 };
  const withIt = { ...top, iterations: [
    { type: 'message', input_tokens: 5, cache_creation_input_tokens: 3000, cache_read_input_tokens: 0, output_tokens: 30 },
    { type: 'advisor_message', model: 'claude-opus-5-5', input_tokens: 3400, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1500 },
    { type: 'message', input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 50 },
  ] };
  const p = writeJsonl(join(d, 's.jsonl'), [
    { type: 'user', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'a' }], usage: top } },
    { type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'b' }], usage: withIt } },
  ]);
  const L = attribute(await parseClaudeSession(p));
  assert.equal(L.totals.all, 3090 + 4900);
  assert.equal(sumExact(L).toFixed(3), L.totals.all.toFixed(3));
});

// ---------------------------------------------------------------- dedupe variants

test('round2: one response copied into a resumed session file with requestId only (no message.id) is counted once in --days', () => {
  const { home, cwd } = setup();
  const dir = join(home, '.claude', 'projects', encodeProjectDir(cwd));
  const u = { input_tokens: 5, cache_creation_input_tokens: 4000, cache_read_input_tokens: 0, output_tokens: 50 };
  const u2 = { input_tokens: 5, cache_creation_input_tokens: 500, cache_read_input_tokens: 4000, output_tokens: 60 };
  const a = (rid, us, i) => ({ type: 'assistant', cwd, sessionId: 'S', uuid: `x${i}`, timestamp: new Date(Date.now() - 600000 + i * 1000).toISOString(), requestId: rid, message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ok' + i }], usage: us } });
  const usr = (i) => ({ type: 'user', cwd, sessionId: 'S', uuid: `y${i}`, timestamp: new Date(Date.now() - 600000 + i * 1000).toISOString(), message: { role: 'user', content: 'go ' + i } });
  const p1 = writeJsonl(join(dir, '11111111-0000-4000-8000-000000000001.jsonl'), [usr(0), a('req_A', u, 1)]);
  const p2 = writeJsonl(join(dir, '11111111-0000-4000-8000-000000000002.jsonl'), [usr(0), a('req_A', u, 1), usr(2), a('req_B', u2, 3)]);
  const now = Date.now() / 1000;
  utimesSync(p1, now - 60, now - 60);
  utimesSync(p2, now, now);
  const r = run(['--days', '1', '--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).totals.all, 4055 + 4565);
});

// ---------------------------------------------------------------- Codex

const cx = (type, payload, timestamp) => ({ timestamp, type, payload });
const tc = (timestamp, last, total) => cx('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: last, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: last }, total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: total }, model_context_window: 272000 } }, timestamp);

function codexPair(home, cwd) {
  // codeburn tests/providers/codex.test.ts "does not double-count a spawned sub-agent that replays
  // its parent with the original timestamps" (CHANGELOG 0.9.25, #1380: measured on 381 children).
  const day = join(home, '.codex', 'sessions', '2026', '11', '30');
  const parent = writeJsonl(join(day, 'rollout-2026-11-30T10-00-00-019ad000-0000-7000-8000-00000000000a.jsonl'), [
    cx('session_meta', { id: '019ad000-0000-7000-8000-00000000000a', cwd, cli_version: '0.130.0', timestamp: '2026-11-30T10:00:00Z' }, '2026-11-30T10:00:00Z'),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the bug' }] }, '2026-11-30T10:00:00.5Z'),
    tc('2026-11-30T10:00:01Z', 700, 700),
    tc('2026-11-30T10:00:02Z', 400, 1100),
  ]);
  const child = writeJsonl(join(day, 'rollout-2026-11-30T10-00-30-019ad000-0000-7000-8000-00000000000b.jsonl'), [
    cx('session_meta', { id: '019ad000-0000-7000-8000-00000000000b', cwd, cli_version: '0.130.0', timestamp: '2026-11-30T10:00:30Z', source: { subagent: { thread_spawn: { parent_thread_id: '019ad000-0000-7000-8000-00000000000a', agent_role: 'explorer' } } } }, '2026-11-30T10:00:30Z'),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the bug' }] }, '2026-11-30T10:00:00.5Z'),
    tc('2026-11-30T10:00:01Z', 700, 700),
    tc('2026-11-30T10:00:02Z', 400, 1100),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'explore the repo' }] }, '2026-11-30T10:00:35Z'),
    tc('2026-11-30T10:00:40Z', 400, 400),
  ]);
  const now = Date.now() / 1000;
  utimesSync(parent, now - 30, now - 30);
  utimesSync(child, now - 60, now - 60);
  return { parent, child };
}

// Finding R2-M2: Codex sub-agent (and fork) rollouts replay the parent's token_count events.
test('round2: a Codex sub-agent rollout that replays its parent\'s token_count events is not double-counted in --days',
  () => {
    const { home, cwd } = setup();
    codexPair(home, cwd);
    const r = run(['--days', '1', '--agent', 'codex', '--json'], { home, cwd });
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).totals.all, 1500); // parent 1100 + child's own 400 (not 2600)
  });

test('round2: the newest-session pick for a project does not report a Codex sub-agent rollout as the session',
  () => {
    const { home, cwd } = setup();
    const { parent, child } = codexPair(home, cwd);
    const now = Date.now() / 1000;
    utimesSync(child, now, now); // the child finished last
    utimesSync(parent, now - 30, now - 30);
    const r = run(['--agent', 'codex', '--json'], { home, cwd });
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    // either the parent is shown, or the child is shown with only its own 400 tokens
    assert.ok(j.id === '019ad000-0000-7000-8000-00000000000a' || j.totals.all === 400, `${j.id} ${j.totals.all}`);
    // (builder, stricter) a sub-agent is never "the session": the parent is shown, child folded in
    assert.equal(j.id, '019ad000-0000-7000-8000-00000000000a');
    assert.equal(j.totals.all, 1500);
  });

test('round2: a Codex parent session shows its sub-agent rollout as a subagent, counting only the child\'s own usage', () => {
  const { home, cwd } = setup();
  codexPair(home, cwd);
  const r = run(['--agent', 'codex', '--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.id, '019ad000-0000-7000-8000-00000000000a');
  assert.equal(j.totals.all, 1500);
  assert.equal(j.subagents.length, 1);
  assert.equal(j.subagents[0].description, 'explorer');
  assert.equal(j.subagents[0].tokens, 400);
  assert.equal(j.causes.reduce((a, c) => a + c.tokens, 0), 1500);
});

test('round2: a Codex sub-agent opened with --session shows only its own usage and says why', () => {
  const { home, cwd } = setup();
  codexPair(home, cwd);
  const r = run(['--session', '019ad000-0000-7000-8000-00000000000b', '--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.totals.all, 400);
  assert.deepEqual(j.parent, { id: '019ad000-0000-7000-8000-00000000000a', kind: 'subagent', replayedResponsesSkipped: 2 });
  const t = run(['--session', '019ad000-0000-7000-8000-00000000000b'], { home, cwd });
  assert.match(t.out, /replay of its parent session \(019ad000\); the 2 responses replayed from it are counted there/);
});

test('round2: a Codex replay re-stamped as a burst right after session_meta is skipped too (codeburn\'s one-second rule)', () => {
  const { home, cwd } = setup();
  const day = join(home, '.codex', 'sessions', '2026', '11', '30');
  const pid = '019ad000-0000-7000-8000-0000000000c1';
  writeJsonl(join(day, `rollout-2026-11-30T10-00-00-${pid}.jsonl`), [
    cx('session_meta', { id: pid, cwd, timestamp: '2026-11-30T10:00:00Z' }, '2026-11-30T10:00:00Z'),
    tc('2026-11-30T10:00:01Z', 700, 700),
    tc('2026-11-30T10:00:02Z', 400, 1100),
  ]);
  writeJsonl(join(day, 'rollout-2026-11-30T10-05-00-019ad000-0000-7000-8000-0000000000c2.jsonl'), [
    cx('session_meta', { id: '019ad000-0000-7000-8000-0000000000c2', cwd, timestamp: '2026-11-30T10:05:00Z', parent_thread_id: pid, agent_role: 'worker' }, '2026-11-30T10:05:00Z'),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the bug' }] }, '2026-11-30T10:05:00.100Z'),
    tc('2026-11-30T10:05:00.200Z', 700, 700),
    tc('2026-11-30T10:05:00.300Z', 400, 1100),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'own work' }] }, '2026-11-30T10:05:04Z'),
    tc('2026-11-30T10:05:08Z', 300, 1400),
  ]);
  const r = run(['--days', '1', '--agent', 'codex', '--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).totals.all, 1100 + 300);
});

test('round2: a Codex fork skips the replayed parent usage but is still a session you can pick', () => {
  const { home, cwd } = setup();
  const day = join(home, '.codex', 'sessions', '2026', '11', '30');
  const pid = '019ad000-0000-7000-8000-0000000000d1';
  const fid = '019ad000-0000-7000-8000-0000000000d2';
  const parent = writeJsonl(join(day, `rollout-2026-11-30T10-00-00-${pid}.jsonl`), [
    cx('session_meta', { id: pid, cwd, timestamp: '2026-11-30T10:00:00Z' }, '2026-11-30T10:00:00Z'),
    tc('2026-11-30T10:00:01Z', 700, 700),
    tc('2026-11-30T10:00:02Z', 400, 1100),
  ]);
  const fork = writeJsonl(join(day, `rollout-2026-11-30T11-00-00-${fid}.jsonl`), [
    cx('session_meta', { id: fid, cwd, timestamp: '2026-11-30T11:00:00Z', forked_from_id: pid }, '2026-11-30T11:00:00Z'),
    tc('2026-11-30T10:00:01Z', 700, 700),
    tc('2026-11-30T10:00:02Z', 400, 1100),
    tc('2026-11-30T11:00:09Z', 1600, 2700),
  ]);
  const now = Date.now() / 1000;
  utimesSync(parent, now - 60, now - 60);
  utimesSync(fork, now, now);
  const one = JSON.parse(run(['--agent', 'codex', '--json'], { home, cwd }).out);
  assert.equal(one.id, fid, 'the fork is the newest session');
  assert.equal(one.totals.all, 1600);
  assert.equal(one.subagents.length, 0, 'a fork is not a sub-agent of its parent');
  const days = JSON.parse(run(['--days', '1', '--agent', 'codex', '--json'], { home, cwd }).out);
  assert.equal(days.totals.all, 1100 + 1600);
});

test('round2: with --agent codex, the no-session message names only the Codex folder and suggests --demo', () => {
  const { home, cwd } = setup();
  const r = run(['--agent', 'codex'], { home, cwd });
  assert.equal(r.code, 1);
  assert.match(r.err, /no Codex session found/);
  assert.doesNotMatch(r.err, /\.claude/);
  assert.match(r.err, /npx burnwhy --demo/);
});

test('round2: Codex read fixes do not point at Claude Code\'s Read tool', () => {
  const { home, cwd } = setup();
  const day = join(home, '.codex', 'sessions', '2026', '11', '30');
  const lines = [cx('session_meta', { id: '019ad000-0000-7000-8000-0000000000e1', cwd, timestamp: '2026-11-30T10:00:00Z' }, '2026-11-30T10:00:00Z')];
  let tot = 0;
  for (let i = 0; i < 4; i++) {
    lines.push(cx('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'cat src/big.rs'] }), call_id: `c${i}` }, `2026-11-30T10:00:0${i}Z`));
    lines.push(cx('response_item', { type: 'function_call_output', call_id: `c${i}`, output: 'fn x() {}\n'.repeat(3000) }, `2026-11-30T10:00:0${i}Z`));
    tot += 9000 * (i + 1);
    lines.push(tc(`2026-11-30T10:00:0${i}.5Z`, 9000 * (i + 1), tot));
  }
  writeJsonl(join(day, 'rollout-2026-11-30T10-00-00-019ad000-0000-7000-8000-0000000000e1.jsonl'), lines);
  const j = JSON.parse(run(['--agent', 'codex', '--json'], { home, cwd }).out);
  const fixes = j.findings.filter((f) => f.kind === 'reread' || f.kind === 'big-output');
  assert.ok(fixes.length > 0, 'a read finding exists');
  for (const f of fixes) {
    assert.doesNotMatch(f.fix, /Read (tool )?takes|offset and limit|permissions\.deny/);
    assert.match(f.fix, /sed -n/);
  }
});

// ---------------------------------------------------------------- scale

test('round2 scale: 150k requests with tool calls and results, no compaction, render within 90 s with exact totals', { timeout: 300000 }, async () => {
  const { home, cwd } = setup();
  const path = join(home, '.claude', 'projects', encodeProjectDir(cwd), 'aaaaaaaa-1500-4000-8000-000000150000.jsonl');
  const N = 150000;
  let total = 0;
  let prev = 0;
  await writeBig(path, N, (i) => {
    const T = 20000 + (i % 1000) * 150; // context grows, then (as after /clear) starts again; never compacted
    const read = i % 1000 === 0 ? 0 : prev;
    prev = T;
    const u = { input_tokens: 3, cache_creation_input_tokens: T - read - 3, cache_read_input_tokens: read, output_tokens: 40 };
    total += T + 40;
    const ts = new Date(Date.parse('2026-11-01T00:00:00Z') + i * 2000).toISOString();
    return JSON.stringify({ type: 'assistant', cwd, timestamp: ts, message: { id: `m${i}`, model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: `t${i}`, name: i % 3 ? 'Bash' : 'Read', input: i % 3 ? { command: `npm run s${i % 9}` } : { file_path: `${cwd}/src/f${i % 50}.ts` } }], usage: u } }) + '\n' +
      JSON.stringify({ type: 'user', cwd, timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'x'.repeat(400 + (i % 7) * 50) }] } }) + '\n';
  });
  const t0 = Date.now();
  const r = run(['--json'], { home, cwd, timeout: 280000 });
  const secs = (Date.now() - t0) / 1000;
  assert.equal(r.code, 0, r.err || String(r.signal));
  const j = JSON.parse(r.out);
  assert.equal(j.requests, N);
  assert.equal(j.totals.all, total);
  assert.equal(j.causes.reduce((a, c) => a + c.tokens, 0), total);
  assert.ok(secs < 90, `${secs}s`);
});

// ---------------------------------------------------------------- round-1 fixes, new variants

test('round2: M1 variant: in my_app, a shared encoded folder holding only my-app sessions reports "no session", not my-app', () => {
  const base = tmp('bw-review2-');
  const home = join(base, 'home');
  const mine = join(base, 'my_app');
  const other = join(base, 'my-app');
  mkdirSync(mine, { recursive: true });
  mkdirSync(other, { recursive: true });
  assert.equal(encodeProjectDir(mine), encodeProjectDir(other));
  writeJsonl(join(home, '.claude', 'projects', encodeProjectDir(other), '22222222-0000-4000-8000-000000000001.jsonl'), [
    { type: 'user', cwd: other, sessionId: 'x', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', cwd: other, sessionId: 'x', message: { id: 'm1', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 5 } } },
  ]);
  const r = run(['--agent', 'claude'], { home, cwd: mine });
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /no Claude Code session found/);
});

test('round2: M2 variant: an MCP server used only by an older-layout top-level agent-*.jsonl subagent is not "never called"', async () => {
  const d = tmp('bw-review2-');
  const dir = join(d, 'projects', '-w-p');
  const sid = '33333333-0000-4000-8000-000000000001';
  const tools = [{ name: 'mcp__jira__search', description: 'x'.repeat(30000), input_schema: { type: 'object' } }, { name: 'Bash', description: 'y'.repeat(20000), input_schema: { type: 'object' } }];
  const main = [{ type: 'api-request-shape', sessionId: sid, shapeHash: 'h', shape: { system: [{ type: 'text', text: 's'.repeat(8000) }], tools } }];
  for (let i = 0; i < 6; i++) {
    main.push({ type: 'user', sessionId: sid, cwd: '/w/p', message: { role: 'user', content: 'go ' + i } });
    main.push({ type: 'api-request', sessionId: sid, shapeHash: 'h' });
    main.push({ type: 'assistant', sessionId: sid, cwd: '/w/p', message: { id: `mm${i}`, model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 14500 + i * 100, output_tokens: 5 } } });
  }
  writeJsonl(join(dir, `${sid}.jsonl`), main);
  writeJsonl(join(dir, 'agent-77aa.jsonl'), [
    { type: 'user', isSidechain: true, sessionId: sid, agentId: '77aa', message: { role: 'user', content: 'search jira' } },
    { type: 'assistant', isSidechain: true, sessionId: sid, agentId: '77aa', message: { id: 'sub1', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 'tj', name: 'mcp__jira__search', input: { q: 'x' } }], usage: { input_tokens: 3, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0, output_tokens: 5 } } },
  ]);
  const { detectAll } = await import('../../src/patterns.js');
  const L = attribute(await parseClaudeSession(join(dir, `${sid}.jsonl`)));
  assert.equal(L.subagents.length, 1);
  const f = detectAll(L, {}).find((x) => x.id === 'fixed-overhead');
  assert.ok(f, 'fixed overhead finding present');
  assert.doesNotMatch(f.fix, /never called/);
});

test('round2: M4 variant: deep nesting in a tool_use input, an attachment and a shape tool does not crash and keeps totals', async () => {
  const d = tmp('bw-review2-');
  const depth = 50000;
  const deep = '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
  const deepArr = '['.repeat(depth) + '"x"' + ']'.repeat(depth);
  const lines = [
    `{"type":"api-request-shape","shapeHash":"h","shape":{"system":[{"type":"text","text":"s"}],"tools":[{"name":"T","input_schema":${deep}}]}}`,
    `{"type":"attachment","attachment":{"type":"hook_success","rendered":[{"content":${deepArr}}]}}`,
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }),
    `{"type":"assistant","message":{"id":"m1","model":"claude-sonnet-4-6","content":[{"type":"tool_use","id":"t1","name":"Bash","input":${deep}}],"usage":{"input_tokens":5,"cache_creation_input_tokens":900,"cache_read_input_tokens":0,"output_tokens":7}}}`,
    JSON.stringify({ type: 'assistant', message: { id: 'm2', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 7 } } }),
  ];
  const p = writeJsonl(join(d, 's.jsonl'), lines);
  const L = attribute(await parseClaudeSession(p));
  assert.equal(L.totals.all, 912 + 922);
  assert.equal(L.causes.reduce((a, c) => a + c.tokens, 0), L.totals.all);
});
