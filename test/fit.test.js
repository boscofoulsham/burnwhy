// Review round 6 fixes that are not covered by the review's own tests (test/review/round6.test.js):
// the low-confidence notes for a fit that can't be trusted (R6-M1), the order kept messages go back
// in when they are found by walking preservedSegment, de-duplication of the preservedMessages list,
// and the sparkline's compaction mark. Sessions come from the review's generator, which tracks the
// true context line by line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { parseClaudeSession } from '../src/claude.js';
import { attribute } from '../src/attribute.js';
import { renderSession, sessionJson, makeStyle } from '../src/render.js';
import { gen6 } from './review/round6-gen.js';
import { steps5 } from './review/round5-gen.js';
import { tmp, writeJsonl } from './review/helpers.js';

const mk = (name) => ({ k: 'mark', name });
const pdf = (pages) => ({ k: 'pdf', pages });
const logN = (chars) => ({ k: 'tool', name: 'Bash', input: { command: 'cat build.log' }, chars, dens: 0.28, label: 'build.log' });
const hiddenOf = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
const footer = (L) => renderSession(L, [], { top: 10, fixes: 0, big: 5000 }, makeStyle(false));

async function gen(steps, edit = null) {
  const base = tmp('bw-fit-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const g = gen6({ home, cwd, steps });
  if (edit) {
    edit(g.lines);
    writeJsonl(g.file, g.lines);
  }
  const s = await parseClaudeSession(g.file);
  const L = attribute(s);
  assert.equal(L.totals.all, g.total, 'totals stay exact');
  return { g, s, L };
}

test('fit: a PDF that cannot be told apart from the tool output that came with it gets a low-confidence note', async () => {
  // a 10-page PDF in the same request as a 60k-character log: the log's own size is a bar the PDF
  // does not clear, so none of it is found; the rate is still fitted without it
  const ref = await gen(steps5());
  const r = await gen(steps5({ at: { 14: [logN(60000), pdf(10)] } }));
  assert.ok(Math.abs(r.L.calibration.k / ref.L.calibration.k - 1) < 0.01, `rate ${r.L.calibration.k} (no PDF: ${ref.L.calibration.k})`);
  assert.ok(r.L.confidence.spreadShare >= 0.05, `spread ${r.L.confidence.spreadShare}`);
  const text = footer(r.L);
  assert.match(text, /Low confidence: [\d.]+% of input \([\d.]+k tokens\) looks like content the transcript does not show/);
  assert.match(text, /spread over the visible causes/);
  const j = sessionJson(r.L, []);
  assert.equal(j.confidence.lowConfidence, true);
  assert.ok(j.confidence.spreadShare >= 0.05);
  assert.ok(Math.abs(j.confidence.tokensPerCharWithoutDocuments / r.L.calibration.k - 1) < 0.01);
  // with no PDF, and with a PDF that is found, there is no such note
  for (const [name, x] of [['no PDF', ref], ['20 pages alone', await gen(steps5({ at: { 14: [pdf(20)] } }))]]) {
    assert.ok(x.L.confidence.spreadShare < 0.05, `${name}: spread ${x.L.confidence.spreadShare}`);
    assert.doesNotMatch(footer(x.L), /looks like content the transcript does not show/, name);
  }
  assert.equal(sessionJson(ref.L, []).confidence.lowConfidence, false);
});

test('fit: the note names a fitted rate far from the rate on requests with no PDF or image', async () => {
  const r = await gen(steps5({ at: { 14: [pdf(20)] } }));
  assert.ok(Math.abs(r.L.confidence.rateShift) < 0.02, `shift ${r.L.confidence.rateShift}`);
  assert.doesNotMatch(footer(r.L), /Low confidence in the fitted rate/);
  // the same ledger with the clean rate 20% lower than the fitted one, and the shift significant
  const L = { ...r.L, confidence: { ...r.L.confidence, cleanK: r.L.calibration.k / 1.2, rateShift: 0.2, rateNote: true } };
  assert.match(footer(L), /Low confidence in the fitted rate: [\d.]+ chars\/token, against [\d.]+ on the requests before any PDF or image was in context/);
  assert.match(footer(L), /may be denser than the content before it .* or something the transcript does not show may have moved the rate/);
  assert.equal(sessionJson(L, []).confidence.lowConfidence, true);
  // a shift as large that is not significant (too few document-free increments) gets no note
  const Q = { ...r.L, confidence: { ...L.confidence, rateNote: false } };
  assert.doesNotMatch(footer(Q), /Low confidence in the fitted rate/);
  assert.equal(sessionJson(Q, []).confidence.rateLowConfidence, false);
});

// The kept messages a preservedSegment names are found by walking from its tail to its head, so the
// walk must be turned round: they go back in the order they were written, as with the uuid list.
test('fit: kept messages found by the segment walk go back in file order, the same as from the uuid list', async () => {
  const turn = (o) => ({ turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k', ...o }] } });
  const order = (s) => {
    const at = s.timeline.findIndex((e) => e.t === 'compact');
    return s.timeline.slice(at + 1).filter((e) => e.t === 'item' && e.kept).map((e) => e.i);
  };
  const list = await gen(steps5(turn({})));
  const seg = await gen(steps5(turn({ segmentOnly: true })));
  const a = order(list.s), b = order(seg.s);
  assert.ok(a.length > 5);
  assert.deepEqual(b, a);
  assert.deepEqual(a, [...a].sort((x, y) => x - y));
});

// Claude Code de-duplicates the list it writes; a list that repeats a uuid must not put the message
// back twice.
test('fit: a preservedMessages list that repeats uuids keeps each message once', async () => {
  const st = steps5({ turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }] } });
  const plain = await gen(st);
  const dup = await gen(st, (lines) => {
    const b = lines.find((o) => o.subtype === 'compact_boundary');
    const u = b.compactMetadata.preservedMessages.uuids;
    b.compactMetadata.preservedMessages.uuids = [...u, ...u.slice(0, 4), u[2]];
  });
  const kept = (s) => s.timeline.filter((e) => e.t === 'item' && e.kept).map((e) => e.i);
  assert.deepEqual(kept(dup.s), kept(plain.s));
  for (const c of plain.L.causes) {
    const d = dup.L.causes.find((x) => x.key === c.key);
    assert.ok(d && Math.abs(d.exact - c.exact) < 1e-6, c.label);
  }
});

