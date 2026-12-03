// /rewind forks (review round 4, R4-M1). Claude Code transcripts are a tree (uuid / parentUuid).
// A rewind is a typed prompt whose parent already has another typed prompt below it; the messages
// below the abandoned prompt leave the context. Other branches (parallel tool calls, compaction
// replays) are not rewinds and must change nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseClaudeSession } from '../src/claude.js';
import { attribute } from '../src/attribute.js';
import { findMisses } from '../src/patterns.js';
import { claudeGen, steps, setup } from './review/round4-gen.js';
import { writeJsonl, tmp, run } from './review/helpers.js';

const byLabel = (L, re) => L.causes.filter((c) => re.test(c.label)).reduce((x, c) => x + c.exact, 0);
const hiddenOf = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
const at = (o) => steps({ at: o });

async function gen(opts) {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, ...opts });
  return { g, L: attribute(await parseClaudeSession(g.file)), home, cwd };
}

const log = { k: 'tool', name: 'Bash', input: { command: 'cat build.log' }, chars: 60000, dens: 0.28, label: 'build.log' };

test('rewind: abandoned output is charged only up to the rewind, totals stay exact, and the report says so', async () => {
  const { g, L, home, cwd } = await gen({ steps: at({ 10: [{ k: 'mark', name: 'a' }, { k: 'prompt', chars: 300 }, log, log], 20: [{ k: 'rewind', name: 'a' }, { k: 'prompt', chars: 300 }] }) });
  assert.equal(L.session.rewinds, 1);
  assert.equal(L.totals.all, g.total);
  assert.equal(L.causes.reduce((a, c) => a + c.tokens, 0), g.total);
  const got = byLabel(L, /build\.log/) / g.truth['build.log'];
  assert.ok(got > 0.9 && got < 1.15, `build.log ${got.toFixed(2)}x true`);
  const npm = byLabel(L, /^Shell: npm test/) / g.truth['npm test'];
  assert.ok(npm > 0.95 && npm < 1.12, `npm test ${npm.toFixed(2)}x true`);
  assert.ok(Math.abs(L.calibration.k / 0.2992 - 1) < 0.05, `k ${L.calibration.k}`);
  assert.ok(L.confidence.hiddenShare < 0.005);
  // the first request after the rewind is smaller on purpose: not a cache miss
  assert.equal(findMisses(L.calls).length, 0);
  const text = run([], { home, cwd });
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /1 rewind \(\/rewind or Esc Esc\) took messages out of the context/);
  const j = JSON.parse(run(['--json'], { home, cwd }).out);
  assert.equal(j.calibration.rewinds, 1);
});

test('rewind: a PDF before the rewind point is still carried, one in the abandoned branch is not', async () => {
  const { g, L } = await gen({ steps: at({ 5: [{ k: 'pdf', pages: 20 }], 10: [{ k: 'mark', name: 'a' }, { k: 'prompt', chars: 300 }], 12: [{ k: 'pdf', pages: 15 }], 20: [{ k: 'rewind', name: 'a' }, { k: 'prompt', chars: 300 }] }) });
  // g.truth.PDF counts each PDF only while it is in context
  const f = hiddenOf(L) / g.truth.PDF;
  assert.ok(f > 0.8 && f < 1, `found ${(100 * f).toFixed(0)}% of the PDFs' real tokens`);
  assert.equal(L.calibration.steps, 2);
  const npm = byLabel(L, /^Shell: npm test/) / g.truth['npm test'];
  assert.ok(npm > 0.95 && npm < 1.2, `npm test ${npm.toFixed(2)}x`);
});

test('rewind: hidden content that came with the abandoned prompt is not carried after the rewind', async () => {
  // the step's place in the history is before the rewind point; the content itself is not
  const { g, L } = await gen({ steps: at({ 10: [{ k: 'mark', name: 'a' }, { k: 'prompt', chars: 300 }, { k: 'ghost', tok: 15000 }], 20: [{ k: 'rewind', name: 'a' }, { k: 'prompt', chars: 300 }] }) });
  assert.equal(L.calibration.steps, 1);
  const f = hiddenOf(L) / g.truth.ghost;
  assert.ok(f > 0.4 && f < 1.05, `charged ${(100 * f).toFixed(0)}% of the hidden content's real tokens`);
});

