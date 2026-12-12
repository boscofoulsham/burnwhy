// Independent review, round 9 (see burnwhy.review9.md): images of unknown size now count at a stated
// 1280x720 default, the image note is judged at the most one image can cost on each request's tier,
// and a tokenizer switch with an image of unknown size in context is not measured. Sessions come from
// round9-gen.js, written for this round: every image keeps its pixel size and is re-priced on the
// model of each request (so a /model switch changes what the images in context cost), the newer
// tokenizer's true ratio is a parameter, and compactions that keep messages and /rewind markers are
// tracked line by line. The round's findings (R9-L1, R9-L2) are tests named after the finding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseClaudeSession } from '../../src/claude.js';
import { parseCodexSession } from '../../src/codex.js';
import { attribute } from '../../src/attribute.js';
import { renderSession, sessionJson, makeStyle } from '../../src/render.js';
import { codexImageTokens } from '../../src/images.js';
import { gen9, genCodex9, coding, codingTool, rand } from './round9-gen.js';
import { tmp } from './helpers.js';

const SHOT = 'MCP output: browser screenshot';
const shot = (w, h, data, chars = 60) => ({ k: 'tool', name: 'mcp__browser__screenshot', input: {}, label: SHOT, chars, dens: 0.3, kind: 'page', imgs: [{ w, h, data }] });
const atTurn = (map) => (t) => (map[t] ? Object.assign([], { prompt: map[t] }) : null);
const FIX = new Set(['unseen', 'system', 'tools', 'mcp_tools', 'listings']);
function bucketOf(c) {
  if (FIX.has(c.cat)) return 'fixed';
  if (c.cat === 'reply' || c.cat === 'tool_input') return 'replies';
  if (c.cat === 'prompt') return 'prompts';
  if (c.cat === 'instructions') return 'reminders';
  if (c.cat === 'compact_summary') return 'summary';
  if (c.cat === 'hidden') return 'hidden';
  if (c.cat === 'output') return null;
  return c.label.replace('/w/shop/', '');
}
/** Text error (share of text-only tokens charged to the wrong cause) and image causes (with hidden) against their truth. */
function score(L, g, img) {
  const est = {};
  for (const c of L.causes) {
    const b = bucketOf(c);
    if (b) est[b] = (est[b] || 0) + c.exact;
  }
  let err = 0, tot = 0;
  for (const [b, t] of Object.entries(g.truth)) {
    if (img.includes(b)) continue;
    err += Math.abs((est[b] || 0) - t);
    tot += t;
  }
  const imgT = img.reduce((a, b) => a + (g.truth[b] || 0), 0);
  const imgE = img.reduce((a, b) => a + (est[b] || 0), 0) + (est.hidden || 0);
  return { textErr: err / tot, img: imgT ? imgE / imgT : null, trueImgShare: img.reduce((a, b) => a + (g.truthImg[b] || 0), 0) / L.totals.input };
}
async function claude(o) {
  const base = tmp('bw-r9-');
  const home = join(base, 'home'), cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const g = gen9({ home, cwd, ...o });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.totals.all, g.total, 'totals stay exact');
  assert.equal(Math.round(L.causes.reduce((a, c) => a + c.exact, 0)), g.total, 'causes add up');
  return { g, L, home, file: g.file };
}
const notes = (L) => {
  const cf = L.confidence, n = [];
  if (cf.hiddenShare >= 0.05) n.push('hidden');
  if (cf.spreadShare >= 0.05) n.push('spread');
  if (cf.rateNote) n.push('rate');
  if (cf.imageNote) n.push('images');
  return n;
};
const footer = (L) => renderSession(L, [], { top: 10, fixes: 0, big: 5000 }, makeStyle(false));

