// The tokenizer note in the footer, for switches that could not be measured: the reason it gives
// for each kind of block, and where it says a difference from the published ratio goes
// (burnwhy.review11.md: R11-L1, and the branches R11-L2 found untested).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync } from 'node:fs';
import { parseClaudeSession } from '../src/claude.js';
import { attribute } from '../src/attribute.js';
import { renderSession, makeStyle } from '../src/render.js';
import { claudeGen, steps, setup, SONNET46, OPUS48 } from './review/round4-gen.js';
import { gen9, coding } from './review/round9-gen.js';
import { pngFile } from './review/round8-gen.js';
import { tmp } from './review/helpers.js';

const footer = (L) => renderSession(L, [], { top: 10, fixes: 0, big: 5000 }, makeStyle(false));
const hiddenOf = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
const at = (o) => steps({ at: o });
async function gen4(st, o = {}) {
  const { home, cwd } = setup();
  const g = claudeGen({ home, cwd, steps: st, ...o });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.totals.all, g.total);
  return L;
}
async function gen9L(o) {
  const base = tmp('bw-footer-');
  const home = join(base, 'home'), cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const g = gen9({ home, cwd, ...o });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.totals.all, g.total);
  return L;
}
const skips = (L) => {
  const c = L.calibration;
  return [c.tokenizerSwitchesSkipped, c.tokenizerSwitchesSkippedArrive, c.tokenizerSwitchesSkippedImage, c.tokenizerSwitchesSkippedDoc];
};
const PNG = pngFile(1280, 720, () => 0.5).toString('base64');
const MIXES = /the difference mixes with that content's own error, so it can raise or lower that content's share and the other causes' either way\./;

// R11-L1: hidden content (no image or PDF) carried into a switch to the newer tokenizer, at a true
// ratio below the published one. The footer used to say the difference "comes out of that content
// first"; instead more of it is found as hidden content than at the published ratio.
test('footer: hidden content in context at a switch: the difference is not said to come out of it (R11-L1)', async () => {
  const st = (mult) => at({ 10: [{ k: 'ghost', tok: 15000 }], 20: [{ k: 'model', model: OPUS48, mult }] });
  const at13 = await gen4(st(1.3));
  const L = await gen4(st(1.1));
  assert.deepEqual(skips(L), [1, 0, 0, 0]);
  assert.ok(hiddenOf(L) > hiddenOf(at13), `hidden ${Math.round(hiddenOf(L))} at 1.1 vs ${Math.round(hiddenOf(at13))} at 1.3`);
  const text = footer(L);
  assert.match(text, /\(the published ratio; the one switch came while content the transcript does not show was in context, so it could not be measured\)\. With that content already in context, the difference mixes/);
  assert.match(text, MIXES);
  assert.doesNotMatch(text, /comes out of that content first|mostly found as|The switch was/);
  // and the README says the same
  const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8').replace(/\s+/g, ' ');
  assert.doesNotMatch(readme, /not on what blocked it/);
  assert.match(readme, /When the published 1\.3 is used for a switch that came with an image or document, or while only images of unknown size were in context, where a difference from it goes depends on which way the switch went/);
  assert.match(readme, /When other content the transcript doesn't show was already in context at the switch \(a PDF sent earlier, say\), the difference mixes with that content's own error and can go either way, and the footer says that instead\./);
});

// R11-L2 (M3): a screenshot of known size in context is not a document or an image of unknown size
test('footer: a known-size screenshot plus hidden content in context is not called a PDF or image of unknown size', async () => {
  const L = await gen4(at({ 5: [{ k: 'shot', tok: 1196, data: PNG }], 10: [{ k: 'ghost', tok: 15000 }], 20: [{ k: 'model', model: OPUS48, mult: 1.3 }] }));
  assert.deepEqual(skips(L), [1, 0, 0, 0]);
  const text = footer(L);
  assert.match(text, /the one switch came while content the transcript does not show was in context, so it could not be measured/);
  assert.doesNotMatch(text, /PDF or an image/);
  // the same with the data cut off (size unknown): now it is named
  const u = await gen4(at({ 5: [{ k: 'shot', tok: 1196 }], 10: [{ k: 'ghost', tok: 15000 }], 20: [{ k: 'model', model: OPUS48, mult: 1.3 }] }));
  assert.deepEqual(skips(u), [1, 0, 0, 1]);
  assert.match(footer(u), /the one switch came while a PDF or an image whose real size the transcript does not show was in context/);
});

