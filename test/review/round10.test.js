// Independent review, round 10 (see burnwhy.review10.md): the R9-L1 and R9-L2 fixes. Model ids in a
// gateway's dot form are read as the API's hyphen form, an id burnwhy does not recognise bounds the
// image note at the high tier, and the footer names one of three reasons a switch was not measured.
// Sessions come from round9-gen.js. Open findings are todo tests named after the finding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseClaudeSession } from '../../src/claude.js';
import { attribute, tokenizerOf } from '../../src/attribute.js';
import { renderSession, makeStyle } from '../../src/render.js';
import { loadPrices, findRate } from '../../src/prices.js';
import { schemeOf, capSchemeOf } from '../../src/images.js';
import { gen9, coding } from './round9-gen.js';
import { tmp } from './helpers.js';

const OP = 'claude-opus-4-8', SN = 'claude-sonnet-4-6';
const SHOT = 'MCP output: browser screenshot';
const shot = (w, h, data, chars = 60) => ({ k: 'tool', name: 'mcp__browser__screenshot', input: {}, label: SHOT, chars, dens: 0.3, kind: 'page', imgs: [{ w, h, data }] });
const turnAt = (K, pre, prompt) => (t) => (t === K ? Object.assign([...pre], prompt ? { prompt } : {}) : null);
const footer = (L) => renderSession(L, [], { top: 10, fixes: 0, big: 5000 }, makeStyle(false));
async function claude(o, rewrite) {
  const base = tmp('bw-r10-');
  const home = join(base, 'home'), cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const g = gen9({ home, cwd, ...o });
  if (rewrite) writeFileSync(g.file, rewrite(readFileSync(g.file, 'utf8')));
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.totals.all, g.total, 'totals stay exact');
  return { g, L };
}
/** Text error: the share of the tokens of every cause but `art` (and hidden) charged to the wrong cause. */
function textErr(L, g, art) {
  const est = {};
  for (const c of L.causes) {
    const b = c.cat === 'reply' || c.cat === 'tool_input' ? 'replies' : c.cat === 'prompt' ? 'prompts' : c.cat === 'instructions' ? 'reminders' : c.cat === 'compact_summary' ? 'summary' : c.cat === 'hidden' ? 'hidden' : c.cat === 'output' ? null : ['unseen', 'system', 'tools', 'mcp_tools', 'listings'].includes(c.cat) ? 'fixed' : c.label.replace('/w/shop/', '');
    if (b) est[b] = (est[b] || 0) + c.exact;
  }
  let err = 0, tot = 0;
  for (const [b, t] of Object.entries(g.truth)) {
    if (art.includes(b)) continue;
    err += Math.abs((est[b] || 0) - t);
    tot += t;
  }
  return err / tot;
}

test('round10: known model ids keep their tokenizer, price and pricing scheme; only unrecognised ids get the high-tier bound', () => {
  const t = loadPrices();
  for (const k of Object.keys(t.models)) {
    for (const id of [k, `${k}-20261101`, `${k}@20261101`, `${k}[1m]`, `us.anthropic.${k}-v1:0`, `global.anthropic.${k}-v1:0`, `anthropic/${k}`]) {
      assert.equal(findRate(t, id), t.models[k], id);
      const tz = tokenizerOf(id);
      assert.notEqual(tz, 'other', id);
      assert.equal(capSchemeOf('claude', tz), schemeOf('claude', tz), id);
    }
  }
  // Codex ids keep their dots, and Codex is always on its own scheme
  for (const id of ['gpt-5.5', 'gpt-5.1-codex']) {
    assert.equal(tokenizerOf(id), 'other');
    assert.equal(capSchemeOf('codex', tokenizerOf(id)), 'oai');
  }
});

test('round10: a gateway session in the dot form is attributed exactly as the hyphen form, switch measured', async () => {
  const steps = coding({ seed: 1, n: 70, hook: (i) => (i === 34 ? [{ k: 'compact', summary: 9000 }] : i === 36 ? [{ k: 'model', model: OP }] : null) });
  const a = await claude({ seed: 1, model: SN, ratio: 1.22, steps });
  const b = await claude({ seed: 1, model: SN, ratio: 1.22, steps }, (s) => s.replaceAll(`"model":"${OP}"`, '"model":"anthropic/claude-opus-4.8"').replaceAll(`"model":"${SN}"`, '"model":"anthropic/claude-sonnet-4.6"'));
  assert.equal(b.L.calibration.tokenizerSwitches, 1);
  assert.ok(Math.abs(b.L.calibration.tokenizerRatio - 1.22) < 0.015);
  assert.deepEqual(b.L.causes.map((c) => [c.label, Math.round(c.exact)]), a.L.causes.map((c) => [c.label, Math.round(c.exact)]));
});

test('round10: a PDF arriving with the switch: the footer says the difference is counted with that content', async () => {
  const steps = coding({ seed: 1, n: 70, turnHook: turnAt(8, [{ k: 'model', model: SN }], { pdf: { pages: 10, perPage: 3000 } }) });
  const { L } = await claude({ seed: 1, model: OP, ratio: 1.1, steps });
  const c = L.calibration;
  assert.deepEqual([c.tokenizerSwitchesSkipped, c.tokenizerSwitchesSkippedArrive, c.tokenizerSwitchesSkippedImage], [1, 1, 0]);
  assert.match(footer(L), /the one switch came with or after a PDF or image whose real size the transcript does not show, so it could not be measured, and any difference from the published ratio is counted with that content\)/);
});

