// Known-answer tests against the fixture sessions (built by test/fixtures/make-fixtures.js,
// whose usage numbers are generated from the content, so the right attribution is known).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseClaudeSession } from '../src/claude.js';
import { parseCodexSession } from '../src/codex.js';
import { attribute, mergeLedgers } from '../src/attribute.js';
import { loadPrices } from '../src/prices.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const EXP = JSON.parse(readFileSync(join(FIX, 'expected.json'), 'utf8'));
const MAIN = join(FIX, '..', '..', 'examples', 'claude', 'projects', '-home-dev-shop-api', `${EXP.claude.id}.jsonl`);
const OLD = join(FIX, 'claude-old', 'projects', '-home-dev-shop-api', `${EXP.old.id}.jsonl`);
const CODEX = join(FIX, 'codex', 'sessions', '2026', '11', '30', `rollout-2026-11-30T15-10-02-${EXP.codex.id}.jsonl`);

// temp folders made by this file are removed when it finishes
const made = [];
const tempDir = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const near = (a, b, rel = 0.005) => Math.abs(a - b) <= Math.max(1, Math.abs(b) * rel);
const cause = (L, key) => L.causes.find((c) => c.key === key);

test('Claude: usage is counted once per response even though each block is its own line', async () => {
  const s = await parseClaudeSession(MAIN);
  assert.equal(s.calls.length, EXP.claude.mainCalls);
  assert.equal(s.badLines, 1, 'the half-written last line is skipped, not fatal');
  assert.equal(s.compactions.length, 1);
  assert.equal(s.subagents.length, 1);
  assert.equal(s.subagents[0].calls.length, EXP.claude.subCalls);
  assert.equal(s.subagents[0].description, 'Find callers of getOrder', 'subagent linked to its Task call via toolUseResult.agentId');
  assert.ok(![...s.models].includes('<synthetic>'), 'local API-error stubs are not requests');
});

test('Claude: totals equal the reported usage, and causes add up to the total exactly', async () => {
  const L = attribute(await parseClaudeSession(MAIN));
  const m = EXP.claude.main, sb = EXP.claude.sub;
  assert.equal(L.totals.read, m.read + sb.read);
  assert.equal(L.totals.write, m.write + sb.write);
  assert.equal(L.totals.fresh, m.fresh + sb.fresh);
  assert.equal(L.totals.output, m.output + sb.output);
  assert.equal(L.totals.all, EXP.claude.all);
  // exact before rounding: rounding can only move fractions of a token, never hide drift
  const exact = L.causes.reduce((a, c) => a + c.exact, 0);
  assert.ok(Math.abs(exact - EXP.claude.all) < 1e-6 * EXP.claude.all, `unrounded ${exact} vs ${EXP.claude.all}`);
  assert.ok(Math.abs(L.drift) < 1e-6 * EXP.claude.all);
  assert.equal(L.causes.reduce((a, c) => a + c.tokens, 0), EXP.claude.all);
  // per kind too (unrounded)
  for (const kind of ['read', 'write', 'fresh', 'output']) {
    const sum = L.causes.reduce((a, c) => a + c[kind], 0);
    assert.ok(Math.abs(sum - L.totals[kind]) < 1e-6 * Math.max(1, L.totals[kind]), `${kind}: ${sum} vs ${L.totals[kind]}`);
  }
  // and per request: every request's input is fully shared out
  for (const c of L.calls) assert.ok(Math.abs(c.scale - 1) < 0.01, 'fixture content explains each request');
});

test('Claude: calibration recovers 4 chars/token and the hidden baseline', async () => {
  const L = attribute(await parseClaudeSession(MAIN));
  assert.equal(L.calibration.method, 'fit');
  assert.ok(Math.abs(L.calibration.k - 0.25) < 0.001, `k=${L.calibration.k}`);
  assert.ok(Math.abs(L.calibration.B - EXP.claude.hidden) < 20, `B=${L.calibration.B}`);
  assert.equal(L.calibration.hasShape, true);
});

test('Claude: carry cost of each tool output matches the known answer', async () => {
  const L = attribute(await parseClaudeSession(MAIN));
  const c = EXP.claude.carried;
  assert.ok(near(cause(L, 'shell|npm test').tokens, c['npm test']), `npm test ${cause(L, 'shell|npm test').tokens} vs ${c['npm test']}`);
  assert.ok(near(cause(L, 'read|src/routes/orders.ts').tokens, c['orders.ts']));
  assert.ok(near(cause(L, 'web|WebFetch').tokens, c.webfetch));
  assert.ok(near(cause(L, 'listings|skill_listing').tokens, c.skills));
  assert.ok(near(cause(L, 'instructions|CLAUDE.md').tokens, c.claudemd + c.claudemd2));
  assert.ok(near(cause(L, 'compact_summary|summary').tokens, c.summary));
  assert.equal(cause(L, 'read|src/routes/orders.ts').items.length, 4);
  assert.equal(cause(L, 'output|').tokens, EXP.claude.main.output);
  const sub = cause(L, `subagent|${EXP.claude.subagentId}`);
  assert.equal(sub.tokens, EXP.claude.sub.read + EXP.claude.sub.write + EXP.claude.sub.fresh + EXP.claude.sub.output);
});

