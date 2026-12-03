// Numbers in the README's Limits section that came with the round-4 fixes, re-measured on the
// review's test session (test/review/round4-gen.js). The README rounds to whole percent; each is
// checked to within 1 point.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseClaudeSession } from '../src/claude.js';
import { attribute } from '../src/attribute.js';
import { claudeGen, steps, setup, SONNET46, OPUS48 } from './review/round4-gen.js';

const hiddenOf = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
const byLabel = (L, re) => L.causes.filter((c) => re.test(c.label)).reduce((x, c) => x + c.exact, 0);
const npmX = (r) => byLabel(r.L, /^Shell: npm test/) / r.g.truth['npm test'];
const at = (o) => steps({ at: o });
const near = (got, want, what) => assert.ok(Math.abs(got - want) <= 1, `${what}: README ${want}%, measured ${got.toFixed(1)}%`);

async function gen(opts, edit) {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, ...opts });
  if (edit) writeFileSync(g.file, edit(readFileSync(g.file, 'utf8')));
  return { g, L: attribute(await parseClaudeSession(g.file)) };
}

test('limits: tool search without a recorded request shape: small loads are spread over visible content, large ones found in part', async () => {
  const noShape = (t) => t.split('\n').filter((l) => !l.includes('"api-request-shape"')).join('\n');
  const want = { 1: [0, 8], 3: [0, 10], 5: [33, null], 8: [59, null] };
  for (const [n, [pct, npm]] of Object.entries(want)) {
    const r = await gen({ deferred: 20, steps: at({ 6: [{ k: 'toolsearch', names: [...Array(Number(n)).keys()] }] }) }, noShape);
    near(100 * hiddenOf(r.L) / r.g.truth['loaded tools'], pct, `${n} tools found`);
    if (npm !== null) near(100 * (npmX(r) - 1), npm, `${n} tools, npm test over-charge`);
  }
});

test('limits: a document with the only tokenizer switch takes the difference from the published ratio (R4-L1)', async () => {
  const a = await gen({ model: OPUS48, mult: 1.1, steps: at({ 20: [{ k: 'model', model: SONNET46, mult: 1 }, { k: 'pdf', pages: 10 }] }) });
  near(100 * hiddenOf(a.L) / a.g.truth.PDF, 124, 'Opus->Sonnet, 10 pages, true 1.1');
  const b = await gen({ steps: at({ 20: [{ k: 'model', model: OPUS48, mult: 1.1 }, { k: 'pdf', pages: 5 }] }) });
  near(100 * hiddenOf(b.L) / b.g.truth.PDF, 0, 'Sonnet->Opus, 5 pages, true 1.1');
});

test('limits: image-only PDF in context at a switch: npm test 12% under / 15% over (11% over when it scales)', async () => {
  const up = await gen({ steps: at({ 10: [{ k: 'pdf', pages: 20, unscaled: true }], 20: [{ k: 'model', model: OPUS48, mult: 1.3 }] }) });
  near(100 * (npmX(up) - 1), -12, 'to Opus 4.8');
  const down = await gen({ model: OPUS48, mult: 1.3, steps: at({ 10: [{ k: 'pdf', pages: 20, unscaled: true }], 20: [{ k: 'model', model: SONNET46, mult: 1 }] }) });
  near(100 * (npmX(down) - 1), 15, 'to Sonnet 4.6');
  const scaled = await gen({ model: OPUS48, mult: 1.3, steps: at({ 10: [{ k: 'pdf', pages: 20 }], 20: [{ k: 'model', model: SONNET46, mult: 1 }] }) });
  near(100 * (npmX(scaled) - 1), 11, 'to Sonnet 4.6, PDF scales');
  for (const r of [up, down, scaled]) assert.equal(r.L.calibration.tokenizerRatio, 1.3);
});

test('limits: a PDF in the first message and another after a compaction (R4-L3): 44% of the second found, rate unchanged', async () => {
  const both = steps({ at: { 20: [{ k: 'compact' }, { k: 'pdf', pages: 20 }] } });
  both.splice(1, 0, { k: 'pdf', pages: 30 });
  const first = steps({ at: { 20: [{ k: 'compact' }] } });
  first.splice(1, 0, { k: 'pdf', pages: 30 });
  const b = await gen({ steps: both });
  const f = await gen({ steps: first });
  const second = b.g.truth.PDF - f.g.truth.PDF;
  near(100 * byLabel(b.L, /Content the transcript does not show/) / second, 44, 'second PDF found');
  const none = await gen({ steps: steps() });
  assert.ok(Math.abs(b.L.calibration.k / none.L.calibration.k - 1) < 0.005, `k ${b.L.calibration.k} vs ${none.L.calibration.k}`);
});

test('limits: a PDF that arrives with a large tool output (R6-M1): found share, rate, over-charge and the note', async () => {
  const none = await gen({ steps: steps() });
  const logN = (chars) => ({ k: 'tool', name: 'Bash', input: { command: 'cat build.log' }, chars, dens: 0.28, label: 'build.log' });
  const want = [[40000, 10, 28, 21], [60000, 10, 0, 26], [60000, 20, 48, 27], [90000, 20, 24, 34]];
  for (const [chars, pages, pct, npm] of want) {
    const r = await gen({ steps: at({ 14: [logN(chars), { k: 'pdf', pages }] }) });
    const what = `${chars / 1000}k log, ${pages} pages`;
    near(100 * hiddenOf(r.L) / r.g.truth.PDF, pct, `${what}: found`);
    near(100 * (npmX(r) - 1), npm, `${what}: npm test over-charge`);
    assert.ok(Math.abs(r.L.calibration.k / none.L.calibration.k - 1) < 0.002, `${what}: k ${r.L.calibration.k} vs ${none.L.calibration.k}`);
    assert.ok(r.L.confidence.spreadShare >= 0.11 - 0.005 && r.L.confidence.spreadShare < 0.19 + 0.005, `${what}: spread ${r.L.confidence.spreadShare}`);
  }
});