// The ten session shapes of round 9 (numbers in the review are over seeds 1-6; the test runs 1-2).
const SHAPES = {
  chromeOpus: (seed) => ({ model: 'claude-opus-4-8', img: [SHOT], steps: coding({ seed, n: 50, hook: (i, r) => (i % 2 ? { replace: true, steps: [shot(1456, 816, 'path', Math.round(1500 + 4500 * r()))] } : null) }) }),
  chromeSonnetShort: (seed) => ({ model: 'claude-sonnet-4-6', img: [SHOT], steps: coding({ seed, n: 20, hook: (i, r) => (i % 5 < 2 ? { replace: true, steps: [shot(1280, 800, 'path', Math.round(300 + 1500 * r()))] } : null) }) }),
  pastedKnown: (seed) => ({ model: 'claude-opus-4-8', img: ['prompts'], steps: coding({ seed, n: 80, turnHook: atTurn({ 2: { imgs: [{ w: 2880, h: 1800, data: 'png' }] }, 6: { imgs: [{ w: 1170, h: 2532, data: 'png' }, { w: 4032, h: 3024, data: 'jpeg' }] } }) }) }),
  fewUnknownLong: (seed) => ({ model: 'claude-sonnet-4-6', img: ['prompts'], steps: coding({ seed, n: 120, turnHook: atTurn({ 5: { imgs: [{ w: 1920, h: 1080, data: 'path' }] }, 15: { imgs: [{ w: 1920, h: 1080, data: 'path' }] } }) }) }),
  fewUnknownOpus: (seed) => ({ model: 'claude-opus-4-8', img: ['prompts'], steps: coding({ seed, n: 60, turnHook: atTurn({ 1: { imgs: [{ w: 1920, h: 1080, data: 'path' }] }, 4: { imgs: [{ w: 1440, h: 900, data: 'cut' }] } }) }) }),
  switchUnknown: (seed) => ({ model: 'claude-sonnet-4-6', ratio: 1.22, img: [SHOT], steps: coding({ seed, n: 70, hook: (i) => (i === 36 ? [{ k: 'model', model: 'claude-opus-4-8' }] : i < 32 && i % 4 === 1 ? { replace: true, steps: [shot(1920, 1080, 'path')] } : null) }) }),
  switchAfterCompact: (seed) => ({ model: 'claude-sonnet-4-6', ratio: 1.22, img: [SHOT], steps: coding({ seed, n: 70, hook: (i) => (i === 34 ? [{ k: 'compact', summary: 9000 }] : i === 36 ? [{ k: 'model', model: 'claude-opus-4-8' }] : i < 32 && i % 4 === 1 ? { replace: true, steps: [shot(1920, 1080, 'path')] } : null) }) }),
  keptSwitch: (seed) => ({ model: 'claude-sonnet-4-6', ratio: 1.22, img: [SHOT], steps: coding({ seed, n: 60, hook: (i) => {
    if (i === 22) return { replace: true, steps: [{ k: 'mark', name: 'keep' }, shot(1600, 1000, 'path', 800)] };
    if (i >= 20 && i < 26) return { replace: true, steps: [shot(1600, 1000, 'path', 800)] };
    if (i === 30) return [{ k: 'compact', keep: 'keep', summary: 7000 }];
    if (i === 40) return [{ k: 'model', model: 'claude-opus-4-8' }];
    return null;
  } }) }),
  rewindSwitch: (seed) => {
    const r = rand(seed + 5);
    const steps = [];
    const turn = (n) => {
      steps.push({ k: 'prompt', chars: Math.round(150 + 500 * r()) });
      for (let i = 0; i < n; i++) steps.push(codingTool(r));
      steps.push({ k: 'end', chars: 300 });
    };
    for (let t = 0; t < 5; t++) turn(4);
    steps.push({ k: 'mark', name: 'rw' }, { k: 'prompt', chars: 300 });
    for (let i = 0; i < 6; i++) steps.push(shot(1920, 1080, 'path', 300));
    steps.push({ k: 'end', chars: 300 }, { k: 'rewind', to: 'rw' });
    for (let t = 0; t < 3; t++) turn(4);
    steps.push({ k: 'model', model: 'claude-opus-4-8' });
    for (let t = 0; t < 6; t++) turn(4);
    return { model: 'claude-sonnet-4-6', ratio: 1.22, img: [SHOT], steps };
  },
  pdfAndShot: (seed) => ({ model: 'claude-sonnet-4-6', img: ['prompts'], steps: coding({ seed, n: 70, turnHook: atTurn({ 5: { imgs: [{ w: 1920, h: 1080, data: 'path' }], pdf: { pages: 10, perPage: 3000 } } }) }) }),
};

