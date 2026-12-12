// Independent review, round 4: checks that the round-3 findings (R3-M1..M5, R3-L1, R3-L2) are
// fixed, with new variants; locks every README number that comes from the review's test session;
// and probes the new code (tokenizer rescaling, steps left out of the rate fit, the after-compaction
// check, tool-search expansion, the Codex totals-drop rule).
// Tests marked { todo } reproduce findings that are still open: they run and fail, and node reports
// them as TODO without failing the suite. Each todo names its finding (see burnwhy.review4.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { parseClaudeSession } from '../../src/claude.js';
import { parseCodexSession } from '../../src/codex.js';
import { attribute, tokenizerOf } from '../../src/attribute.js';
import { claudeGen, steps, setup, SONNET46, OPUS48, words } from './round4-gen.js';
import { writeJsonl, run, ROOT } from './helpers.js';

const HAIKU45 = 'claude-haiku-4-5-20251001';
const hiddenOf = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
const byLabel = (L, re) => L.causes.filter((c) => re.test(c.label)).reduce((x, c) => x + c.exact, 0);
const npmOf = (L) => byLabel(L, /^Shell: npm test/);
const at = (o) => steps({ at: o });

async function gen(opts) {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, ...opts });
  const L = attribute(await parseClaudeSession(g.file));
  return { g, L, home, cwd };
}

function cliJson(home, cwd, args = []) {
  const r = run(['--json', ...args], { home, cwd });
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
}

// ================================================================ README numbers, re-run

// Every figure in the README's Limits bullet on PDFs and tokenizer switches, from the review's
// test session (round-3 generator: 40 tool calls, outputs up to 9.5k chars, ~2k tokens per page).
// The README rounds to whole percent, so each is checked to within 1 point of the stated value.
test('round4: README Limits PDF numbers reproduce on the review\'s test session', async () => {
  const found = async (o) => {
    const { g, L } = await gen({ steps: at(o) });
    return 100 * hiddenOf(L) / g.truth.PDF;
  };
  // builder, after R7-M1: a document block now counts as 1,568 tokens (one page image) instead of
  // 6,400 characters at the fitted rate (~1.9k tokens here), so a little more of each PDF is found
  const want = { 2: 0, 5: 53, 10: 76, 15: 84, 20: 88, 30: 92 };
  for (const [pages, pct] of Object.entries(want)) {
    const f = await found({ 14: [{ k: 'pdf', pages: Number(pages) }] });
    assert.ok(Math.abs(f - pct) <= 1, `${pages} pages: README ${pct}%, measured ${f.toFixed(1)}%`);
  }
  const cases = [
    ['two PDFs on consecutive requests', { 14: [{ k: 'pdf', pages: 15 }], 15: [{ k: 'pdf', pages: 10 }] }, 85],
    ['two in one message', { 14: [{ k: 'pdf', pages: 12, count: 2 }] }, 87],
    ['two 10 requests apart', { 14: [{ k: 'pdf', pages: 15 }], 24: [{ k: 'pdf', pages: 15 }] }, 87],
    ['20 pages first after a compaction', { 20: [{ k: 'compact' }, { k: 'pdf', pages: 20 }] }, 93],
  ];
  for (const [name, o, pct] of cases) {
    const f = await found(o);
    assert.ok(Math.abs(f - pct) <= 1, `${name}: README ${pct}%, measured ${f.toFixed(1)}%`);
  }
});

test('round4: README npm test over-charge (7% / 11% / 13%) and rate drift (<0.5% found, under 1% for 2 pages) reproduce', async () => {
  const over = (r) => 100 * (npmOf(r.L) / r.g.truth['npm test'] - 1);
  const none = await gen({ steps: steps() });
  const one = await gen({ steps: at({ 14: [{ k: 'pdf', pages: 20 }] }) });
  const two = await gen({ steps: at({ 14: [{ k: 'pdf', pages: 15 }], 15: [{ k: 'pdf', pages: 10 }] }) });
  const small = await gen({ steps: at({ 14: [{ k: 'pdf', pages: 2 }] }) });
  for (const [r, pct] of [[none, 7], [one, 11], [two, 13]]) assert.ok(Math.abs(over(r) - pct) <= 1, `README ${pct}%, measured ${over(r).toFixed(1)}%`);
  const k0 = none.L.calibration.k;
  assert.ok(Math.abs(one.L.calibration.k / k0 - 1) < 0.005, `k ${k0} -> ${one.L.calibration.k}`);
  // Since the R6-M1 fix, a jump next to a document is left out of the rate fit above the smallest
  // bar (1k tokens), so the 2-page PDF that is not found no longer raises the rate by 3%.
  const drift2 = 100 * (small.L.calibration.k / k0 - 1);
  assert.ok(drift2 >= 0 && drift2 < 1, `2-page PDF raised k ${drift2.toFixed(2)}% (README: under 1%)`);
});