test('Claude: compaction drops earlier history from later requests', async () => {
  const s = await parseClaudeSession(MAIN);
  const L = attribute(s);
  const after = L.calls.filter((c) => c.segment === 1);
  assert.equal(after.length, 2);
  const npm = cause(L, 'shell|npm test');
  for (const i of npm.items) assert.ok(L.items.carried[i] <= 12, 'no test log is carried across the compaction');
});

test('Claude: cache reads land on the oldest content (prefix), writes on the newest', async () => {
  const L = attribute(await parseClaudeSession(MAIN));
  const sys = cause(L, 'system|system prompt');
  // the system prompt is the prefix: after the first request it is always a cache read,
  // except after the idle expiry
  assert.ok(sys.read > 0.8 * sys.tokens);
  const lastTest = cause(L, 'shell|npm test');
  assert.ok(lastTest.write > 0, 'each new test log is first written to cache');
});

test('Claude (pre-2.1.300): system prompt is inferred, inline sidechains become a subagent', async () => {
  const s = await parseClaudeSession(OLD);
  assert.equal(s.shapes.size, 0);
  assert.equal(s.calls.length, EXP.old.calls);
  assert.equal(s.subagents.length, 1);
  assert.equal(s.subagents[0].calls.length, EXP.old.sideCalls);
  const L = attribute(s);
  assert.equal(L.totals.all, EXP.old.all);
  assert.equal(L.causes.reduce((a, c) => a + c.tokens, 0), EXP.old.all);
  const inferred = cause(L, 'unseen|');
  assert.match(inferred.label, /inferred/);
  assert.ok(Math.abs(L.calibration.B - EXP.old.hidden) < 50, `B=${L.calibration.B}`);
  assert.ok(cause(L, 'read|package.json'), '`cat package.json` counts as a file read');
});

test('Codex: token_count re-emissions are skipped and cached input is a cache read', async () => {
  const s = await parseCodexSession(CODEX);
  assert.equal(s.calls.length, EXP.codex.calls);
  const L = attribute(s);
  assert.equal(L.totals.read, EXP.codex.cached);
  assert.equal(L.totals.input, EXP.codex.input);
  assert.equal(L.totals.output, EXP.codex.output);
  assert.equal(L.causes.reduce((a, c) => a + c.tokens, 0), L.totals.all);
  assert.ok(Math.abs(L.calibration.B - EXP.codex.hidden) < 50, `B=${L.calibration.B}`);
  assert.ok(near(cause(L, 'shell|cargo test').tokens, EXP.codex.carried['cargo test']));
  assert.ok(near(cause(L, 'read|src/invoice.rs').tokens, EXP.codex.carried['invoice.rs']));
});

