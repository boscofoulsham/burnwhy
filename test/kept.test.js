// Messages a compaction keeps in context (review round 5, R5-M1), the explicit /rewind marker
// (R5-L1) and the round-5 nits. Claude Code 2.1.33x compactions can keep the newest messages: the
// compact_boundary lists them in compactMetadata.preservedMessages {anchorUuid, uuids} or
// preservedSegment {headUuid, anchorUuid, tailUuid}, and they are not written again after it.
// "Summarize from here" keeps the older messages and puts the summary after them. Every case is
// compared with the generator's true token counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { parseClaudeSession } from '../src/claude.js';
import { attribute } from '../src/attribute.js';
import { renderSession, makeStyle } from '../src/render.js';
import { gen5, steps5 } from './review/round5-gen.js';
import { claudeGen, steps, setup, SONNET46, OPUS48 } from './review/round4-gen.js';
import { tmp, run } from './review/helpers.js';

const byLabel = (L, re) => L.causes.filter((c) => re.test(c.label)).reduce((x, c) => x + c.exact, 0);
const fixedOf = (L) => L.causes.filter((c) => /System prompt|tool definitions|Fixed context/.test(c.label)).reduce((x, c) => x + c.exact, 0);
const hiddenOf = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
const log = { k: 'tool', name: 'Bash', input: { command: 'cat build.log' }, chars: 60000, dens: 0.28, label: 'build.log' };

async function gen(opts) {
  const base = tmp('bw-kept-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const g = gen5({ home, cwd, ...opts });
  const s = await parseClaudeSession(g.file);
  const L = attribute(s);
  return { g, s, L, home, cwd, npm: byLabel(L, /^Shell: npm test/) / g.truth['npm test'], fixed: fixedOf(L) / g.truth.fixed, summary: byLabel(L, /Compaction summaries/) / g.truth.summary };
}

test('kept: a tail kept by preservedSegment only (no uuid list) is walked from tail to head', async () => {
  const base = await gen({ steps: steps5({ turn: { 5: [{ k: 'compact' }] } }) });
  for (const keepFrom of [4, 3, 2]) {
    const r = await gen({ steps: steps5({ turn: { [keepFrom]: [{ k: 'mark', name: 'k' }], 5: [{ k: 'compact', keep: 'k', segmentOnly: true }] } }) });
    assert.equal(r.L.totals.all, r.g.total);
    assert.equal(r.s.compactions.length, 1);
    assert.ok(Math.abs(r.npm / base.npm - 1) < 0.03, `keeping from turn ${keepFrom}: npm test ${r.npm.toFixed(3)}x (no tail kept: ${base.npm.toFixed(3)}x)`);
    assert.ok(r.fixed < 1.03 && r.summary < 1.2, `fixed ${r.fixed.toFixed(3)}x, summary ${r.summary.toFixed(3)}x`);
  }
});

test('kept: "Summarize from here" keeps the older messages before the summary (uuids, or segment only)', async () => {
  for (const segmentOnly of [false, true]) {
    const r = await gen({ steps: steps5({ turn: { 3: [{ k: 'mark', name: 'f' }], 5: [{ k: 'compact', from: 'f', segmentOnly }] } }) });
    assert.equal(r.L.totals.all, r.g.total);
    assert.ok(r.npm > 0.98 && r.npm < 1.1, `npm test ${r.npm.toFixed(3)}x`);
    assert.ok(r.fixed < 1.03 && r.summary < 1.2, `fixed ${r.fixed.toFixed(3)}x, summary ${r.summary.toFixed(3)}x`);
    assert.ok(r.L.confidence.hiddenShare < 0.005);
  }
});

// Before the fix the kept tail showed up as ~195k (9.4%) of "Fixed context not visible in the
// transcript" that does not exist. The generator has a true 300 tokens a request of fixed context
// outside the recorded shape (15k over 50 requests), so a small line is right.
test('kept: the CLI no longer reports the kept tail as fixed context the transcript does not show', async () => {
  const r = await gen({ steps: steps5({ turn: { 3: [{ k: 'mark', name: 'k' }], 5: [{ k: 'compact', keep: 'k' }] } }) });
  const out = run(['--top', '40'], { home: r.home, cwd: r.cwd });
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /1 compaction/);
  const line = /Fixed context not visible in the transcript\s+(\S+)\s+([\d.]+)%/.exec(out.out);
  assert.ok(!line || Number(line[2]) < 2, `fixed context not visible: ${line && line[1]} ${line && line[2]}%`);
  const j = JSON.parse(run(['--json'], { home: r.home, cwd: r.cwd }).out);
  const fx = j.causes.filter((c) => /Fixed context not visible/.test(c.label)).reduce((a, c) => a + c.tokens, 0);
  assert.ok(fx < 2.5 * 300 * r.g.calls.length, `fixed context not visible: ${fx} (true ${300 * r.g.calls.length})`);
});