test('round4: README tokenizer numbers reproduce (0% hidden; ratio measured 1.30 / 1.20 for one switch and opusplan-style)', async () => {
  const opusplan = (r) => {
    const o = {};
    for (let i = 4; i < 40; i += 8) {
      o[i] = [{ k: 'model', model: OPUS48, mult: r }];
      o[i + 4] = [{ k: 'model', model: SONNET46, mult: 1 }];
    }
    return o;
  };
  for (const r of [1.3, 1.2]) {
    for (const o of [{ 20: [{ k: 'model', model: OPUS48, mult: r }] }, opusplan(r)]) {
      const { L } = await gen({ steps: at(o) });
      assert.ok(L.confidence.hiddenShare < 0.005, `hidden ${L.confidence.hiddenShare}`);
      assert.ok(Math.abs(L.calibration.tokenizerRatio - r) < 0.005, `ratio ${L.calibration.tokenizerRatio} for ${r}`);
    }
  }
});

// ================================================================ R3-M1 variants (tokenizer switches)

test('round4: Haiku 4.5 <-> Opus 4.8 back and forth (true ratio 1.25) leaves nothing hidden and the CLI reports the ratio', async () => {
  const o = {};
  for (let i = 6; i < 40; i += 10) {
    o[i] = [{ k: 'model', model: HAIKU45, mult: 1 }];
    o[i + 3] = [{ k: 'model', model: OPUS48, mult: 1.25 }];
  }
  const { L, g, home, cwd } = await gen({ model: OPUS48, mult: 1.25, steps: at(o) });
  assert.equal(L.calibration.steps, 0);
  assert.ok(L.confidence.hiddenShare < 0.005, `hidden ${L.confidence.hiddenShare}`);
  assert.ok(Math.abs(L.calibration.tokenizerRatio - 1.25) < 0.01, `ratio ${L.calibration.tokenizerRatio}`);
  const j = cliJson(home, cwd);
  assert.equal(j.totals.all, g.total);
  assert.equal(j.causes.reduce((a, c) => a + c.tokens, 0), g.total);
  assert.ok(Math.abs(j.calibration.newTokenizerRatio - 1.25) < 0.01);
  const text = run([], { home, cwd }).out;
  assert.match(text, /used both Claude tokenizers/);
});

test('round4: cloud model ids (Bedrock / Vertex) are put on the right tokenizer, and a switch between them is measured', async () => {
  assert.equal(tokenizerOf('us.anthropic.claude-sonnet-4-6-v1:0'), 'claude-old');
  assert.equal(tokenizerOf('claude-opus-4-8@20261101'), 'claude-new');
  assert.equal(tokenizerOf('claude-opus-4-7[1m]'), 'claude-new');
  assert.equal(tokenizerOf('arn:aws:bedrock:us-east-1:1:inference-profile/global.anthropic.claude-haiku-4-5-20251001-v1:0'), 'claude-old');
  const { L } = await gen({ model: 'us.anthropic.claude-sonnet-4-6-v1:0', steps: at({ 20: [{ k: 'model', model: 'global.anthropic.claude-opus-4-8-v1:0', mult: 1.3 }] }) });
  assert.ok(L.confidence.hiddenShare < 0.005);
  assert.ok(Math.abs(L.calibration.tokenizerRatio - 1.3) < 0.01);
});

test('round4: a switch to Opus 4.8 and a PDF one request later: the PDF is found, nothing else is hidden', async () => {
  const { L, g } = await gen({ steps: at({ 20: [{ k: 'model', model: OPUS48, mult: 1.3 }], 21: [{ k: 'pdf', pages: 15 }] }) });
  assert.equal(L.calibration.steps, 1);
  const f = hiddenOf(L) / g.truth.PDF;
  assert.ok(f > 0.75 && f < 1, `found ${(100 * f).toFixed(0)}%`);
});

