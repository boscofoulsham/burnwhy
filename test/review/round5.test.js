// Independent review, round 5 (reviewing 3bb9390): /rewind detection on transcripts in the order
// Claude Code 2.1.33x writes them, branches that are not rewinds, compactions that keep a recent
// tail, and Codex context-window resets. Open findings are todo tests named after the finding.
// (Builder, after round 5: R5-M1 and R5-L1 are fixed and their tests no longer todo; more cases
// are in test/kept.test.js.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { parseClaudeSession } from '../../src/claude.js';
import { parseCodexSession } from '../../src/codex.js';
import { attribute } from '../../src/attribute.js';
import { findMisses } from '../../src/patterns.js';
import { gen5, steps5 } from './round5-gen.js';
import { tmp, writeJsonl, run } from './helpers.js';

const byLabel = (L, re) => L.causes.filter((c) => re.test(c.label)).reduce((x, c) => x + c.exact, 0);
const fixedOf = (L) => L.causes.filter((c) => /System prompt|tool definitions|Fixed context/.test(c.label)).reduce((x, c) => x + c.exact, 0);
const log = { k: 'tool', name: 'Bash', input: { command: 'cat build.log' }, chars: 60000, dens: 0.28, label: 'build.log' };

async function gen(opts) {
  const base = tmp('bw-review5-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const g = gen5({ home, cwd, ...opts });
  const s = await parseClaudeSession(g.file);
  const L = attribute(s);
  return { g, s, L, home, cwd, npm: byLabel(L, /^Shell: npm test/) / g.truth['npm test'], fixed: fixedOf(L) / g.truth.fixed };
}

// a rewind to turn 3's prompt from turn 5 abandons turns 3 and 4, with two 60k-character logs
const rewound = (mid = [], rew = {}) => steps5({ turn: { 3: [{ k: 'mark', name: 'a' }], 5: [{ k: 'rewind', name: 'a', ...rew }, ...mid] }, at: { 13: [log, log] } });

test('round5: a rewind written the 2.1.33x way (attachments after the prompt, last-prompt rewound marker) is found', async () => {
  for (const rew of [{}, { persist: false }]) {
    const r = await gen({ steps: rewound([], rew) });
    assert.equal(r.s.rewinds, 1);
    assert.equal(r.L.totals.all, r.g.total);
    assert.ok(r.npm > 0.98 && r.npm < 1.1, `npm test ${r.npm.toFixed(3)}x`);
    assert.ok(r.L.confidence.hiddenShare < 0.005);
    assert.equal(findMisses(r.L.calls).length, 0);
  }
});

test('round5: branches that are not rewinds change nothing (local commands, interrupts, resumes, parallel calls, sidechains)', async () => {
  const base = await gen({ steps: steps5() });
  const cases = {
    'slash command as user lines': steps5({ turn: { 3: [{ k: 'slash', name: 'context' }], 6: [{ k: 'slash', name: 'cost' }] } }),
    'slash command as a system line': steps5({ turn: { 3: [{ k: 'syscmd', name: 'model' }], 6: [{ k: 'syscmd', name: 'cost' }] } }),
    'interrupt mid-turn': steps5({ at: { 14: [{ k: 'interrupt' }] } }),
    'interrupt at a turn end': steps5({ turn: { 4: [{ k: 'interrupt' }] } }),
    'resumed twice': steps5({ turn: { 4: [{ k: 'resume' }], 7: [{ k: 'resume', system: true }] } }),
    'in-file sidechain': steps5({ at: { 9: [{ k: 'side' }], 22: [{ k: 'side' }] } }),
  };
  for (const [name, st] of Object.entries(cases)) {
    const r = await gen({ steps: st });
    assert.equal(r.s.rewinds, 0, name);
    assert.ok(Math.abs(r.npm / base.npm - 1) < 0.005, `${name}: npm test ${r.npm.toFixed(3)} vs ${base.npm.toFixed(3)}`);
  }
  const par = await gen({ steps: steps5({ at: { 9: [{ k: 'par' }], 10: [{ k: 'par' }], 21: [{ k: 'par' }] } }) });
  assert.equal(par.s.rewinds, 0, 'parallel tool calls');
  assert.ok(par.L.confidence.hiddenShare < 1e-9);
});

test('round5: rewinds are found with parallel calls on either side, after a resume, and across an interrupt', async () => {
  const cases = {
    'parallel calls in the abandoned branch': steps5({ turn: { 3: [{ k: 'mark', name: 'a' }], 5: [{ k: 'rewind', name: 'a' }] }, at: { 13: [{ k: 'par' }, log, { k: 'par' }, log] } }),
    'parallel calls in the kept part': steps5({ turn: { 3: [{ k: 'mark', name: 'a' }], 5: [{ k: 'rewind', name: 'a' }] }, at: { 9: [{ k: 'par' }], 11: [{ k: 'par' }], 13: [log, log] } }),
    'rewound-to turn follows a resume': steps5({ turn: { 3: [{ k: 'resume', system: true }, { k: 'mark', name: 'a' }], 5: [{ k: 'rewind', name: 'a' }] }, at: { 13: [log, log] } }),
    'abandoned branch has an interrupt': steps5({ turn: { 3: [{ k: 'mark', name: 'a' }], 5: [{ k: 'rewind', name: 'a' }] }, at: { 13: [log, { k: 'interrupt' }], 14: [log] } }),
  };
  for (const [name, st] of Object.entries(cases)) {
    const r = await gen({ steps: st });
    assert.equal(r.s.rewinds, 1, name);
    assert.equal(r.L.totals.all, r.g.total, name);
    assert.ok(r.npm > 0.98 && r.npm < 1.1, `${name}: npm test ${r.npm.toFixed(3)}x`);
  }
});

// R5-L1: the rewind is recognised only when the next typed prompt hangs directly off the kept
// message. Anything with a uuid written in between (a local command, which 2.1.33x records as a
// system line; an attachment Claude Code appends at the rewind) hides it, and the session is
// replayed as before the round-4 fix. 2.1.335 also writes an explicit
// {type:"last-prompt", leafUuid, rewound:true, cutUuid} line at every rewind, which is not read.
test('round5: a rewind followed by a local command before the next prompt is found', async () => {
  for (const mid of [[{ k: 'syscmd', name: 'model' }], [{ k: 'slash', name: 'context' }]]) {
    const r = await gen({ steps: rewound(mid) });
    assert.equal(r.s.rewinds, 1);
    assert.ok(r.npm > 0.98 && r.npm < 1.1, `npm test ${r.npm.toFixed(3)}x`);
  }
});

test('round5: a rewind where Claude Code appends an attachment to the kept conversation is found', async () => {
  const r = await gen({ steps: rewound([], { appendAttachment: true }) });
  assert.equal(r.s.rewinds, 1);
  assert.ok(r.npm > 0.98 && r.npm < 1.1, `npm test ${r.npm.toFixed(3)}x`);
});

// R5-M1: Claude Code 2.1.33x compactions can keep the newest rounds in context: the
// compact_boundary lists them in compactMetadata.preservedMessages {anchorUuid, uuids} /
// preservedSegment {headUuid, anchorUuid, tailUuid}, and they are not written again after it (the
// loader reads them back from before the boundary). Auto (reactive) compaction keeps the newest
// round(s); "Summarize up to here" / "Summarize from here" and a /rewind above a compaction write
// the same metadata. burnwhy drops everything before the boundary.
test('round5: messages a compaction keeps (preservedMessages) stay in context', async () => {
  const base = await gen({ steps: steps5({ turn: { 5: [{ k: 'compact' }] } }) });
  for (const keepFrom of [4, 3, 2]) {
    const r = await gen({ steps: steps5({ turn: { [keepFrom]: [{ k: 'mark', name: 'k' }], 5: [{ k: 'compact', keep: 'k' }] } }) });
    assert.equal(r.L.totals.all, r.g.total);
    assert.ok(Math.abs(r.npm / base.npm - 1) < 0.03, `keeping from turn ${keepFrom}: npm test ${r.npm.toFixed(3)}x true (no tail kept: ${base.npm.toFixed(3)}x)`);
    assert.ok(r.fixed < 1.03, `keeping from turn ${keepFrom}: fixed part ${r.fixed.toFixed(3)}x true`);
  }
});

test('round5: a rewind above a compaction (2.1.335 writes a boundary that keeps the rest) keeps the kept messages', async () => {
  const r = await gen({ steps: steps5({ turn: { 3: [{ k: 'mark', name: 'a' }], 4: [{ k: 'compact' }], 6: [{ k: 'rewind', name: 'a', aboveCompaction: true }] } }) });
  assert.ok(r.npm > 0.98 && r.npm < 1.1, `npm test ${r.npm.toFixed(3)}x`);
  assert.ok(r.fixed < 1.03, `fixed part ${r.fixed.toFixed(3)}x true`);
});

test('round5: the CLI reports a 2.1.33x rewind', async () => {
  const r = await gen({ steps: rewound() });
  const out = run([], { home: r.home, cwd: r.cwd });
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /1 rewind \(\/rewind or Esc Esc\)/);
});

