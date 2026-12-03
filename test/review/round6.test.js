// Independent review, round 6 (reviewing fbc6c38): compactions that keep messages (stacked, nested,
// "from here", partial lists), rewinds into kept tails and above compactions (with and without the
// 2.1.335 marker), and kept messages that carry PDFs. Every case is compared with the true context
// that round6-gen.js tracks line by line. Open findings are todo tests named after the finding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { parseClaudeSession } from '../../src/claude.js';
import { attribute } from '../../src/attribute.js';
import { gen6 } from './round6-gen.js';
import { steps5 } from './round5-gen.js';
import { tmp } from './helpers.js';

const byLabel = (L, re) => L.causes.filter((c) => re.test(c.label)).reduce((x, c) => x + c.exact, 0);
const fixedOf = (L) => L.causes.filter((c) => /System prompt|tool definitions|Fixed context/.test(c.label)).reduce((x, c) => x + c.exact, 0);
const hiddenOf = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
const mk = (name) => ({ k: 'mark', name });
const pdf = (pages) => ({ k: 'pdf', pages });
const logN = (chars) => ({ k: 'tool', name: 'Bash', input: { command: 'cat build.log' }, chars, dens: 0.28, label: 'build.log' });
const log = logN(60000);

async function gen(steps) {
  const base = tmp('bw-r6-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const g = gen6({ home, cwd, steps });
  const s = await parseClaudeSession(g.file);
  const L = attribute(s);
  const r = {
    g, s, L,
    npm: byLabel(L, /^Shell: npm test/) / g.truth['npm test'],
    fixed: fixedOf(L) / g.truth.fixed,
    summary: g.truth.summary ? byLabel(L, /Compaction summaries/) / g.truth.summary : null,
    pdf: g.truth.PDF ? hiddenOf(L) / g.truth.PDF : null,
  };
  assert.equal(L.totals.all, g.total, 'totals stay exact');
  return r;
}
const close = (r, what) => {
  assert.ok(r.npm > 0.98 && r.npm < 1.1, `${what}: npm test ${r.npm.toFixed(3)}x`);
  assert.ok(r.fixed > 0.97 && r.fixed < 1.04, `${what}: fixed part ${r.fixed.toFixed(3)}x`);
  if (r.summary !== null) assert.ok(r.summary > 0.95 && r.summary < 1.2, `${what}: summary ${r.summary.toFixed(3)}x`);
  if (r.pdf === null) assert.ok(r.L.confidence.hiddenShare < 0.005, `${what}: hidden share ${r.L.confidence.hiddenShare}`);
};

test('round6: stacked compactions that keep messages match the truth (a tail kept twice, from-here then up-to, three in a row)', async () => {
  const cases = {
    'two, each keeping a tail': { 3: [mk('k1')], 4: [{ k: 'compact', keep: 'k1' }], 6: [mk('k2')], 7: [{ k: 'compact', keep: 'k2' }] },
    'second keeps rows the first kept': { 3: [mk('k1')], 4: [{ k: 'compact', keep: 'k1' }], 6: [{ k: 'compact', keep: 'k1' }] },
    'same, segment only': { 3: [mk('k1')], 4: [{ k: 'compact', keep: 'k1', segmentOnly: true }], 6: [{ k: 'compact', keep: 'k1', segmentOnly: true }] },
    'keep, none, keep': { 2: [mk('k1')], 3: [{ k: 'compact', keep: 'k1' }], 5: [{ k: 'compact' }], 6: [mk('k3')], 8: [{ k: 'compact', keep: 'k3' }] },
    'from here, then up to': { 2: [mk('f')], 4: [{ k: 'compact', from: 'f' }], 6: [mk('k')], 7: [{ k: 'compact', keep: 'k' }] },
    'up to, then from here': { 3: [mk('k')], 4: [{ k: 'compact', keep: 'k' }], 6: [mk('f')], 7: [{ k: 'compact', from: 'f' }] },
  };
  for (const [name, turn] of Object.entries(cases)) {
    const r = await gen(steps5({ turn }));
    assert.equal(r.s.rewinds, 0, name);
    assert.equal(r.s.compactions.length, Object.values(turn).flat().filter((x) => x.k === 'compact').length, name);
    close(r, name);
  }
});

test('round6: a rewind into a kept tail cuts there, with the marker, with only leafUuid, or from the tree', async () => {
  const cases = {
    'tail kept once': { turn: { 3: [mk('k')], 4: [mk('a')], 5: [{ k: 'compact', keep: 'k' }], 7: [{ k: 'rewind', to: 'a', marker: 'M' }] }, at: { 17: [log] } },
    'tail kept twice': { turn: { 3: [mk('k1')], 4: [{ k: 'compact', keep: 'k1' }], 5: [mk('a')], 6: [{ k: 'compact', keep: 'k1' }], 8: [{ k: 'rewind', to: 'a', marker: 'M' }] }, at: { 21: [log] } },
    'from here (kept rows before the summary)': { turn: { 2: [mk('a')], 3: [mk('f')], 5: [{ k: 'compact', from: 'f' }], 7: [{ k: 'rewind', to: 'a', marker: 'M' }] }, at: { 9: [log] } },
    'first prompt after the compaction': { turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }, mk('a')], 7: [{ k: 'rewind', to: 'a', marker: 'M' }] }, at: { 21: [log] } },
  };
  for (const [name, o] of Object.entries(cases)) {
    for (const marker of [true, 'noCut', false]) {
      const st = steps5(o);
      for (const x of st) if (x.k === 'rewind') x.marker = marker;
      const r = await gen(st);
      assert.equal(r.s.rewinds, 1, `${name}, marker ${marker}`);
      close(r, `${name}, marker ${marker}`);
    }
  }
});