test('round4: a tokenizer switch only across a compaction uses the published 1.3 and creates no hidden content', async () => {
  for (const r of [1.0, 1.15, 1.45]) {
    const { L } = await gen({ steps: at({ 20: [{ k: 'compact' }, { k: 'model', model: OPUS48, mult: r }] }) });
    assert.equal(L.calibration.tokenizerRatio, 1.3);
    assert.equal(L.calibration.tokenizerSwitches, 0);
    assert.equal(L.calibration.steps, 0, `true ratio ${r}`);
  }
});

// R4-L1: the README said that when the only in-segment switch comes with an image or document,
// "the published 1.3 is used and any difference is spread over visible content". The difference
// actually goes into the document's step: at a true ratio of 1.1 the step absorbs it (124% of a
// 10-page PDF is charged to "not shown", Opus 4.8 -> Sonnet 4.6), or eats the PDF (a 5-page PDF
// at Sonnet 4.6 -> Opus 4.8 is not found at all).
// Builder: not fixable from the transcript. That switch has two unknowns (the document's real size
// and the tokenizer ratio) and one observation (the jump in reported input); no other request has
// both tokenizers on the same content. Documented in Limits, and the footer now says so for the
// session in question. This test locks the documented behaviour.
test('round4: a PDF that arrives with the only tokenizer switch: the published ratio is used and the report says the difference is counted with the PDF (R4-L1, documented limit)', async () => {
  const a = await gen({ model: OPUS48, mult: 1.1, steps: at({ 20: [{ k: 'model', model: SONNET46, mult: 1 }, { k: 'pdf', pages: 10 }] }) });
  assert.equal(a.L.calibration.tokenizerRatio, 1.3);
  assert.equal(a.L.calibration.tokenizerSwitches, 0);
  assert.equal(a.L.calibration.tokenizerSwitchesSkipped, 1);
  // with the published ratio right, the PDF is found as usual
  const c = await gen({ model: OPUS48, mult: 1.3, steps: at({ 20: [{ k: 'model', model: SONNET46, mult: 1 }, { k: 'pdf', pages: 10 }] }) });
  const fc = hiddenOf(c.L) / c.g.truth.PDF;
  assert.ok(fc > 0.6 && fc <= 1.02, `true ratio 1.3: ${(100 * fc).toFixed(0)}% found`);
  const text = run([], { home: a.home, cwd: a.cwd }).out;
  assert.match(text, /the one switch came with a PDF or an image whose real size the transcript does not show/);
  // builder, round 10: and where the difference goes, by the way the switch went (R10-L1)
  assert.match(text, /The switch was to the older tokenizer: if the real ratio is lower, the difference is mostly found as content the transcript does not show/);
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /comes with an image or document in the same request, the published 1\.3 is used and any difference is spread over visible content/);
  assert.match(readme, /a document sent with a switch takes the difference into its share only as far as it has a share to give/);
});

// R4-L2 (ASSUMED that image/PDF-page pixels are not rescaled by the text tokenizer: image tokens
// are priced from pixel counts). With a PDF in context at a switch, the measured ratio comes out
// 1.16-1.17 for a true 1.30 text ratio, the footer reports that figure, and after an Opus ->
// Sonnet switch npm test is over-charged 14% instead of 7%.
test('round4: a PDF already in context does not skew the tokenizer ratio measured at a later switch',
  async () => {
    const { L } = await gen({ steps: at({ 10: [{ k: 'pdf', pages: 20, unscaled: true }], 20: [{ k: 'model', model: OPUS48, mult: 1.3 }] }) });
    assert.ok(Math.abs(L.calibration.tokenizerRatio - 1.3) < 0.05, `measured ${L.calibration.tokenizerRatio.toFixed(3)} for a true 1.30`);
    // builder: that switch is skipped (published ratio); a clean switch elsewhere is still measured,
    // at a true ratio other than the published one
    for (const unscaled of [false, true]) {
      const r = await gen({ steps: at({ 5: [{ k: 'pdf', pages: 20, unscaled }], 15: [{ k: 'model', model: OPUS48, mult: 1.2 }], 20: [{ k: 'compact' }], 25: [{ k: 'model', model: SONNET46, mult: 1 }] }) });
      assert.equal(r.L.calibration.tokenizerSwitches, 1);
      assert.equal(r.L.calibration.tokenizerSwitchesSkipped, 1);
      assert.ok(Math.abs(r.L.calibration.tokenizerRatio - 1.2) < 0.02, `measured ${r.L.calibration.tokenizerRatio.toFixed(3)} for a true 1.20`);
    }
  });