test('rewind: a PDF sent right after a rewind is found', async () => {
  const { g, L } = await gen({ steps: at({ 10: [{ k: 'mark', name: 'a' }, { k: 'prompt', chars: 300 }, log], 20: [{ k: 'rewind', name: 'a' }, { k: 'prompt', chars: 300 }, { k: 'pdf', pages: 15 }] }) });
  assert.equal(L.calibration.steps, 1);
  const f = hiddenOf(L) / g.truth.PDF;
  assert.ok(f > 0.8 && f < 1, `found ${(100 * f).toFixed(0)}%`);
});

test('rewind: two rewinds to the same point, and a rewind inside a rewound branch', async () => {
  for (const o of [
    { 8: [{ k: 'mark', name: 'a' }, { k: 'prompt', chars: 300 }, log], 14: [{ k: 'rewind', name: 'a' }, { k: 'prompt', chars: 300 }, log], 20: [{ k: 'rewind', name: 'a' }, { k: 'prompt', chars: 300 }] },
    { 8: [{ k: 'mark', name: 'a' }, { k: 'prompt', chars: 300 }, log], 14: [{ k: 'rewind', name: 'a' }, { k: 'mark', name: 'b' }, { k: 'prompt', chars: 300 }, log], 20: [{ k: 'rewind', name: 'b' }, { k: 'prompt', chars: 300 }] },
  ]) {
    const { g, L } = await gen({ steps: at(o) });
    assert.equal(L.session.rewinds, 2);
    assert.equal(L.totals.all, g.total);
    const got = byLabel(L, /build\.log/) / g.truth['build.log'];
    assert.ok(got > 0.85 && got < 1.15, `build.log ${got.toFixed(2)}x true`);
    assert.ok(L.confidence.hiddenShare < 0.005, `hidden ${L.confidence.hiddenShare}`);
  }
});

test('rewind: the rewind marker is reproducible without the generator (hand-written tree)', async () => {
  const sid = 'aaaaaaaa-0000-4000-8000-000000000001';
  const d = tmp('bw-rw-');
  const f = join(d, `${sid}.jsonl`);
  const T = (s) => new Date(Date.parse('2026-12-01T10:00:00Z') + s * 1000).toISOString();
  const u = (uuid, parentUuid, sec, content, extra = {}) => ({ type: 'user', uuid, parentUuid, sessionId: sid, timestamp: T(sec), message: { role: 'user', content }, ...extra });
  const a = (uuid, parentUuid, sec, id, content, input) => ({ type: 'assistant', uuid, parentUuid, sessionId: sid, timestamp: T(sec), message: { id, role: 'assistant', model: 'claude-sonnet-4-6', content, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 } } });
  const big = 'x'.repeat(40000);
  const lines = [
    u('p1', null, 0, 'first question'),
    a('a1', 'p1', 1, 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], 1000),
    u('r1', 'a1', 2, [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]),
    a('a1b', 'r1', 3, 'm2', [{ type: 'text', text: 'done' }], 1100),
    u('p2', 'a1b', 4, 'print the whole log'),
    a('a2', 'p2', 5, 'm3', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'cat big.log' } }], 1200),
    u('r2', 'a2', 6, [{ type: 'tool_result', tool_use_id: 't2', content: big }]),
    a('a2b', 'r2', 7, 'm4', [{ type: 'text', text: 'long log' }], 11300),
    // /rewind to p2, then a new prompt: its parent is a1b, the parent of the abandoned p2
    u('p3', 'a1b', 60, 'just the errors please'),
    a('a3', 'p3', 61, 'm5', [{ type: 'text', text: 'two errors' }], 1150),
  ];
  writeJsonl(f, lines);
  const s = await parseClaudeSession(f);
  assert.equal(s.rewinds, 1);
  const L = attribute(s);
  const log = byLabel(L, /cat big\.log|big\.log/);
  // charged on m4 only (~10k), not again on m5
  assert.ok(log > 8000 && log < 11000, `big.log ${Math.round(log)}`);
});