test('kept: hidden content in a kept message stays in context after the compaction; not kept, it leaves', async () => {
  const ghost = { 17: [{ k: 'ghost', tok: 20000 }] };
  const none = await gen({ steps: steps5({ at: ghost }) });
  const kept = await gen({ steps: steps5({ turn: { 4: [{ k: 'mark', name: 'k' }], 5: [{ k: 'compact', keep: 'k' }] }, at: ghost }) });
  const gone = await gen({ steps: steps5({ turn: { 5: [{ k: 'compact' }] }, at: ghost }) });
  for (const [name, r] of Object.entries({ none, kept, gone })) {
    const found = hiddenOf(r.L) / r.g.truth.ghost;
    assert.ok(found > 0.75 && found < 0.82, `${name}: ${(100 * found).toFixed(1)}% of the hidden content found`);
    assert.equal(r.L.calibration.steps, 1, name);
  }
  assert.ok(kept.npm < 1.15 && kept.fixed < 1.08, `kept: npm test ${kept.npm.toFixed(3)}x, fixed ${kept.fixed.toFixed(3)}x`);
});

test('kept: a rewind to a message in a kept tail cuts there, with or without the marker', async () => {
  for (const persist of [true, false]) {
    const r = await gen({ steps: steps5({ turn: { 3: [{ k: 'mark', name: 'k' }], 4: [{ k: 'mark', name: 'a' }], 5: [{ k: 'compact', keep: 'k' }], 6: [{ k: 'rewind', name: 'a', inKept: true, persist }] }, at: { 17: [log] } }) });
    assert.equal(r.s.rewinds, 1);
    assert.equal(r.s.compactions.length, 1);
    assert.equal(r.L.totals.all, r.g.total);
    assert.ok(r.npm > 0.98 && r.npm < 1.1, `npm test ${r.npm.toFixed(3)}x`);
    assert.ok(r.summary < 1.2, `summary ${r.summary.toFixed(3)}x`);
    assert.ok(r.L.confidence.hiddenShare < 0.005);
  }
});

test('kept: a rewind to before a compaction is one rewind, not another compaction', async () => {
  const r = await gen({ steps: steps5({ turn: { 3: [{ k: 'mark', name: 'a' }], 4: [{ k: 'compact' }], 6: [{ k: 'rewind', name: 'a', aboveCompaction: true }] } }) });
  assert.equal(r.s.rewinds, 1);
  assert.equal(r.s.compactions.length, 1);
  const out = run([], { home: r.home, cwd: r.cwd });
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /1 rewind \(\/rewind or Esc Esc\)/);
  assert.match(out.out, /1 compaction\b/);
});