// ================================================================ R3-M2 variants (tool search)

test('round4: tools loaded by tool search stop being charged after a compaction drops them', async () => {
  const { L, g } = await gen({ deferred: 20, steps: at({ 6: [{ k: 'toolsearch', names: [0, 1, 2, 3] }], 20: [{ k: 'compact' }] }) });
  const gh = L.causes.find((c) => c.key === 'mcp_tools|github');
  assert.ok(gh, 'github cause exists');
  // the loaded definitions are carried from the load to the compaction only
  assert.ok(hiddenOf(L) < 0.05 * g.truth['loaded tools'], `hidden ${Math.round(hiddenOf(L))}`);
  assert.ok(Math.abs(gh.exact / g.truth['loaded tools'] - 1) < 0.35, `github ${Math.round(gh.exact)} vs loaded ${Math.round(g.truth['loaded tools'])} (deferred stubs add a little)`);
});

test('round4: a tool_reference to a tool the shape does not list, and a malformed one, are harmless', async () => {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, deferred: 3, steps: at({ 5: [{ k: 'toolsearch', names: [0] }] }) });
  // hand-edit: point a second reference at an unknown tool and add one with no name
  const lines = readFileSync(g.file, 'utf8').split('\n');
  const i = lines.findIndex((l) => l.includes('"tool_reference"'));
  const o = JSON.parse(lines[i]);
  o.message.content[0].content.push({ type: 'tool_reference', tool_name: 'mcp__nowhere__x' }, { type: 'tool_reference' }, { type: 'tool_reference', tool_name: { a: 1 } });
  lines[i] = JSON.stringify(o);
  writeJsonl(g.file, lines, { trailing: false });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.totals.all, g.total);
  assert.equal(L.causes.reduce((a, c) => a + c.tokens, 0), g.total);
});

// ================================================================ R3-M3 / R3-M4 variants (PDFs)

test('round4: a PDF after the second of two compactions is found', async () => {
  const { L, g } = await gen({ steps: at({ 12: [{ k: 'compact' }], 26: [{ k: 'compact' }, { k: 'pdf', pages: 20 }] }) });
  assert.equal(L.calibration.steps, 1);
  assert.ok(hiddenOf(L) > 0.85 * g.truth.PDF, `found ${(100 * hiddenOf(L) / g.truth.PDF).toFixed(0)}%`);
});

test('round4: screenshots whose size matches the placeholder (with or without text) are never hidden steps, also right after a compaction', async () => {
  const shot = (text) => ({ k: 'shot', tok: 1600, text });
  for (const o of [
    { 5: [shot()], 11: [shot()], 17: [shot()], 23: [shot()], 29: [shot()], 35: [shot()] },
    { 5: [shot(30000)], 11: [shot(30000)], 17: [shot(30000)] },
    { 20: [{ k: 'compact' }, shot()] },
    { 20: [{ k: 'compact' }, { k: 'ghost', tok: 5000 }, shot()] },
  ]) {
    const { L } = await gen({ steps: at(o) });
    assert.equal(L.calibration.steps, 0);
    assert.ok(L.confidence.hiddenShare < 0.002, `hidden ${L.confidence.hiddenShare}`);
  }
});

test('round4: a big Opus-style screenshot (4.8k tokens, 3x the placeholder) is found as hidden content', async () => {
  const { L, g } = await gen({ steps: at({ 16: [{ k: 'shot', tok: 4800 }] }) });
  assert.equal(L.calibration.steps, 1);
  assert.ok(hiddenOf(L) > 0.2 * g.truth.screenshot && hiddenOf(L) < g.truth.screenshot, `hidden ${Math.round(hiddenOf(L))} of ${Math.round(g.truth.screenshot)}`);
});