test('round10: a PDF already in context at the switch: the footer says the difference is shared', async () => {
  const steps = coding({ seed: 1, n: 70, turnHook: (t) => (t === 2 ? Object.assign([], { prompt: { pdf: { pages: 10, perPage: 3000 } } }) : t === 9 ? [{ k: 'model', model: OP }] : null) });
  const { L } = await claude({ seed: 1, model: SN, ratio: 1.1, steps });
  const c = L.calibration;
  assert.deepEqual([c.tokenizerSwitchesSkipped, c.tokenizerSwitchesSkippedArrive, c.tokenizerSwitchesSkippedImage], [1, 0, 0]);
  assert.match(footer(L), /any difference from the published ratio is shared between that content and the other causes\)/);
});

test('round10: switches skipped for different reasons: the footer says shared, not one reason for all', async () => {
  // screenshots of unknown size early, then Sonnet -> Opus (image in context), Opus -> Sonnet with a
  // PDF (arrives), Sonnet -> Opus (PDF hidden part in context)
  const steps = coding({ seed: 1, n: 80, hook: (i) => (i < 10 && i % 3 === 1 ? { replace: true, steps: [shot(1920, 1080, 'path')] } : null), turnHook: (t) => (t === 6 ? [{ k: 'model', model: OP }] : t === 10 ? Object.assign([{ k: 'model', model: SN }], { prompt: { pdf: { pages: 6, perPage: 3000 } } }) : t === 14 ? [{ k: 'model', model: OP }] : null) });
  const { L } = await claude({ seed: 1, model: SN, ratio: 1.3, steps });
  const c = L.calibration;
  assert.deepEqual([c.tokenizerSwitchesSkipped, c.tokenizerSwitchesSkippedArrive, c.tokenizerSwitchesSkippedImage], [3, 1, 1]);
  const text = footer(L);
  assert.match(text, /every switch came with or after a PDF or image whose real size the transcript does not show, so they could not be measured, and any difference from the published ratio is shared between that content and the other causes\)/);
  assert.doesNotMatch(text, /counted with that content|spread over the other causes/);
});

// ---------------------------------------------------------------- open findings (round 10)

// R10-L1. An image (of known or unknown size) arriving with the only switch is counted as content
// arriving, so the footer says "any difference from the published ratio is counted with that
// content". At a true ratio below the one used, an image is far too small to take the difference:
// on 6 seeds at a true 1.10, the prompt carrying a 1920x1080 PNG was charged 1.01-1.04x and the
// other causes' error rose from 3.7-6.6% to 13.8-22.5%. For a PNG the footer also says its "real
// size the transcript does not show", which is untrue.
test('round10: an image of known size arriving with the switch is not said to be of unknown size, nor to take the ratio difference', { todo: 'R10-L1' }, async () => {
  const steps = coding({ seed: 1, n: 70, turnHook: turnAt(8, [{ k: 'model', model: OP }], { imgs: [{ w: 1920, h: 1080, data: 'png' }] }) });
  const at13 = await claude({ seed: 1, model: SN, ratio: 1.3, steps });
  const { g, L } = await claude({ seed: 1, model: SN, ratio: 1.1, steps });
  assert.equal(L.calibration.tokenizerSwitchesSkipped, 1);
  assert.ok(textErr(L, g, ['prompts']) > 2 * textErr(at13.L, at13.g, ['prompts']), 'the difference went to the other causes');
  const text = footer(L);
  assert.doesNotMatch(text, /whose real size the transcript does not show/);
  assert.doesNotMatch(text, /counted with that content/);
});

// R10-L2. With only images of unknown size in context at the switch, the footer (and README) say any
// difference from the published ratio "is spread over the other causes". That holds when the real
// ratio is lower. When it is higher, the extra jump at the switch is found as content the transcript
// does not show: on 6 seeds at a true 1.40, that cause grew from 172-192k to 387-494k tokens, and the
// visible causes' error fell (6.7-9.5% to 4.7-6.2%).
test('round10: a ratio above the one used, with images of unknown size in context, is not said to be spread', { todo: 'R10-L2' }, async () => {
  const steps = coding({ seed: 1, n: 70, hook: (i) => (i === 36 ? [{ k: 'model', model: OP }] : i < 32 && i % 4 === 1 ? { replace: true, steps: [shot(1920, 1080, 'path')] } : null) });
  const hid = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
  const at13 = await claude({ seed: 1, model: SN, ratio: 1.3, steps });
  const { L } = await claude({ seed: 1, model: SN, ratio: 1.4, steps });
  assert.equal(L.calibration.tokenizerSwitchesSkippedImage, 1);
  assert.ok(hid(L) > 2 * hid(at13.L), 'the difference was found as content the transcript does not show');
  assert.doesNotMatch(footer(L), /any difference from the published ratio is spread over the other causes/);
});
