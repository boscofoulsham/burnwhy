// Hidden steps, tokenizer switches and tool-search loads (fixes for review round 3).
// Sessions are built in memory with known answers: every item's true size is 0.25 tokens/char
// unless a test says otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attribute, tokenizerOf } from '../src/attribute.js';
import { newSession, pushItem, pushCall } from '../src/session.js';
import { mediaOf, addMedia, DOC_TOKENS } from '../src/images.js';
import { fixedOverhead } from '../src/patterns.js';
import { renderSession, sessionJson, makeStyle } from '../src/render.js';

const SONNET46 = 'claude-sonnet-4-6';
const OPUS48 = 'claude-opus-4-8';

/**
 * n requests; each adds one tool result of `chars` characters (true density `dens`) and is
 * reported exactly. `extra(i)` adds tokens the transcript does not show to request i, `docAt` puts
 * a document block (placeholder) before request docAt, `model(i)` and `mult(i)` set the model and
 * its tokenizer multiplier.
 */
function session({ n = 40, chars = 8000, dens = () => 0.25, extra = () => 0, docAt = -1, model = () => SONNET46, mult = () => 1, compactAt = -1 }) {
  const s = newSession('claude', 'mem');
  let ctx = 5000; // fixed part, in tokens, shown as a system prompt at 0.25
  pushItem(s, { cat: 'instructions', group: 'CLAUDE.md', label: 'CLAUDE.md', chars: 20000 });
  for (let i = 0; i < n; i++) {
    if (i === compactAt) {
      s.timeline.push({ t: 'compact', ts: null, preTokens: 0, trigger: 'auto' });
      pushItem(s, { cat: 'compact_summary', group: 'summary', label: 'Compaction summaries', chars: 9000 });
      ctx = 5000 + 2250;
      // Claude Code adds CLAUDE.md again after a compaction
      pushItem(s, { cat: 'instructions', group: 'CLAUDE.md', label: 'CLAUDE.md', chars: 20000 });
    }
    if (i === docAt) pushItem(s, { cat: 'prompt', group: 'prompts', label: 'Your messages', chars: 0, media: addMedia(null, mediaOf({ type: 'document' }, 'document')) });
    pushCall(s, { model: model(i), fresh: 0, read: 0, write5m: Math.round((ctx + 5000 + extra(i)) * mult(i)), output: 10 });
    const d = dens(i);
    pushItem(s, { cat: 'shell', group: 'c' + (i % 4), label: 'Shell: c' + (i % 4), chars });
    ctx += d * chars;
  }
  return attribute(s);
}

const hidden = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);

test('tokenizerOf: Claude 4.7+ and Mythos use the new tokenizer, Sonnet 4.6 and earlier the old one', () => {
  for (const m of ['claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-mythos-preview', 'us.anthropic.claude-opus-4-8-v1:0']) assert.equal(tokenizerOf(m), 'claude-new', m);
  for (const m of ['claude-sonnet-4-6', 'claude-sonnet-4-5-20250929', 'claude-opus-4-20250514', 'claude-opus-4-1-20250805', 'claude-haiku-4-5', 'claude-3-5-sonnet-20241022']) assert.equal(tokenizerOf(m), 'claude-old', m);
  for (const m of ['gpt-5.1-codex', 'unknown', '']) assert.equal(tokenizerOf(m), 'other', m);
  // gateway and dot forms (R9-L1)
  for (const m of ['claude-opus-4.8', 'anthropic/claude-opus-4.8', 'anthropic/claude-sonnet-5']) assert.equal(tokenizerOf(m), 'claude-new', m);
  for (const m of ['claude-sonnet-4.6', 'anthropic/claude-haiku-4.5', 'claude-3.5-sonnet']) assert.equal(tokenizerOf(m), 'claude-old', m);
  for (const m of ['opus', 'sonnet', 'claude-opus-latest']) assert.equal(tokenizerOf(m), 'other', m);
});

test('a tokenizer switch is measured at the switch and creates no hidden content', () => {
  for (const r of [1.15, 1.3, 1.45]) {
    const L = session({ model: (i) => (i < 20 ? SONNET46 : OPUS48), mult: (i) => (i < 20 ? 1 : r) });
    assert.equal(L.calibration.steps, 0, `ratio ${r}`);
    assert.ok(Math.abs(L.calibration.tokenizerRatio - r) < 0.01, `measured ${L.calibration.tokenizerRatio} for ${r}`);
    assert.ok(L.confidence.hiddenShare < 0.005, `hidden ${L.confidence.hiddenShare}`);
  }
  // the report says so, in text and JSON
  const L = session({ model: (i) => (i < 20 ? SONNET46 : OPUS48), mult: (i) => (i < 20 ? 1 : 1.3) });
  const text = renderSession(L, [], {}, makeStyle(false));
  assert.match(text, /both Claude tokenizers .* 1\.30x the tokens for the same content \(measured at 1 switch\)/);
  assert.ok(Math.abs(sessionJson(L, []).calibration.newTokenizerRatio - 1.3) < 0.01);
  assert.equal(sessionJson(session({}), []).calibration.newTokenizerRatio, null);
});