test('round9: ten sessions: exact totals, the image note where images of unknown size could be 10% or more, and quiet otherwise', async () => {
  const want = {
    chromeOpus: (L, s) => assert.deepEqual(notes(L), ['images']) || assert.ok(s.img > 0.85 && s.img < 1.0 && s.textErr < 0.13),
    chromeSonnetShort: (L, s) => assert.deepEqual(notes(L), ['images']) || assert.ok(s.img > 0.85 && s.img < 1.0 && s.textErr < 0.08),
    // known sizes: images exact, no note of any kind
    pastedKnown: (L, s) => assert.deepEqual(notes(L), []) || assert.equal(L.confidence.guessedImageCount, 0) || assert.ok(s.img > 0.98 && s.img < 1.05),
    // two images of unknown size in a long session: at most ~2% of input, no note
    fewUnknownLong: (L, s) => assert.deepEqual(notes(L), []) || assert.ok(L.confidence.guessedImageMaxShare < 0.03),
    // two on Opus 4.8 early: charged 0.65-0.79x of their real cost; the bound is 8-11%, so the note can go either way
    fewUnknownOpus: (L) => assert.equal(L.confidence.guessedImageCount, 2) || assert.equal(L.confidence.imageNote, L.confidence.guessedImageMaxShare >= 0.1),
    switchUnknown: (L) => assert.ok(L.confidence.imageNote) || assert.equal(L.calibration.tokenizerSwitches, 0) || assert.equal(L.calibration.tokenizerRatio, 1.3),
    // the screenshots left with the compaction: the switch is measured (true 1.22)
    switchAfterCompact: (L) => assert.equal(L.calibration.tokenizerSwitches, 1) || assert.ok(Math.abs(L.calibration.tokenizerRatio - 1.22) < 0.015, `ratio ${L.calibration.tokenizerRatio}`),
    // the compaction kept three of them: still in context at the switch, so it is not measured
    keptSwitch: (L) => assert.equal(L.calibration.tokenizerSwitches, 0) || assert.equal(L.calibration.tokenizerSwitchesSkipped, 1) || assert.ok(L.confidence.imageNote),
    // a /rewind took them out before the switch: measured
    rewindSwitch: (L) => assert.equal(L.session.rewinds, 1) || assert.equal(L.calibration.tokenizerSwitches, 1) || assert.ok(Math.abs(L.calibration.tokenizerRatio - 1.22) < 0.01),
    // a 10-page PDF and a screenshot of unknown size in one prompt: the PDF is found, no image note
    pdfAndShot: (L, s) => assert.deepEqual(notes(L), ['hidden']) || assert.ok(s.img > 0.95 && s.img < 1.02),
  };
  for (const [name, f] of Object.entries(SHAPES)) {
    for (const seed of [1, 2]) {
      const sh = f(seed);
      const { g, L } = await claude({ seed, model: sh.model, ratio: sh.ratio, steps: sh.steps });
      const s = score(L, g, sh.img);
      try {
        want[name](L, s);
      } catch (e) {
        e.message = `${name} seed ${seed}: ${e.message} (notes ${notes(L)}, img ${s.img}, textErr ${s.textErr})`;
        throw e;
      }
    }
  }
});

test('round9: images of unknown size in a subagent are counted in the parent\'s image note', async () => {
  const base = tmp('bw-r9-');
  const home = join(base, 'home'), cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const sid = 'e5e5e5e5-0000-4000-8000-000000000005';
  const p = gen9({ home, cwd, sid, seed: 1, steps: coding({ seed: 1, n: 30 }) });
  const s = gen9({ home: join(base, 'h2'), cwd, sid, seed: 2, model: 'claude-opus-4-8', steps: coding({ seed: 2, n: 40, hook: (i) => (i % 2 ? { replace: true, steps: [shot(1920, 1080, 'path', 800)] } : null) }) });
  const subFile = join(p.file.slice(0, -'.jsonl'.length), 'subagents', 'agent-a77f.jsonl');
  mkdirSync(dirname(subFile), { recursive: true });
  const lines = readFileSync(s.file, 'utf8').split('\n').filter(Boolean).map((l) => {
    const o = JSON.parse(l);
    o.isSidechain = true;
    o.agentId = 'a77f';
    return JSON.stringify(o).replaceAll('msg_r9_', 'msg_r9sub_').replaceAll('req_r9_', 'req_r9sub_');
  });
  writeFileSync(subFile, lines.join('\n') + '\n');
  const L = attribute(await parseClaudeSession(p.file));
  assert.equal(L.totals.all, p.total + s.total);
  assert.equal(L.subagents.length, 1);
  assert.equal(L.confidence.guessedImageCount, 20);
  assert.deepEqual(L.confidence.guessedImageSchemes, ['high']);
  assert.ok(L.confidence.guessedImageMaxShare > 0.4, `${L.confidence.guessedImageMaxShare}`);
  assert.equal(L.confidence.imageNote, true);
  assert.match(footer(L), /Low confidence: 20 images have no size in the transcript/);
  // the parent ran on Sonnet 4.6: the bound names the model that carried the images, not "this model"
  assert.match(footer(L), /at the most one image can cost on the model that carried them \(~4\.8k tokens\)/);
});