// Nit: a rewind to a message sent mid-turn (a queued_command attachment, not a typed prompt line).
// The 2.1.335 marker names it as cutUuid, so it is found; without the marker it is not (Limits).
test('kept: a rewind to a message sent mid-turn is found from the marker', async () => {
  const st = (persist) => steps5({ turn: { 5: [{ k: 'rewind', name: 'q', persist }] }, at: { 14: [{ k: 'mark', name: 'q' }, { k: 'queued' }], 15: [log] } });
  const r = await gen({ steps: st(true) });
  assert.equal(r.s.rewinds, 1);
  assert.equal(r.L.totals.all, r.g.total);
  assert.ok(r.npm > 0.98 && r.npm < 1.1, `npm test ${r.npm.toFixed(3)}x`);
  const old = await gen({ steps: st(false) });
  assert.equal(old.s.rewinds, 0, 'without the marker (builds before 2.1.335) it is not recognised');
});

test('kept: with the marker, a rewind to the very first prompt is found', async () => {
  const r = await gen({ steps: steps5({ turn: { 0: [{ k: 'mark', name: 'a' }], 3: [{ k: 'rewind', name: 'a' }] }, at: { 9: [log, log] } }) });
  assert.equal(r.s.rewinds, 1);
  assert.equal(r.L.totals.all, r.g.total);
  assert.ok(r.npm > 0.98 && r.npm < 1.1, `npm test ${r.npm.toFixed(3)}x`);
});

test('kept: a marker without cutUuid cuts after its leafUuid', async () => {
  const r = await gen({ steps: steps5({ turn: { 3: [{ k: 'mark', name: 'a' }], 5: [{ k: 'rewind', name: 'a', noCut: true }, { k: 'syscmd', name: 'model' }] }, at: { 13: [log, log] } }) });
  assert.equal(r.s.rewinds, 1);
  assert.ok(r.npm > 0.98 && r.npm < 1.1, `npm test ${r.npm.toFixed(3)}x`);
});

test('kept: a marker that names nothing in the context changes nothing', async () => {
  const base = await gen({ steps: steps5() });
  const r = await gen({ steps: steps5({ turn: { 3: [{ k: 'mark', name: 'a' }], 5: [{ k: 'rewind', name: 'a', persist: true, bogus: true }] } }) });
  // the generator's rewind also restores the context; here only the marker's effect is compared,
  // so the bogus marker (cutUuid and leafUuid unknown) must leave the rewind to the tree heuristic
  assert.equal(r.s.rewinds, 1);
  assert.ok(r.npm > 0.98 && r.npm < 1.1 && base.npm > 0.98, `npm test ${r.npm.toFixed(3)}x`);
});

// Nit: the footer said "came with or after a PDF or image" whenever a tokenizer switch was skipped,
// also when the hidden content in context was something else.
test('kept: the tokenizer footer names a PDF or image only when there was one', async () => {
  const at = (o) => steps({ at: o });
  const footer = async (st) => {
    const { home, cwd } = setup();
    const g = claudeGen({ home, cwd, steps: st });
    const L = attribute(await parseClaudeSession(g.file));
    return { L, text: renderSession(L, [], { top: 10, fixes: 0, big: 5000 }, makeStyle(false)) };
  };
  const ghost = await footer(at({ 10: [{ k: 'ghost', tok: 15000 }], 20: [{ k: 'model', model: OPUS48, mult: 1.3 }] }));
  assert.equal(ghost.L.calibration.tokenizerSwitches, 0);
  assert.equal(ghost.L.calibration.tokenizerSwitchesSkipped, 1);
  // builder, round 10: the reason is worded by what blocked the switch (R10-L1)
  assert.match(ghost.text, /came while content the transcript does not show was in context/);
  assert.doesNotMatch(ghost.text, /PDF or image/);
  const pdf = await footer(at({ 10: [{ k: 'pdf', pages: 20 }], 20: [{ k: 'model', model: OPUS48, mult: 1.3 }] }));
  assert.equal(pdf.L.calibration.tokenizerSwitchesSkipped, 1);
  assert.match(pdf.text, /came while a PDF or an image whose real size the transcript does not show was in context/);
  void SONNET46;
});