// R4-L3: the after-compaction check compares with the first request of earlier segments. If that
// request carried a PDF itself (caught by the fixed-part cap), its residual is the base, and a PDF
// right after a later compaction is not found as a step (steps=0); the rate fit drops ~9%.
test('round4: a PDF after a compaction is found even when the session\'s first message also had one',
  async () => {
    const st = at({ 20: [{ k: 'compact' }, { k: 'pdf', pages: 20 }] });
    st.splice(1, 0, { k: 'pdf', pages: 30 });
    const { L, g } = await gen({ steps: st });
    assert.ok(L.calibration.steps >= 1, `steps=${L.calibration.steps}, k=${L.calibration.k.toFixed(4)}`);
    // builder (round-4 fix): the first message's PDF is left out of the rate fit too, so the rate
    // stays where it is without PDFs (0.2992), and npm test near its usual over-charge
    assert.ok(Math.abs(L.calibration.k / 0.2992 - 1) < 0.02, `k=${L.calibration.k.toFixed(4)}`);
    const npm = npmOf(L) / g.truth['npm test'];
    assert.ok(npm > 1 && npm < 1.1, `npm test ${npm.toFixed(3)}x`);
  });

// ================================================================ R3-M5 (Node 22+)

test('round4: Node 22+ everywhere (engines, CI matrix, README), no Node 18/20 left', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.engines.node, '>=22');
  const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, /node: \[22, 24\]/);
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /Needs Node 22 or newer/);
  assert.doesNotMatch(readme, /Node 18|Node 20|18\+|>=18/);
});

// ================================================================ new: /rewind

// R4-M1: Claude Code transcripts are a tree. /rewind ("Restore conversation") and Esc Esc send the
// next prompt with a parentUuid that points back to an earlier message; the abandoned messages
// stay in the file but leave the context (https://code.claude.com/docs/en/checkpointing;
// claude-code-log's DAG notes: "explicit user rewinds create within-session forks"). burnwhy
// replays the file as one line of history, so abandoned content keeps being charged and the fit
// collapses: here k fell from ~0.30 to 0.11, npm test got about half its true tokens, the fixed
// part tripled and 140k tokens were called "content the transcript does not show" (there is none).
test('round4: after a /rewind, abandoned messages are no longer charged and nothing is called hidden',
  async () => {
    const log = { k: 'tool', name: 'Bash', input: { command: 'cat build.log' }, chars: 60000, dens: 0.28, label: 'build.log' };
    const { L, g } = await gen({ steps: at({ 10: [{ k: 'mark', name: 'a' }, { k: 'prompt', chars: 300 }, log, log], 20: [{ k: 'rewind', name: 'a' }, { k: 'prompt', chars: 300 }] }) });
    const got = byLabel(L, /build\.log/);
    const npm = npmOf(L) / g.truth['npm test'];
    assert.ok(got < 1.15 * g.truth['build.log'] && npm > 0.85 && L.confidence.hiddenShare < 0.01,
      `build.log ${Math.round(got)} vs true ${Math.round(g.truth['build.log'])}; npm test ${npm.toFixed(2)}x true; hidden ${(100 * L.confidence.hiddenShare).toFixed(1)}%; k ${L.calibration.k.toFixed(3)}`);
  });

test('round4: a small /rewind (one abandoned exchange) moves visible causes by little', async () => {
  const { L, g } = await gen({ steps: at({ 30: [{ k: 'mark', name: 'a' }, { k: 'prompt', chars: 300 }], 31: [{ k: 'rewind', name: 'a' }, { k: 'prompt', chars: 300 }] }) });
  const npm = npmOf(L) / g.truth['npm test'];
  assert.ok(npm > 0.9 && npm < 1.2, `npm test ${npm.toFixed(2)}x true`);
});

// ================================================================ new: Codex totals-drop rule

const cx = (type, payload, timestamp) => ({ timestamp, type, payload });
const BASE = Date.parse('2026-11-30T09:00:00Z');
const iso = (sec) => new Date(BASE + sec * 1000).toISOString();
const usage = (input, cached, output, total) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0, total_tokens: total ?? input + output });

/**
 * A parent rollout whose model hit the context window once. Codex then calls
 * set_total_tokens_full, which overwrites total_token_usage with {total_tokens: context window,
 * everything else 0} and emits a token_count (codex-rs/protocol/src/protocol.rs
 * TokenUsageInfo::fill_to_context_window; core/src/session/turn.rs, ContextWindowExceeded). Later
 * responses add to that, so the parent's cumulative total goes DOWN once.
 */