test('round9: Codex: data-URL images are charged their patch cost, image URLs count as unknown and get the note', async () => {
  for (const [imgs, unknown] of [[{ 0: [{ w: 1920, h: 1080 }], 15: [{ w: 2560, h: 1600 }], 30: [{ w: 1280, h: 720 }] }, 0], [{ 0: [{ w: 1920, h: 1080, data: 'url' }], 15: [{ w: 2560, h: 1600, data: 'url' }] }, 2]]) {
    const base = tmp('bw-r9-');
    const home = join(base, 'home'), cwd = join(base, 'app');
    mkdirSync(cwd, { recursive: true });
    const g = genCodex9({ home, cwd, seed: 1, n: 45, imgs, compactAt: unknown ? -1 : 22, imgTok: codexImageTokens });
    const L = attribute(await parseCodexSession(g.file));
    assert.equal(L.totals.all, g.total);
    const pr = L.causes.filter((c) => c.cat === 'prompt').reduce((a, c) => a + c.exact, 0) / g.truth.prompts;
    assert.equal(L.confidence.guessedImageCount, unknown);
    if (!unknown) {
      assert.ok(pr > 0.97 && pr < 1.05, `prompts ${pr}`);
      assert.deepEqual(notes(L), []);
    } else assert.equal(L.confidence.imageNote, true);
  }
});

// ---------------------------------------------------------------- round-9 findings, fixed

// R9-L1 (fixed). The note's bound is "the most one image can cost on each request's model", but a
// model id burnwhy did not recognise as Claude 4.7+ (a gateway's "anthropic/claude-opus-4.8", the dot
// form "claude-opus-4.8", an alias such as "opus") was put on the standard tier, so the bound was
// 1,568. High-resolution captures of 2560x1600 (4,784 tokens each) that were 23-25% of input were
// bounded at 7.8-8.4%, and the image note stayed quiet (the hidden-content note did fire there).
// Builder: the dot form is read as the hyphen form (so it is Opus 4.8, on the high tier), a provider
// prefix such as "anthropic/" is dropped, and a model id still not recognised is bounded at the
// high tier's 4,784 (src/images.js, capSchemeOf).
test('round9: the image note bound is not below an image\'s real cost on a model id burnwhy does not recognise', async () => {
  for (const id of ['anthropic/claude-opus-4.8', 'claude-opus-4.8', 'opus']) {
    const base = tmp('bw-r9-');
    const home = join(base, 'home'), cwd = join(base, 'app');
    mkdirSync(cwd, { recursive: true });
    const g = gen9({ home, cwd, seed: 1, model: 'claude-opus-4-8', steps: coding({ seed: 1, n: 60, hook: (i) => (i % 6 === 3 ? { replace: true, steps: [shot(2560, 1600, 'path')] } : null) }) });
    writeFileSync(g.file, readFileSync(g.file, 'utf8').replaceAll('"model":"claude-opus-4-8"', `"model":"${id}"`));
    const L = attribute(await parseClaudeSession(g.file));
    const trueShare = score(L, g, [SHOT]).trueImgShare;
    assert.ok(trueShare > 0.2, id);
    assert.ok(L.confidence.guessedImageMaxShare >= trueShare, `${id}: bound ${L.confidence.guessedImageMaxShare} under the real ${trueShare}`);
    assert.deepEqual(L.confidence.guessedImageSchemes, ['high'], id);
    assert.equal(L.confidence.imageNote, true, id);
  }
});

// R9-L2 (fixed). With an image of unknown size in context at the only switch, the footer said "any
// difference from the published ratio is counted with that content". It is not: the images are
// charged at the default whatever the ratio, and the difference is spread over the text causes. At a
// true ratio of 1.30, 1.22 and 1.10 the screenshots were charged 0.68x, 0.53x and 0.53x, and text
// error rose from 7-8% to 9-11% and 11-13%. Builder: the footer now says that.
test('round9: the footer does not say the ratio difference is counted with images of unknown size', async () => {
  const sh = SHAPES.switchUnknown(1);
  const { L } = await claude({ seed: 1, model: sh.model, ratio: 1.1, steps: sh.steps });
  assert.equal(L.calibration.tokenizerSwitchesSkipped, 1);
  assert.doesNotMatch(footer(L), /any difference from the published ratio is counted with that content/);
  // builder, round 10: the footer now says where the difference goes by the way the switch went
  // (R10-L2); this switch was to the newer tokenizer and the real ratio is lower
  assert.match(footer(L), /if it is lower, it comes out of that content first and the rest is spread over the other causes/);
});

test('round9: --json carries the image note fields for a switch session with images of unknown size', async () => {
  const sh = SHAPES.switchUnknown(2);
  const { L } = await claude({ seed: 2, model: sh.model, ratio: sh.ratio, steps: sh.steps });
  const j = sessionJson(L, []).confidence;
  assert.equal(j.imagesOfUnknownSize, 8);
  assert.equal(j.imageLowConfidence, true);
  assert.equal(j.lowConfidence, true);
  assert.ok(j.imagesOfUnknownSizeMaxShare > 2 * j.imagesOfUnknownSizeShare);
  assert.equal(sessionJson(L, []).calibration.newTokenizerRatio, 1.3);
});