test('fit: a rewind to before a compaction is not marked as a compaction on the sparkline', async () => {
  const plain = await gen(steps5({ turn: { 3: [mk('a')], 4: [{ k: 'compact' }] } }));
  const cloud = await gen(steps5({ turn: { 3: [mk('a')], 4: [{ k: 'compact' }], 6: [{ k: 'rewind', to: 'a', cloud: 'twice' }] } }));
  const local = await gen(steps5({ turn: { 3: [mk('a')], 4: [{ k: 'compact' }], 6: [{ k: 'rewind', to: 'a' }] } }));
  const n = (L) => L.calls.filter((c) => c.compacted).length;
  assert.equal(n(plain.L), 1);
  for (const r of [cloud, local]) {
    assert.equal(n(r.L), 1);
    assert.equal(r.L.calls.filter((c) => c.rewound).length, 1);
    assert.equal((footer(r.L).split('\n').find((l) => /c compacted/.test(l)) || '').replace(/ {2}! cache.*$/, '').replace(/[^c]/g, ''), 'c');
  }
  assert.ok(hiddenOf(local.L) < 1);
});

// The step search starts from the rate fitted on requests with no PDF or image in context. Started
// from the rate fitted on every request, small PDFs that each arrive with a very large tool output
// settle at a rate 4-5% too high (measured: 0.3122 and 0.3116 against 0.2989 with no PDF).
test('fit: small PDFs that arrive with very large tool outputs do not pull the rate up', async () => {
  const ref = await gen(steps5());
  const two = { 6: [logN(90000), pdf(3)], 9: [logN(90000), pdf(3)] };
  for (const [name, o] of [['no compaction', { at: two }], ['kept tail', { turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }] }, at: { 14: [logN(90000), pdf(3)], 17: [logN(90000), pdf(3)] } }]]) {
    const r = await gen(steps5(o));
    assert.ok(Math.abs(r.L.calibration.k / ref.L.calibration.k - 1) < 0.015, `${name}: rate ${r.L.calibration.k.toFixed(4)} (no PDF: ${ref.L.calibration.k.toFixed(4)})`);
  }
});

// A PDF in the first message after a compaction whose kept messages hold another PDF: the new one is
// placed at its own message (not at the kept one), so it stays when a later compaction keeps it and
// not the older one; and the kept PDF's jump is not counted again in the new one's.
test('fit: a new PDF next to a kept one is placed at its own message and measured without the kept one', async () => {
  const st = (withA) => steps5({ turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }, mk('k2'), pdf(20)], 7: [{ k: 'compact', keep: 'k2' }] }, at: withA ? { 13: [pdf(20)] } : {} });
  const one = await gen(st(false));
  const two = await gen(st(true));
  assert.equal(two.L.calibration.steps, 2);
  assert.ok(Math.abs(two.L.calibration.k / one.L.calibration.k - 1) < 0.01, `rate ${two.L.calibration.k.toFixed(4)} (one PDF: ${one.L.calibration.k.toFixed(4)})`);
  const found = (r) => hiddenOf(r.L) / r.g.truth.PDF;
  assert.ok(found(two) > 0.85 && found(two) < 1 && Math.abs(found(two) - found(one)) < 0.03, `found ${found(two).toFixed(3)} (one PDF: ${found(one).toFixed(3)})`);
  const npm = (r) => r.L.causes.filter((c) => /^Shell: npm test/.test(c.label)).reduce((a, c) => a + c.exact, 0) / r.g.truth['npm test'];
  assert.ok(npm(two) < 1.15, `npm test ${npm(two).toFixed(3)}x`);
});