test('Codex: newer token_usage_record lines take over from token_count', async () => {
  const { writeFileSync } = await import('node:fs');
  const dir = tempDir('bw-');
  const p = join(dir, 'rollout-x.jsonl');
  const u = (i, c, o) => ({ input_tokens: i, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
  const lines = [
    { timestamp: '2026-11-30T10:00:00Z', type: 'session_meta', payload: { id: 'abc', cwd: '/x' } },
    { timestamp: '2026-11-30T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
    { timestamp: '2026-11-30T10:00:02Z', type: 'token_usage_record', payload: { response_id: 'r1', model: 'gpt-5.2-codex', usage: u(1000, 0, 10) } },
    { timestamp: '2026-11-30T10:00:02Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: u(1000, 0, 10), last_token_usage: u(1000, 0, 10) } } },
    { timestamp: '2026-11-30T10:00:03Z', type: 'token_usage_record', payload: { response_id: 'r2', model: 'gpt-5.2-codex', usage: u(1200, 1000, 20) } },
    { timestamp: '2026-11-30T10:00:03Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: u(2200, 1000, 30), last_token_usage: u(1200, 1000, 20) } } },
  ];
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n'));
  const L = attribute(await parseCodexSession(p));
  assert.equal(L.calls.length, 2);
  assert.equal(L.totals.input, 2200);
  assert.equal(L.totals.read, 1000);
  assert.deepEqual([...L.session.models], ['gpt-5.2-codex']);
});

test('the same response copied into two files is counted once when reading many sessions', async () => {
  const seen = new Set();
  const a = attribute(await parseClaudeSession(MAIN, { seenMsgIds: seen }));
  const b = attribute(await parseClaudeSession(MAIN, { seenMsgIds: seen }));
  assert.equal(b.calls.length, 0);
  assert.equal(b.session.duplicateCalls, EXP.claude.mainCalls);
  assert.equal(b.totals.all, 0);
  const merged = mergeLedgers([a, b]);
  assert.equal(merged.totals.all, EXP.claude.all);
  assert.equal(merged.causes.reduce((x, c) => x + c.tokens, 0), EXP.claude.all);
});

test('cost estimates come from the price table and add up', async () => {
  const prices = loadPrices();
  const L = attribute(await parseClaudeSession(MAIN), { prices });
  const sum = L.causes.reduce((a, c) => a + c.cost, 0);
  assert.ok(Math.abs(sum - L.totals.cost) < 1e-9);
  // hand check for Sonnet 4.5: read 0.30, write 3.75, input 3, output 15 per MTok (all 5m writes)
  const m = EXP.claude.main, sb = EXP.claude.sub;
  const want = ((m.read + sb.read) * 0.3 + (m.write + sb.write) * 3.75 + (m.fresh + sb.fresh) * 3 + (m.output + sb.output) * 15) / 1e6;
  assert.ok(Math.abs(L.totals.cost - want) < 1e-9, `${L.totals.cost} vs ${want}`);
  assert.equal(L.pricing.unpriced, 0);
  const cx = attribute(await parseCodexSession(CODEX), { prices });
  assert.deepEqual(cx.pricing.unpricedModels, ['gpt-5-codex']);
  assert.equal(cx.totals.cost, 0);
});

test('CRLF line endings and blank lines parse the same as LF', async () => {
  const { writeFileSync } = await import('node:fs');
  const dir = tempDir('bw-crlf-');
  const p = join(dir, `${EXP.old.id}.jsonl`);
  writeFileSync(p, readFileSync(OLD, 'utf8').split('\n').join('\r\n\r\n'));
  const a = attribute(await parseClaudeSession(OLD));
  const b = attribute(await parseClaudeSession(p));
  assert.equal(b.totals.all, a.totals.all);
  assert.equal(b.session.badLines, 0);
  assert.deepEqual(b.causes.map((c) => [c.key, c.tokens]), a.causes.map((c) => [c.key, c.tokens]));
});

test('garbage and empty files do not crash', async () => {
  const { writeFileSync } = await import('node:fs');
  const dir = tempDir('bw-junk-');
  const junk = join(dir, 'junk.jsonl');
  writeFileSync(junk, 'not json\n[1,2]\n{"type":"assistant","message":null}\n{"type":"assistant","message":{"id":"m1","usage":"x","content":"hi"}}\n');
  const L = attribute(await parseClaudeSession(junk));
  assert.equal(L.totals.all, 0);
  assert.equal(L.session.badLines, 2);
  const empty = join(dir, 'empty.jsonl');
  writeFileSync(empty, '');
  assert.equal(attribute(await parseClaudeSession(empty)).totals.all, 0);
  assert.equal(attribute(await parseCodexSession(empty)).totals.all, 0);
});

test('exact totals hold when content does not explain each request (scale far from 1, hidden content)', async () => {
  // Built in memory: visible content explains ~60% of some requests and ~300% of others, so the
  // proportional scaling and the hidden-content cause are both exercised.
  const { newSession, pushItem, pushCall } = await import('../src/session.js');
  const s = newSession('claude', 'mem');
  let prev = 0;
  const sizes = [4000, 9000, 1000, 30000, 2000, 500, 12000, 7000];
  sizes.forEach((chars, i) => {
    pushItem(s, { cat: 'shell', group: `cmd${i % 3}`, chars });
    const T = 3000 + Math.round((i % 2 ? 3 : 0.6) * 0.25 * sizes.slice(0, i + 1).reduce((a, b) => a + b, 0));
    const read = Math.min(prev, T);
    pushCall(s, { ts: new Date(Date.UTC(2026, 10, 30, 10, i)).toISOString(), model: 'claude-sonnet-4-5', fresh: 5, read, write5m: Math.max(0, T - read - 5), output: 40 + i });
    prev = T;
  });
  const L = attribute(s);
  const total = s.calls.reduce((a, c) => a + c.fresh + c.write5m + c.read + c.output, 0);
  assert.equal(L.totals.all, total);
  assert.ok(L.calls.some((c) => Math.abs(c.scale - 1) > 0.2));
  // requests the content explains less than 1/1.5 of are not inflated: the excess is "hidden"
  assert.ok(L.calls.every((c) => c.scale <= 1.5 + 1e-9), L.calls.map((c) => c.scale).join(','));
  const hidden = L.causes.find((c) => c.cat === 'hidden');
  assert.ok(hidden && hidden.exact > 0);
  assert.ok(L.confidence.hidden > 0 && L.confidence.worst);
  for (const kind of ['read', 'write', 'fresh', 'output']) {
    const sum = L.causes.reduce((a, c) => a + c[kind], 0);
    assert.ok(Math.abs(sum - L.totals[kind]) < 1e-6 * Math.max(1, L.totals[kind]), `${kind}: ${sum} vs ${L.totals[kind]}`);
  }
  assert.ok(Math.abs(L.causes.reduce((a, c) => a + c.exact, 0) - total) < 1e-6 * total);
  // per item: what the items got is what the requests' visible share was
  const itemSum = [...L.items.read, ...L.items.write, ...L.items.fresh].reduce((a, b) => a + b, 0);
  const visible = L.causes.filter((c) => c.items && c.items.length).reduce((a, c) => a + c.exact, 0);
  assert.ok(Math.abs(itemSum - visible) < 1e-6 * total);
});