function parentWithWindowError(pid, cwd) {
  const L = [cx('session_meta', { id: pid, timestamp: iso(0), cwd, cli_version: '0.131.0', base_instructions: { text: words(8000, 'sys') } }, iso(0))];
  L.push(cx('turn_context', { cwd, model: 'gpt-5.1-codex' }, iso(1)));
  const tot = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
  let sum = 0, sec = 2, after = 0;
  const respond = (input, cached, output) => {
    sec += 4;
    L.push(cx('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"cargo test"}', call_id: `c${sec}` }, iso(sec)));
    for (const [k, v] of Object.entries(usage(input, cached, output))) tot[k] += v;
    L.push(cx('event_msg', { type: 'token_count', info: { total_token_usage: { ...tot }, last_token_usage: usage(input, cached, output), model_context_window: 272000 } }, iso(sec)));
    L.push(cx('response_item', { type: 'function_call_output', call_id: `c${sec}`, output: words(20000, 'o' + sec) }, iso(sec + 1)));
    sum += input + output;
    return input + output;
  };
  for (let i = 0; i < 5; i++) respond(200000 + 10000 * i, 190000 + 10000 * i, 400);
  // context window exceeded: totals overwritten with the window size
  sec += 4;
  for (const k of Object.keys(tot)) tot[k] = 0;
  tot.total_tokens = 272000;
  L.push(cx('event_msg', { type: 'token_count', info: { total_token_usage: { ...tot }, last_token_usage: { ...usage(0, 0, 0), total_tokens: 0 }, model_context_window: 272000 } }, iso(sec)));
  L.push(cx('compacted', { message: words(6000, 'sum'), replacement_history: [] }, iso(sec + 1)));
  for (let i = 0; i < 4; i++) after += respond(30000 + 5000 * i, 25000 + 5000 * i, 300);
  return { lines: L, sum, after, end: sec + 2 };
}

// R4-L4: the new "a cumulative total below the highest replayed one ends the replay" rule (R3-L1
// fix) ends a child's replay at the parent's context-window reset, so the parent's later responses
// are counted as the child's own. --session <child> over-counts; --days and fold-in stay exact
// (the cumulative-total key is shared), but the usage can land on the child.
test('round4: a sub-agent replaying a parent that hit the context window counts only its own usage',
  async () => {
    const { home, cwd } = setup();
    const pid = '019ae001-0000-7000-8000-00000000000a';
    const cid = '019ae001-0000-7000-8000-00000000000b';
    const p = parentWithWindowError(pid, cwd);
    const day = join(home, '.codex', 'sessions', '2026', '11', '30');
    writeJsonl(join(day, `rollout-2026-11-30T09-00-00-${pid}.jsonl`), p.lines);
    const m = p.end + 30;
    const child = [cx('session_meta', { id: cid, timestamp: iso(m), cwd, source: { subagent: { thread_spawn: { parent_thread_id: pid, depth: 1, agent_role: 'worker' } } } }, iso(m))];
    p.lines.slice(1).forEach((l, i) => child.push({ ...l, timestamp: iso(m + 0.001 * (i + 1)) }));
    const own = [usage(9000, 0, 200), usage(12000, 9000, 150)];
    const ctot = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
    own.forEach((u, i) => {
      for (const k of Object.keys(ctot)) ctot[k] += u[k];
      child.push(cx('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: `k${i}` }, iso(m + 10 + 5 * i)));
      child.push(cx('event_msg', { type: 'token_count', info: { total_token_usage: { ...ctot }, last_token_usage: u, model_context_window: 272000 } }, iso(m + 10 + 5 * i)));
    });
    const cf = writeJsonl(join(day, `rollout-2026-11-30T09-30-00-${cid}.jsonl`), child);
    const ownSum = own.reduce((a, u) => a + u.input_tokens + u.output_tokens, 0);
    // --days stays exact either way
    const r = run(['--days', '1', '--agent', 'codex', '--json'], { home, cwd });
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).totals.all, p.sum + ownSum);
    const L = attribute(await parseCodexSession(cf));
    assert.equal(L.totals.all, ownSum, `child alone: ${L.totals.all} (own ${ownSum}; the parent's ${p.after} after its reset leaked in)`);
  });

test('round4: the same parent (context-window reset) opened on its own is exact', async () => {
  const { home, cwd } = setup();
  const pid = '019ae002-0000-7000-8000-00000000000a';
  const p = parentWithWindowError(pid, cwd);
  const f = writeJsonl(join(home, '.codex', 'sessions', '2026', '11', '30', `rollout-2026-11-30T09-00-00-${pid}.jsonl`), p.lines);
  const L = attribute(await parseCodexSession(f));
  assert.equal(L.totals.all, p.sum);
  assert.equal(L.causes.reduce((a, c) => a + c.tokens, 0), p.sum);
});