test('a document in the switching request is not read as the tokenizer change (published ratio used instead)', () => {
  const L = session({ model: (i) => (i < 20 ? SONNET46 : OPUS48), mult: (i) => (i < 20 ? 1 : 1.3), docAt: 20, extra: (i) => (i >= 20 ? 40000 : 0) });
  assert.equal(L.calibration.tokenizerRatio, 1.3);
  assert.equal(L.calibration.steps, 1);
  // 40k per request on 20 requests, at 1.3 tokenizer scale, less the placeholder and the bar
  assert.ok(hidden(L) > 0.85 * 40000 * 1.3 * 20, `hidden ${Math.round(hidden(L))}`);
});

test('a document step is left out of the rate fit entirely', () => {
  const base = session({});
  const pdf = session({ docAt: 15, extra: (i) => (i >= 15 ? 40000 : 0) });
  assert.equal(pdf.calibration.steps, 1);
  // with the step only partly taken out, k rose ~5% here
  assert.ok(Math.abs(pdf.calibration.k / base.calibration.k - 1) < 0.01, `k ${base.calibration.k} -> ${pdf.calibration.k}`);
});

test('a document step is found down to a couple of thousand tokens; without a document the bar is higher', () => {
  // 2,000 tokens more than the placeholder explains, next to small tool results
  const withDoc = session({ chars: 2000, docAt: 15, extra: (i) => (i >= 15 ? 1600 + 2000 : 0) });
  assert.equal(withDoc.calibration.steps, 1);
  // the same excess with no image or document among the new content is not a step: it could be
  // visible content that is denser than average
  const noDoc = session({ chars: 2000, extra: (i) => (i >= 15 ? 2000 : 0) });
  assert.equal(noDoc.calibration.steps, 0);
});

test('a document whose size matches its estimate is not reported as hidden', () => {
  const L = session({ docAt: 15, extra: (i) => (i >= 15 ? DOC_TOKENS : 0) });
  assert.equal(L.calibration.steps, 0);
  assert.ok(hidden(L) < 1, `hidden ${hidden(L)}`);
});

test('a document right after a compaction is found as a step; a plain compaction is not', () => {
  const plain = session({ compactAt: 20 });
  assert.equal(plain.calibration.steps, 0);
  const L = session({ compactAt: 20, docAt: 20, extra: (i) => (i >= 20 ? 40000 : 0) });
  assert.equal(L.calibration.steps, 1);
  assert.ok(hidden(L) > 0.85 * 40000 * 20, `hidden ${Math.round(hidden(L))}`);
});

test('a jump that only partly stays is charged no more than the part that stays (continuous)', () => {
  // request 20 jumps by e, request 21 keeps 12k of it, later requests keep e again
  let last = null;
  for (let e = 10000; e <= 30000; e += 1000) {
    const L = session({ extra: (i) => (i < 20 ? 0 : i === 21 ? 12000 : e) });
    const v = L.causes.filter((c) => c.cat === 'shell').reduce((a, c) => a + c.exact, 0);
    // 1,000 more tokens on 19 requests; the global fit can pass on up to about twice that (the
    // extra that is not a step correlates with context size), but nothing like a cliff
    if (last !== null) assert.ok(Math.abs(v - last) < 2.5 * 1000 * 19, `e=${e}: ${last} -> ${v}`);
    last = v;
  }
});

test('MCP tools loaded by tool search are charged to their server and are not called "never used" upfront definitions', () => {
  const s = newSession('claude', 'mem');
  const fixed = [];
  const add = (it) => {
    s.items.push({ cat: it.cat, group: it.group, label: it.label, chars: it.chars, ts: null, tool: it.tool, path: null, command: null, server: it.server || null, deferred: !!it.deferred, media: null });
    return s.items.length - 1;
  };
  fixed.push(add({ cat: 'system', group: 'system prompt', label: 'System prompt', chars: 40000 }));
  fixed.push(add({ cat: 'mcp_tools', group: 'github', label: 'MCP tool definitions: github', chars: 40, server: 'github', tool: 'mcp__github__a', deferred: true }));
  s.shapes.set('h', fixed);
  s.timeline.push({ t: 'shape', hash: 'h' });
  let ctx = 10010;
  for (let i = 0; i < 20; i++) {
    if (i === 5) {
      // what the Claude reader pushes for a tool_reference: the full definition, deferred
      pushItem(s, { cat: 'mcp_tools', group: 'github', label: 'MCP tool definitions: github', chars: 12000, server: 'github', tool: 'mcp__github__a', deferred: true });
      ctx += 3000;
    }
    pushCall(s, { model: SONNET46, write5m: Math.round(ctx), output: 10 });
    pushItem(s, { cat: 'shell', group: 'c', label: 'Shell: c', chars: 4000 });
    ctx += 1000;
  }
  const L = attribute(s);
  assert.equal(L.calibration.steps, 0);
  const gh = L.causes.find((c) => c.key === 'mcp_tools|github');
  assert.ok(gh.exact > 0.9 * 3000 * 15, `github ${gh.exact}`);
  const fx = fixedOverhead(L, { bigTokens: 5000, rereadMin: 3 });
  assert.ok(!fx.some((f) => /never called/.test(f.fix)), 'not reported as an unused upfront server');
});