// ================================================================ Codex context-window resets

const cx = (type, payload, timestamp) => ({ timestamp, type, payload });
const B0 = Date.parse('2026-11-30T09:00:00Z');
const iso = (sec) => new Date(B0 + sec * 1000).toISOString();
const cu = (input, output) => ({ input_tokens: input, cached_input_tokens: Math.round(input * 0.9), output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
const WINDOW = 272000;
function thread(L, tot, sec, plan) {
  let sum = 0;
  for (const st of plan) {
    sec += 4;
    if (st === 'reset') {
      for (const k of Object.keys(tot)) tot[k] = 0;
      tot.total_tokens = WINDOW;
      L.push(cx('event_msg', { type: 'token_count', info: { total_token_usage: { ...tot }, last_token_usage: { ...cu(0, 0), total_tokens: 1234 }, model_context_window: WINDOW } }, iso(sec)));
      L.push(cx('compacted', { message: 'x'.repeat(3000), replacement_history: [] }, iso(sec + 1)));
      continue;
    }
    const u = cu(st, 300);
    L.push(cx('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"cargo test"}', call_id: `c${sec}` }, iso(sec)));
    for (const k of Object.keys(tot)) tot[k] += u[k];
    L.push(cx('event_msg', { type: 'token_count', info: { total_token_usage: { ...tot }, last_token_usage: u, model_context_window: WINDOW } }, iso(sec)));
    L.push(cx('response_item', { type: 'function_call_output', call_id: `c${sec}`, output: 'o'.repeat(8000) }, iso(sec + 1)));
    sum += u.input_tokens + u.output_tokens;
  }
  return { sum, sec };
}

test('round5: Codex window resets: several in the parent, one in the child, first or last event, child continuing the totals', async () => {
  const cases = [
    ['two resets in the parent, child from 0', [200000, 210000, 'reset', 40000, 50000, 'reset', 30000, 35000], [9000, 12000], false],
    ['two resets in the parent, child continues the totals', [200000, 210000, 'reset', 40000, 50000, 'reset', 30000, 35000], [9000, 12000], true],
    ['child hits its own window after the replay', [200000, 'reset', 40000], [9000, 260000, 'reset', 20000, 25000], false],
    ["the parent's reset is its last event", [200000, 210000, 'reset'], [9000, 12000], false],
    ["the parent's reset is its first token event", ['reset', 40000, 50000], [9000, 12000], false],
    ["the child's first own event is a reset", [200000, 'reset', 40000], ['reset', 20000, 25000], false],
  ];
  let i = 0;
  for (const [name, pp, cp, cont] of cases) {
    i++;
    const home = tmp('bw-review5-cx-');
    const pid = `019ae5${i}0-0000-7000-8000-00000000000a`, cid = `019ae5${i}0-0000-7000-8000-00000000000b`;
    const day = join(home, '.codex', 'sessions', '2026', '11', '30');
    const P = [cx('session_meta', { id: pid, timestamp: iso(0), cwd: '/w/app', cli_version: '0.131.0', base_instructions: { text: 'i'.repeat(8000) } }, iso(0)), cx('turn_context', { cwd: '/w/app', model: 'gpt-5.1-codex' }, iso(1))];
    const ptot = cu(0, 0);
    const p = thread(P, ptot, 2, pp);
    writeJsonl(join(day, `rollout-2026-11-30T09-00-00-${pid}.jsonl`), P);
    const m = p.sec + 30;
    const C = [cx('session_meta', { id: cid, timestamp: iso(m), cwd: '/w/app', source: { subagent: { thread_spawn: { parent_thread_id: pid, depth: 1, agent_role: 'worker' } } } }, iso(m))];
    P.slice(1).forEach((l, j) => C.push({ ...l, timestamp: iso(m + 0.001 * (j + 1)) }));
    const c = thread(C, cont ? { ...ptot } : cu(0, 0), m + 10, cp);
    const cf = writeJsonl(join(day, `rollout-2026-11-30T09-30-00-${cid}.jsonl`), C);
    assert.equal(attribute(await parseCodexSession(cf)).totals.all, c.sum, `${name}: child alone`);
    const r = run(['--days', '1', '--agent', 'codex', '--json'], { home, cwd: home });
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).totals.all, p.sum + c.sum, `${name}: --days`);
  }
});