test('rewind: branches that are not rewinds change nothing (parallel tool calls, compaction replays, stale parents)', async () => {
  const sid = 'aaaaaaaa-0000-4000-8000-000000000002';
  const d = tmp('bw-rw-');
  const T = (s) => new Date(Date.parse('2026-12-01T10:00:00Z') + s * 1000).toISOString();
  const u = (uuid, parentUuid, sec, content, extra = {}) => ({ type: 'user', uuid, parentUuid, sessionId: sid, timestamp: T(sec), message: { role: 'user', content }, ...extra });
  const a = (uuid, parentUuid, sec, id, content, input) => ({ type: 'assistant', uuid, parentUuid, sessionId: sid, timestamp: T(sec), message: { id, role: 'assistant', model: 'claude-sonnet-4-6', content, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 } } });
  const out = 'y'.repeat(20000);
  const lines = [
    u('p1', null, 0, 'run both'),
    // parallel tool calls: the first result and the second tool_use are recorded as siblings
    a('a1', 'p1', 1, 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], 1000),
    a('a1x', 'a1', 1, 'm1', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm run lint' } }], 1000),
    u('r1', 'a1', 2, [{ type: 'tool_result', tool_use_id: 't1', content: out }]),
    u('r2', 'r1', 2, [{ type: 'tool_result', tool_use_id: 't2', content: out }]),
    { type: 'progress', uuid: 'g1', parentUuid: 'a1x', sessionId: sid, timestamp: T(2), data: {} },
    a('a2', 'r2', 3, 'm2', [{ type: 'text', text: 'both ran' }], 11000),
    // the next prompt hangs off a2 while the last line written is a progress line elsewhere
    { type: 'progress', uuid: 'g2', parentUuid: 'g1', sessionId: sid, timestamp: T(4), data: {} },
    u('p2', 'a2', 5, 'now fix lint'),
    a('a3', 'p2', 6, 'm3', [{ type: 'text', text: 'fixed' }], 11100),
    // a replay of p2 (new uuid, same parent and timestamp), as compaction writes them
    u('p2r', 'a2', 5, 'now fix lint'),
    a('a4', 'p2r', 7, 'm4', [{ type: 'text', text: 'again' }], 11200),
  ];
  const f = writeJsonl(join(d, `${sid}.jsonl`), lines);
  const s = await parseClaudeSession(f);
  assert.equal(s.rewinds, 0);
  assert.ok(!s.timeline.some((e) => e.t === 'rewind'));
});

test('rewind: a prompt that points back across a compaction is not a rewind', async () => {
  const sid = 'aaaaaaaa-0000-4000-8000-000000000003';
  const d = tmp('bw-rw-');
  const T = (s) => new Date(Date.parse('2026-12-01T10:00:00Z') + s * 1000).toISOString();
  const u = (uuid, parentUuid, sec, content, extra = {}) => ({ type: 'user', uuid, parentUuid, sessionId: sid, timestamp: T(sec), message: { role: 'user', content }, ...extra });
  const a = (uuid, parentUuid, sec, id, input) => ({ type: 'assistant', uuid, parentUuid, sessionId: sid, timestamp: T(sec), message: { id, role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 } } });
  const lines = [
    u('p1', null, 0, 'one'),
    a('a1', 'p1', 1, 'm1', 1000),
    u('p2', 'a1', 2, 'two'),
    a('a2', 'p2', 3, 'm2', 1100),
    { type: 'system', subtype: 'compact_boundary', uuid: 'cb', parentUuid: null, logicalParentUuid: 'a2', sessionId: sid, timestamp: T(4), compactMetadata: { trigger: 'manual', preTokens: 1100 } },
    u('s1', 'cb', 4, 'summary', { isCompactSummary: true }),
    u('p3', 'a1', 9, 'three'),
    a('a3', 'p3', 10, 'm3', 900),
  ];
  const f = writeJsonl(join(d, `${sid}.jsonl`), lines);
  const s = await parseClaudeSession(f);
  assert.equal(s.rewinds, 0);
});