// R11-L2 (M17): one switch with a PDF in context and one with other hidden content: not every
// switch had a PDF or image, so none is named
test('footer: hidden content at one switch and a PDF at another: the reason names neither as a PDF', async () => {
  const L = await gen4(at({ 6: [{ k: 'ghost', tok: 15000 }], 12: [{ k: 'model', model: OPUS48, mult: 1.3 }], 18: [{ k: 'pdf', pages: 10 }], 26: [{ k: 'model', model: SONNET46, mult: 1 }] }));
  assert.deepEqual(skips(L), [2, 0, 0, 1]);
  const text = footer(L);
  assert.match(text, /every switch came while content the transcript does not show was in context, so they could not be measured\)\. With that content already in context, the difference mixes/);
  assert.doesNotMatch(text, /PDF or an image/);
});

// R11-L2 (M16): an image of unknown size in context at one switch, hidden content with it at the
// other: nothing arrived, so the reason says what was in context
test('footer: an image of unknown size at one switch and hidden content at another: in context, both', async () => {
  const L = await gen4(at({ 5: [{ k: 'shot', tok: 1196 }], 12: [{ k: 'model', model: OPUS48, mult: 1.3 }], 18: [{ k: 'ghost', tok: 15000 }], 26: [{ k: 'model', model: SONNET46, mult: 1 }] }));
  assert.deepEqual(skips(L), [2, 0, 1, 2]);
  const text = footer(L);
  assert.match(text, /every switch came while a PDF or an image whose real size the transcript does not show was in context, so they could not be measured\)\. Where a switch came with an image or PDF, or while only images of unknown size were in context: after a switch to the newer tokenizer/);
  assert.match(text, /Where other content the transcript does not show was already in context, the difference mixes/);
});

// R11-L2 (M14, M15): two switches with content arriving, one a known-size PNG and one a PDF
test('footer: switches arriving with a known-size image and with a PDF: "an image or a PDF", both directions', async () => {
  const steps = coding({ seed: 1, n: 80, turnHook: (t) => (t === 6 ? Object.assign([{ k: 'model', model: OPUS48 }], { prompt: { imgs: [{ w: 1920, h: 1080, data: 'png' }] } }) : t === 12 ? Object.assign([{ k: 'model', model: SONNET46 }], { prompt: { pdf: { pages: 6, perPage: 3000 } } }) : null) });
  const L = await gen9L({ seed: 1, model: SONNET46, ratio: 1.3, steps });
  const c = L.calibration;
  assert.deepEqual([c.tokenizerSwitchesSkipped, c.tokenizerSwitchesSkippedArrive, c.tokenizerSwitchesSkippedArriveUnknown, c.tokenizerSwitchesSkippedUp], [2, 2, 1, 1]);
  const text = footer(L);
  assert.match(text, /\(the published ratio; every switch came with an image or a PDF, so they could not be measured\)\. After a switch to the newer tokenizer, if the real ratio is higher/);
  assert.doesNotMatch(text, /whose real size|mixes with/);
  // two switches each with a PNG: "every switch came with an image"
  const two = coding({ seed: 1, n: 80, turnHook: (t) => (t === 6 || t === 12 ? Object.assign([{ k: 'model', model: t === 6 ? OPUS48 : SONNET46 }], { prompt: { imgs: [{ w: 1920, h: 1080, data: 'png' }] } }) : null) });
  const P = await gen9L({ seed: 1, model: SONNET46, ratio: 1.3, steps: two });
  assert.match(footer(P), /every switch came with an image, so they could not be measured\)\. After a switch to the newer tokenizer/);
});

// R11-L2 (M23): one switch measured and one not: the ratio is measured, so no word on where a
// difference from the published ratio goes
test('footer: one switch measured and one skipped: no sentence about the published ratio', async () => {
  const L = await gen4(at({ 5: [{ k: 'pdf', pages: 20 }], 15: [{ k: 'model', model: OPUS48, mult: 1.2 }], 20: [{ k: 'compact' }], 25: [{ k: 'model', model: SONNET46, mult: 1 }] }));
  assert.equal(L.calibration.tokenizerSwitches, 1);
  assert.equal(L.calibration.tokenizerSwitchesSkipped, 1);
  const text = footer(L);
  assert.match(text, /taken to use 1\.\d\dx the tokens for the same content \(measured at 1 switch\)\./);
  assert.doesNotMatch(text, /The switch was|Every switch was|After a switch|Where a switch|mixes with|published ratio/);
});