test('round6: a cloud-session rewind above a compaction (marker, new boundary, marker again) is one rewind and keeps the right rows', async () => {
  for (const cloud of [true, 'twice']) {
    const one = await gen(steps5({ turn: { 3: [mk('a')], 4: [{ k: 'compact' }], 6: [{ k: 'rewind', to: 'a', cloud }] } }));
    assert.equal(one.s.rewinds, 1);
    assert.equal(one.s.compactions.length, 1);
    close(one, `one compaction, ${cloud}`);
    // the rewound-to point is after an earlier compaction that kept a tail: only the rows after that
    // boundary are kept by the new one
    const two = await gen(steps5({ turn: { 2: [mk('k0')], 3: [{ k: 'compact', keep: 'k0' }], 4: [mk('a')], 6: [{ k: 'compact' }], 8: [{ k: 'rewind', to: 'a', cloud }] } }));
    assert.equal(two.s.rewinds, 1);
    assert.equal(two.s.compactions.length, 2);
    close(two, `two compactions, ${cloud}`);
  }
});

test('round6: a PDF in a kept tail is found once, carried while kept, and leaves when not kept or rewound away', async () => {
  const none = await gen(steps5({ at: { 14: [pdf(20)] } }));
  const cases = {
    kept: { turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }] }, at: { 14: [pdf(20)] } },
    'kept by two compactions': { turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }], 7: [{ k: 'compact', keep: 'k' }] }, at: { 14: [pdf(20)] } },
    'not kept': { turn: { 4: [mk('k')], 5: [{ k: 'compact', keep: 'k' }] }, at: { 14: [pdf(20)] } },
    'no tail kept': { turn: { 5: [{ k: 'compact' }] }, at: { 14: [pdf(20)] } },
    'kept, then rewound away': { turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }], 7: [{ k: 'rewind', to: 'a' }] }, at: { 14: [mk('a'), pdf(20)] } },
  };
  for (const [name, o] of Object.entries(cases)) {
    const r = await gen(steps5(o));
    // the truth counts the PDF only on requests that carried it, so the found share is comparable
    assert.ok(Math.abs(r.pdf - none.pdf) < 0.02, `${name}: ${(100 * r.pdf).toFixed(1)}% found (no compaction: ${(100 * none.pdf).toFixed(1)}%)`);
    assert.ok(r.pdf < 1, `${name}: never more than the PDF`);
    assert.equal(r.L.calibration.steps, 1, name);
    assert.ok(r.npm < 1.12 && r.fixed < 1.05, `${name}: npm test ${r.npm.toFixed(3)}x, fixed ${r.fixed.toFixed(3)}x`);
  }
});

test('round6: preserved lists: a uuid not in the file is skipped, preservedSegment alone works, an empty list keeps nothing (as Claude Code\'s loader does)', async () => {
  const turn = (o) => ({ 3: [mk('k')], 5: [{ k: 'compact', keep: 'k', ...o }] });
  const full = await gen(steps5({ turn: turn({}) }));
  close(full, 'full list');
  for (const [name, o] of Object.entries({ missing: { missing: true }, segment: { segmentOnly: true }, both: { both: true } })) {
    const r = await gen(steps5({ turn: turn(o) }));
    assert.ok(Math.abs(r.npm - full.npm) < 1e-6 && Math.abs(r.summary - full.summary) < 1e-6, name);
  }
  // a list that leaves out one kept row: only that row is missing, nothing else moves much
  const drop = await gen(steps5({ turn: turn({ drop: { at: 4, n: 1 } }) }));
  assert.ok(drop.npm < 1.12 && drop.fixed < 1.03, `drop: npm ${drop.npm.toFixed(3)}x fixed ${drop.fixed.toFixed(3)}x`);
  // Claude Code reads preservedMessages when it is there, even empty (rxr), so the segment is ignored
  const empty = await gen(steps5({ turn: turn({ empty: true, both: true }) }));
  const noMeta = await gen(steps5({ turn: turn({ noMeta: true }) }));
  assert.ok(Math.abs(empty.npm - noMeta.npm) < 1e-6);
});

// R6-M1. The step search starts from a rate fitted with the hidden content in it. When a PDF arrives
// in the same request as a lot of other new content (a 40-60k character tool output), that inflated
// rate puts the PDF under the bar, no step is found, and the loop that refits never runs: the PDF is
// 0% found and the whole session's rate is fitted 20-45% high, with every visible cause over-charged
// (npm test up to 1.53x) and no low-confidence note. Started at the true rate, the same session
// settles with the PDF partly found. Kept tails make it reachable in more sessions: a 20-page PDF
// with a 60k log is found (47%) with no compaction or a plain one, and 0% when a compaction keeps it.
test('round6: a PDF arriving with a large tool output does not knock the rate fit off', { todo: 'R6-M1' }, async () => {
  const ref = await gen(steps5());
  for (const [name, o] of Object.entries({
    'no compaction, 40k log, 10 pages': { at: { 14: [logN(40000), pdf(10)] } },
    'kept tail, 60k log, 20 pages': { turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }] }, at: { 14: [logN(60000), pdf(20)] } },
  })) {
    const r = await gen(steps5(o));
    assert.ok(Math.abs(r.L.calibration.k / ref.L.calibration.k - 1) < 0.05, `${name}: rate ${r.L.calibration.k.toFixed(4)} (no PDF: ${ref.L.calibration.k.toFixed(4)})`);
    assert.ok(r.pdf > 0.2, `${name}: ${(100 * r.pdf).toFixed(1)}% of the PDF found`);
  }
});

// R6-L1. For the first request after a compaction, everything in the stretch's first request beyond
// the reference start counts as "other new content" for the document bar, and that now includes the
// kept tail. A PDF in the first message after a compaction that keeps one or two turns is found
// 71% / 54% (20 pages) and 36% (10 pages), against 88% / 75% when the compaction keeps nothing
// (README: "a 20-page PDF in the first message after a compaction: 92%").
test('round6: a PDF in the first message after a compaction that keeps messages is found as after one that does not', { todo: 'R6-L1' }, async () => {
  const plain = await gen(steps5({ turn: { 5: [{ k: 'compact' }, pdf(20)] } }));
  for (const from of [4, 3]) {
    const r = await gen(steps5({ turn: { [from]: [mk('k')], 5: [{ k: 'compact', keep: 'k' }, pdf(20)] } }));
    assert.ok(r.pdf > plain.pdf - 0.05, `keeping from turn ${from}: ${(100 * r.pdf).toFixed(1)}% found (plain compaction: ${(100 * plain.pdf).toFixed(1)}%)`);
  }
});

// R6-L2. Without the marker (builds before 2.1.335), a rewind to the first message a compaction kept
// is not recognised: kept rows keep their original parentUuid (Claude Code relinks the first one to
// the anchor only in memory, oxr), so the abandoned prompt does not hang off the new prompt's parent.
test('round6: without the marker, a rewind to the first kept message is found', { todo: 'R6-L2' }, async () => {
  const r = await gen(steps5({ turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }], 7: [{ k: 'rewind', to: 'k', marker: false }] }, at: { 13: [log] } }));
  assert.equal(r.s.rewinds, 1);
  close(r, 'first kept, no marker');
});

// R6-L3. A rewind above a compaction. (a) In cloud sessions Claude Code writes the marker, the new
// boundary, then the same marker again (Tq). If a row with content sits between the last kept
// message (leafUuid) and the cut, the second marker cuts it from the kept rows and counts a second
// rewind. (b) The new boundary is only written when iC() (CLAUDE_CODE_REMOTE) holds; with the marker
// alone, the context stays as it was before the rewind (summary charged 3.6x). Whether a local
// session can rewind above a compaction at all is not confirmed.
test('round6: a second marker after the boundary of a rewind above a compaction changes nothing', { todo: 'R6-L3' }, async () => {
  const r = await gen(steps5({ turn: { 3: [{ k: 'attach', type: 'hook_additional_context', chars: 3000 }, mk('a')], 4: [{ k: 'compact' }], 6: [{ k: 'rewind', to: 'a', cloud: 'twice' }] } }));
  assert.equal(r.s.rewinds, 1);
  close(r, 'cloud, twice, attachment before the cut');
});

test('round6: a marker-only rewind above a compaction restores the context', { todo: 'R6-L3' }, async () => {
  const r = await gen(steps5({ turn: { 3: [mk('a')], 4: [{ k: 'compact' }], 6: [{ k: 'rewind', to: 'a' }] } }));
  assert.equal(r.s.rewinds, 1);
  close(r, 'marker only');
});
