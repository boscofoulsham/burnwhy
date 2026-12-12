// Images and documents counted in tokens (review round 7: R7-M1), and the rate note's bar and wording
// end to end (R7-L1, R7-L2). Sessions come from the review's round-7 generator, which tracks each
// request's true context; images there carry their real token cost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { imageSize, claudeImageTokens, codexImageTokens, mediaOf, schemeOf, capSchemeOf, DEFAULT_IMAGE_TOKENS, MAX_IMAGE_TOKENS, DOC_TOKENS } from '../src/images.js';
import { measureContent, parseClaudeSession } from '../src/claude.js';
import { attribute, RATE_NOTE_MIN } from '../src/attribute.js';
import { detectAll } from '../src/patterns.js';
import { renderSession, sessionJson, makeStyle } from '../src/render.js';
import { gen7, rng, session } from './review/round7-gen.js';
import { tmp, run } from './review/helpers.js';

// ---------------------------------------------------------------- image headers

const png = (w, h) => {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b[24] = 8;
  b[25] = 6;
  return b.toString('base64');
};
const gif = (w, h) => {
  const b = Buffer.alloc(13);
  b.write('GIF89a', 0, 'latin1');
  b.writeUInt16LE(w, 6);
  b.writeUInt16LE(h, 8);
  return b.toString('base64');
};
const webp = (kind, w, h) => {
  const b = Buffer.alloc(40);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(32, 4);
  b.write('WEBP', 8, 'latin1');
  b.write(kind, 12, 'latin1');
  if (kind === 'VP8 ') {
    b.writeUInt16LE(w, 26);
    b.writeUInt16LE(h, 28);
  } else if (kind === 'VP8L') {
    b[20] = 0x2f;
    const v = (w - 1) | ((h - 1) << 14);
    b.writeUInt32LE(v >>> 0, 21);
  } else {
    b.writeUIntLE(w - 1, 24, 3);
    b.writeUIntLE(h - 1, 27, 3);
  }
  return b.toString('base64');
};
// a JPEG with an APP0 and a 20 kB APP1 (EXIF-like) segment before a progressive frame header
const jpeg = (w, h) => {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const exif = Buffer.alloc(20004);
  exif[0] = 0xff;
  exif[1] = 0xe1;
  exif.writeUInt16BE(20002, 2);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc2;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, exif, sof, Buffer.alloc(64)]).toString('base64');
};

test('images: pixel size is read from PNG, GIF, WebP and JPEG headers, and not guessed from anything else', () => {
  assert.deepEqual(imageSize(png(1920, 1080)), { w: 1920, h: 1080 });
  assert.deepEqual(imageSize(gif(640, 480)), { w: 640, h: 480 });
  assert.deepEqual(imageSize(webp('VP8 ', 800, 600)), { w: 800, h: 600 });
  assert.deepEqual(imageSize(webp('VP8L', 1000, 700)), { w: 1000, h: 700 });
  assert.deepEqual(imageSize(webp('VP8X', 3000, 2000)), { w: 3000, h: 2000 });
  assert.deepEqual(imageSize(jpeg(4032, 3024)), { w: 4032, h: 3024 });
  // no size: a bare PNG signature, a file path in place of the data, junk, nothing
  for (const v of ['iVBORw0KGgo=', '/tmp/claude-screenshot-1.png', 'x'.repeat(400), '', null, undefined, 42]) assert.equal(imageSize(v), null, String(v).slice(0, 20));
  // a JPEG cut off before its frame header
  assert.equal(imageSize(jpeg(800, 600).slice(0, 2000)), null);
});

test('images: token cost follows the published table on both Claude tiers, and the Codex sizing', () => {
  // https://platform.claude.com/docs/en/build-with-claude/vision, cost table (checked 3 Dec 2026)
  const table = [[200, 200, 64, 64], [1000, 1000, 1296, 1296], [1092, 1092, 1521, 1521], [1920, 1080, 1560, 2691], [2000, 1500, 1564, 3888], [3840, 2160, 1560, 4784]];
  for (const [w, h, std, high] of table) {
    assert.equal(claudeImageTokens(w, h, 'standard'), std, `${w}x${h} standard`);
    assert.equal(claudeImageTokens(w, h, 'high'), high, `${w}x${h} high`);
    assert.equal(claudeImageTokens(h, w, 'high'), high, `${h}x${w} high (portrait)`);
  }
  // never more than the tier's cap, whatever the shape
  for (const [w, h] of [[8000, 100], [100, 8000], [5000, 5000], [1568, 1568]]) {
    assert.ok(claudeImageTokens(w, h, 'standard') <= 1568);
    assert.ok(claudeImageTokens(w, h, 'high') <= 4784);
  }
  assert.equal(codexImageTokens(1280, 720), 1104); // 40 x 23 patches x 1.2
  // fitted in 2,048 px: at most 64 x 64 patches x 1.2, whatever the size
  assert.equal(codexImageTokens(8000, 8000), 4916);
  assert.equal(codexImageTokens(2048, 2048), 4916);
  assert.equal(codexImageTokens(8000, 4000), Math.ceil(64 * 32 * 1.2));
  assert.deepEqual(MAX_IMAGE_TOKENS, { std: 1568, high: 4784, oai: 4916 });
  assert.deepEqual(DEFAULT_IMAGE_TOKENS, { std: 1196, high: 1196, oai: 1104 });
});

test('images: content blocks carry their token cost per scheme, outside the characters', () => {
  const m = measureContent([{ type: 'text', text: 'abcd' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png(1920, 1080) } }]);
  assert.equal(m.chars, 4);
  assert.deepEqual(m.media, { n: 1, gN: 0, oN: 0, std: 1560, high: 2691, oai: codexImageTokens(1920, 1080) });
  // Claude in Chrome has written a file path where the data should be: size unknown
  const u = measureContent([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '/tmp/shot.png' } }]);
  assert.deepEqual(u.media, { n: 1, gN: 1, oN: 0, std: 0, high: 0, oai: 0 });
  const d = measureContent([{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjcK' } }]);
  assert.deepEqual(d.media, { n: 1, gN: 0, oN: 1, std: DOC_TOKENS, high: DOC_TOKENS, oai: DOC_TOKENS });
  // Codex keeps images as data URLs
  assert.equal(mediaOf({ type: 'input_image', image_url: `data:image/png;base64,${png(1280, 720)}` }).oai, 1104);
  assert.equal(mediaOf({ type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' }).guessed, true);
});

// ---------------------------------------------------------------- whole sessions

const SHOT = 'MCP output: playwright browser_take_screenshot';
const SNAP = 'MCP output: playwright browser_snapshot';
const CLICK = 'MCP output: playwright browser_click';
const byLabel = (L, label) => L.causes.filter((c) => c.label === label).reduce((a, c) => a + c.exact, 0);
const hiddenOf = (L) => L.causes.filter((c) => c.cat === 'hidden').reduce((a, c) => a + c.exact, 0);
const footer = (L) => renderSession(L, [], { top: 10, fixes: 0, big: 5000 }, makeStyle(false));

/** The R7-M1 browser session: 12 turns of screenshot, click, screenshot, snapshot, click, screenshot. */
function browser(seed, shotTok, { clean = 0 } = {}) {
  const r = rng(seed);
  const steps = [];
  for (let c = 0; c < clean; c++) steps.push({ k: 'tool', name: 'Bash', input: { command: 'npm run lint' }, chars: Math.round(500 + 6000 * r()), dens: 0.3, label: 'Shell: npm run lint' });
  let n = 0;
  for (let t = 0; t < 12; t++) {
    steps.push({ k: 'prompt', chars: 300 });
    for (let j = 0; j < 6; j++) {
      if (j % 2 === 0) steps.push({ k: 'tool', name: 'mcp__playwright__browser_take_screenshot', input: { type: 'png' }, chars: 60, dens: 0.3, label: SHOT, imgs: [shotTok(n++, r)] });
      else if (j === 3) steps.push({ k: 'tool', name: 'mcp__playwright__browser_snapshot', input: {}, chars: Math.round(3000 + 9000 * r()), dens: 0.3 + 0.08 * r(), label: SNAP });
      else steps.push({ k: 'tool', name: 'mcp__playwright__browser_click', input: { ref: 'e12' }, chars: Math.round(200 + 800 * r()), dens: 0.32, label: CLICK });
    }
    steps.push({ k: 'end', chars: 400 });
  }
  return steps;
}

async function gen(steps, { model = 'claude-sonnet-4-6', sizes = null, edit = null } = {}) {
  const base = tmp('bw-img-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const g = gen7({ home, cwd, steps, model });
  if (sizes) {
    // put real PNG headers in the generator's image blocks, in file order
    let i = 0;
    writeFileSync(g.file, readFileSync(g.file, 'utf8').replace(/iVBORw0KGgo=/g, () => png(...sizes[i++])));
    assert.equal(i, sizes.length);
  }
  if (edit) writeFileSync(g.file, edit(readFileSync(g.file, 'utf8')));
  const s = await parseClaudeSession(g.file);
  const L = attribute(s);
  if (!edit) assert.equal(L.totals.all, g.total, 'totals stay exact');
  return { g, s, L, home, cwd };
}

test('images of known size are charged their published cost on each tier, and text causes stay near their own', async () => {
  // 36 screenshots of 1920x1080 and 2880x1800 (a Retina capture), alternating
  const dims = (n) => (n % 2 ? [2880, 1800] : [1920, 1080]);
  for (const [model, tier] of [['claude-opus-4-8', 'high'], ['claude-sonnet-4-6', 'standard']]) {
    const sizes = [];
    const steps = browser(1, (n) => {
      sizes.push(dims(n));
      return claudeImageTokens(...dims(n), tier);
    });
    const { g, L } = await gen(steps, { model, sizes });
    for (const label of [SNAP, CLICK]) {
      const x = byLabel(L, label) / g.truth[label];
      assert.ok(x > 0.9 && x < 1.1, `${model}: ${label} charged ${x.toFixed(3)}x`);
    }
    const shots = byLabel(L, SHOT) / (g.truth[SHOT] + g.truth.docs);
    assert.ok(shots > 0.9 && shots < 1.1, `${model}: screenshots charged ${shots.toFixed(3)}x`);
    assert.equal(L.confidence.guessedImageShare, 0);
    assert.ok(L.confidence.mediaShare > 0.25, `${model}: images ${L.confidence.mediaShare}`);
    assert.ok(hiddenOf(L) / L.totals.input < 0.005, `${model}: nothing hidden`);
    assert.doesNotMatch(footer(L), /Low confidence/);
    assert.match(footer(L), /images and PDFs are counted in tokens/);
  }
});

test('images of unknown size are counted at the default size, and the note says what they could be (R8-M1)', async () => {
  // Opus 4.8 high-resolution captures of 3.2-4.8k tokens, with no pixel size in the data: each is
  // counted as a 1280x720 screenshot (1,196), never sized from the session's jumps. The excess above
  // the step bar is found as hidden content, and the part under it is spread over visible content.
  for (let seed = 1; seed <= 2; seed++) {
    const { g, L } = await gen(browser(seed, (n, r) => Math.round(3200 + 1600 * r())), { model: 'claude-opus-4-8' });
    const c = L.calibration, cf = L.confidence;
    assert.equal(c.imageScheme, 'high');
    assert.equal(c.imageGuess.high, DEFAULT_IMAGE_TOKENS.high);
    assert.equal(cf.guessedImageCount, 36);
    // README: snapshots and clicks 1.19x to 1.28x on seeds 1-6
    for (const label of [SNAP, CLICK]) {
      const x = byLabel(L, label) / g.truth[label];
      assert.ok(x > 1.15 && x < 1.32, `seed ${seed}: ${label} charged ${x.toFixed(3)}x`);
    }
    assert.ok(cf.hiddenShare > 0.2, `seed ${seed}: hidden ${cf.hiddenShare}`);
    assert.ok(cf.guessedImageShare > 0.1 && cf.guessedImageMaxShare > 3 * cf.guessedImageShare - 0.01);
    assert.equal(cf.imageNote, true);
    const text = footer(L);
    assert.match(text, /Low confidence: 36 images have no size in the transcript \(the image data is missing or unreadable\)\. Each was counted as a 1280x720 screenshot \(~1\.2k tokens\), [\d.]+% of input; at the most one image can cost on the model that carried them \(~4\.8k tokens\) they would be [\d.]+%\. So the share charged to images is uncertain/);
    const j = sessionJson(L, []).confidence;
    assert.equal(j.lowConfidence, true);
    assert.equal(j.imageLowConfidence, true);
    assert.equal(j.imagesOfUnknownSize, 36);
    assert.ok(j.imagesOfUnknownSizeShare >= 0.1 && j.imageShare >= j.imagesOfUnknownSizeShare);
    assert.ok(j.imagesOfUnknownSizeMaxShare > j.imagesOfUnknownSizeShare);
  }
});

/** 60 shell outputs on `model`, with a screenshot of no readable size (true cost `tok`) every tenth call. */
function fewShots(seed, model, tok) {
  const r = rng(seed);
  const steps = [{ k: 'prompt', chars: 400 }];
  for (let i = 0; i < 60; i++) {
    if (i % 10 === 9) steps.push({ k: 'tool', name: 'mcp__playwright__browser_take_screenshot', input: {}, chars: 60, dens: 0.3, label: SHOT, imgs: [tok] });
    else steps.push({ k: 'tool', name: 'Bash', input: { command: 'npm test' }, chars: Math.round(1000 + 6000 * r()), dens: 0.28, label: 'Shell: npm test' });
    if (i % 8 === 7) steps.push({ k: 'end', chars: 300 }, { k: 'prompt', chars: 300 });
  }
  steps.push({ k: 'end', chars: 300 });
  return gen(steps, { model });
}

test('the image note is judged at the most one image can cost on the tier, so a low default cannot keep it quiet', async () => {
  // Opus 4.8: six 4,000-token screenshots are ~14% of input, but only ~4% at the default size; at
  // the high tier's 4,784 they could be ~16%, so the note fires
  const opus = await fewShots(1, 'claude-opus-4-8', 4000);
  const o = opus.L.confidence;
  assert.equal(o.guessedImageCount, 6);
  assert.ok(o.guessedImageShare < 0.06, `charged ${o.guessedImageShare}`);
  assert.ok(o.guessedImageMaxShare >= 0.12 && o.guessedImageMaxShare < 0.2, `could be ${o.guessedImageMaxShare}`);
  assert.equal(o.imageNote, true);
  assert.match(footer(opus.L), /Low confidence: 6 images have no size in the transcript/);
  // Sonnet 4.6: the same six screenshots can cost at most 1,568 each, under 10% of input: no note
  const sonnet = await fewShots(1, 'claude-sonnet-4-6', 1500);
  const so = sonnet.L.confidence;
  assert.equal(so.guessedImageCount, 6);
  assert.ok(so.guessedImageMaxShare > 0.05 && so.guessedImageMaxShare < 0.1, `could be ${so.guessedImageMaxShare}`);
  assert.equal(so.imageNote, false);
  assert.doesNotMatch(footer(sonnet.L), /Low confidence/);
  assert.equal(sessionJson(sonnet.L, []).confidence.imageLowConfidence, false);
});

test('two pasted screenshots of unknown size on Opus 4.8: the excess above the bar is found, and no image note (R8-L1)', async () => {
  // README: two 4,200-token screenshots in a plain Opus 4.8 session (80 tool calls, pasted at turns
  // 3 and 9) had 35% to 47% of their tokens found as hidden content, 64% to 76% counting the 1,196
  // each is charged as (seeds 1-6, and with the screenshots at turns 2 and 12)
  for (const seed of [1, 3]) {
    const base = tmp('bw-img2-');
    const home = join(base, 'home'), cwd = join(base, 'app');
    mkdirSync(cwd, { recursive: true });
    const g = gen7({ home, cwd, model: 'claude-opus-4-8', steps: session({ seed, n: 80, cwd, model: 'claude-opus-4-8', promptAt: { 3: { imgs: [4200] }, 9: { imgs: [4200] } } }) });
    const L = attribute(await parseClaudeSession(g.file));
    assert.equal(L.totals.all, g.total);
    const found = hiddenOf(L) / g.truth.docs;
    const counted = (hiddenOf(L) + L.confidence.media) / g.truth.docs;
    assert.ok(found > 0.33 && found < 0.49, `seed ${seed}: ${found.toFixed(3)} found`);
    assert.ok(counted > 0.62 && counted < 0.78, `seed ${seed}: ${counted.toFixed(3)} found or counted`);
    assert.equal(L.confidence.guessedImageCount, 2);
    assert.equal(L.confidence.imageNote, false);
  }
});

test('a tokenizer switch with images of unknown size in context is not measured, and the footer says so (R8-M2)', async () => {
  // nine screenshots with no size in the data on Sonnet 4.6, then a /model switch to Opus 4.8 while
  // they are in context: the switch is not measured, and the published 1.3 is used (round8.test.js
  // has the same case with the screenshots' real cost changing with the tier)
  const r = rng(2);
  const steps = [{ k: 'prompt', chars: 300 }];
  for (let i = 0; i < 60; i++) {
    if (i === 30) steps.push({ k: 'model', model: 'claude-opus-4-8' });
    if (i < 28 && i % 3 === 1) steps.push({ k: 'tool', name: 'mcp__playwright__browser_take_screenshot', input: {}, chars: 60, dens: 0.3, label: SHOT, imgs: [1560] });
    else steps.push({ k: 'tool', name: 'Bash', input: { command: 'npm test' }, chars: Math.round(1000 + 5000 * r()), dens: 0.28, label: 'Shell: npm test' });
    if (i % 7 === 6) steps.push({ k: 'end', chars: 300 }, { k: 'prompt', chars: 300 });
  }
  steps.push({ k: 'end', chars: 300 });
  const { L } = await gen(steps);
  const c = L.calibration;
  assert.equal(c.tokenizerSwitches, 0);
  assert.equal(c.tokenizerSwitchesSkipped, 1);
  assert.equal(c.tokenizerSwitchesSkippedDoc, 1);
  assert.equal(c.tokenizerRatio, 1.3);
  // the images were carried on both tiers: the note gives both bounds
  assert.deepEqual(L.confidence.guessedImageSchemes, ['std', 'high']);
  assert.equal(L.confidence.imageNote, true);
  assert.match(footer(L), /at the most one image can cost on each request's model \(~1\.6k or ~4\.8k tokens\) they would be/);
  assert.equal(c.tokenizerSwitchesSkippedImage, 1);
  // the screenshots are charged at the default whatever the ratio; where the difference goes depends
  // on the way the switch went (R9-L2, R10-L2)
  assert.match(footer(L), /taken to use 1\.30x the tokens for the same content \(the published ratio; the one switch came while images whose size the transcript does not show were in context, so it could not be measured\)\. The switch was to the newer tokenizer: if the real ratio is higher, the difference is mostly found as content the transcript does not show; if it is lower, it comes out of that content first and the rest is spread over the other causes\./);
  assert.doesNotMatch(footer(L), /counted with that content/);
});

// ---------------------------------------------------------------- the rate note, end to end (R7-L2)

/**
 * A clean start of `nEarly` shell outputs at density `early`, then a pasted 1280x720 screenshot
 * (its size in the data), then `nLate` outputs at density `late` (CJK text or minified JSON is
 * denser than English prose; nothing is hidden).
 */
function shift(seed, { early, late, nEarly = 24, nLate = 40 }) {
  const r = rng(seed);
  const steps = [{ k: 'prompt', chars: 400 }];
  const tool = (dens, cmd) => ({ k: 'tool', name: 'Bash', input: { command: cmd }, chars: Math.round(1500 + 5000 * r()), dens: dens * (0.92 + 0.16 * r()), label: `Shell: ${cmd}` });
  const block = (n, dens, cmd) => {
    for (let i = 0; i < n; i++) {
      steps.push(tool(dens, cmd));
      if (i % 6 === 5) steps.push({ k: 'end', chars: 300 }, { k: 'prompt', chars: 300 });
    }
    steps.push({ k: 'end', chars: 300 });
  };
  block(nEarly, early, 'npm run docs');
  steps.push({ k: 'prompt', chars: 200, imgs: [claudeImageTokens(1280, 720)] });
  block(nLate, late, 'npm run export');
  return gen(steps, { sizes: [[1280, 720]] });
}

test('the rate note fires end to end when the rate moves after the first image, in either direction', async () => {
  for (const [early, late, word] of [[0.22, 0.45, 'denser'], [0.42, 0.21, 'less dense']]) {
    const { L, home, cwd } = await shift(1, { early, late });
    const cf = L.confidence;
    // the session was refitted on every request: no step was found, so the old loop would have
    // stopped at the document-free rate
    assert.equal(L.calibration.steps, 0);
    assert.ok(Math.abs(cf.rateShift) > 0.15, `shift ${cf.rateShift}`);
    assert.equal(Math.sign(cf.rateShift), early < late ? 1 : -1);
    assert.ok(cf.cleanSteps >= RATE_NOTE_MIN, `${cf.cleanSteps} increments`);
    assert.equal(cf.rateNote, true);
    const r = run([], { home, cwd });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Low confidence in the fitted rate: [\d.]+ chars\/token, against [\d.]+ on the requests before any PDF or image was in context/);
    assert.match(r.out, new RegExp(`may be ${word} than the content before it`));
    const j = JSON.parse(run(['--json'], { home, cwd }).out).confidence;
    assert.equal(j.rateLowConfidence, true);
    assert.equal(j.lowConfidence, true);
    assert.ok(Math.abs(j.rateShift) > 0.15 && j.rateShiftStdError > 0);
  }
});

test('the rate note stays quiet end to end on a clean session, and on too few document-free requests', async () => {
  // the same density on both sides of the image
  const same = await shift(1, { early: 0.28, late: 0.3 });
  assert.equal(same.L.confidence.rateNote, false);
  const r = run([], { home: same.home, cwd: same.cwd });
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /Low confidence/);
  assert.equal(JSON.parse(run(['--json'], { home: same.home, cwd: same.cwd }).out).confidence.lowConfidence, false);
  // a real density change, but measured on too few document-free requests to tell it from the mix
  const few = await shift(1, { early: 0.22, late: 0.45, nEarly: 8 });
  assert.ok(Math.abs(few.L.confidence.rateShift) > 0.1, `shift ${few.L.confidence.rateShift}`);
  assert.ok(few.L.confidence.cleanSteps < RATE_NOTE_MIN);
  assert.equal(few.L.confidence.rateNote, false);
  assert.doesNotMatch(run([], { home: few.home, cwd: few.cwd }).out, /Low confidence in the fitted rate/);
});

test('a big screenshot of known size is flagged as a big output by its token cost', async () => {
  const sizes = [];
  const steps = browser(2, () => {
    sizes.push([3840, 2160]);
    return 4784;
  });
  const { L } = await gen(steps, { model: 'claude-opus-4-8', sizes });
  const f = detectAll(L, { bigTokens: 4000 }).find((x) => x.id === 'big:mcp_out|playwright:browser_take_screenshot');
  assert.ok(f, 'screenshots flagged');
  assert.match(f.title, /~4\.8k per call/);
});

test('images in context at a tokenizer switch are taken off before the ratio is measured', async () => {
  // ten 1092x1092 screenshots (1,521 tokens on both tiers: pixels, not the tokenizer) are in
  // context when the session switches from Sonnet 4.6 to Opus 4.8 (true ratio 1.3 for text)
  const r = rng(5);
  const steps = [{ k: 'prompt', chars: 300, imgs: Array(10).fill(1521) }];
  for (let i = 0; i < 40; i++) {
    if (i === 20) steps.push({ k: 'model', model: 'claude-opus-4-8' });
    steps.push({ k: 'tool', name: 'Bash', input: { command: 'npm test' }, chars: Math.round(1000 + 4000 * r()), dens: 0.28, label: 'Shell: npm test' });
  }
  steps.push({ k: 'end', chars: 300 });
  const { L } = await gen(steps, { sizes: Array(10).fill([1092, 1092]) });
  assert.equal(L.calibration.tokenizerSwitches, 1);
  assert.ok(Math.abs(L.calibration.tokenizerRatio - 1.3) < 0.02, `ratio ${L.calibration.tokenizerRatio}`);
  // images of known size are not counted as of unknown size, and raise no image note
  assert.equal(L.confidence.guessedImageCount, 0);
  assert.equal(L.confidence.imageNote, false);
});

test('the rate note stays quiet when a mix of dense and sparse outputs moves the rate by chance', async () => {
  // half the outputs at 0.2 tokens/char and half at 0.45: by chance the document-free start is
  // 10-17% off the session's rate, about one standard error (seeds 2 and 3)
  for (const seed of [2, 3]) {
    const r = rng(seed);
    const steps = [{ k: 'prompt', chars: 400 }];
    const tool = () => ({ k: 'tool', name: 'Bash', input: { command: 'npm run x' }, chars: Math.round(500 + 11500 * r()), dens: r() < 0.5 ? 0.2 : 0.45, label: 'Shell: npm run x' });
    for (let i = 0; i < 18; i++) steps.push(tool());
    steps.push({ k: 'end', chars: 300 }, { k: 'prompt', chars: 200, imgs: [1196] });
    for (let i = 0; i < 40; i++) steps.push(tool());
    steps.push({ k: 'end', chars: 300 });
    const { L } = await gen(steps, { sizes: [[1280, 720]] });
    const cf = L.confidence;
    assert.ok(Math.abs(cf.rateShift) >= 0.1 && cf.cleanSteps >= RATE_NOTE_MIN, `seed ${seed}: shift ${cf.rateShift}, ${cf.cleanSteps} increments`);
    assert.ok(Math.abs(cf.rateShift) < 2 * cf.rateShiftSE, `seed ${seed}: ${cf.rateShift} vs se ${cf.rateShiftSE}`);
    assert.equal(cf.rateNote, false, `seed ${seed}`);
  }
});

test('a hidden step is not counted as one of the increments that measure the rate\'s spread', async () => {
  // the denser-later session, plus 30k tokens the transcript does not show from request 50 on (no
  // image or document next to it): found as a step; the note still fires
  let call = 0;
  const edit = (t) => t.split('\n').map((line) => {
    if (!line.includes('"cache_read_input_tokens"')) return line;
    const o = JSON.parse(line);
    if (o.type !== 'assistant') return line;
    const id = o.message.id;
    if (id !== edit.last) {
      edit.last = id;
      call++;
    }
    if (call >= 50) o.message.usage.cache_read_input_tokens += 30000;
    return JSON.stringify(o);
  }).join('\n');
  const r = rng(1);
  const steps = [{ k: 'prompt', chars: 400 }];
  const tool = (dens) => ({ k: 'tool', name: 'Bash', input: { command: 'npm run x' }, chars: Math.round(1500 + 5000 * r()), dens: dens * (0.92 + 0.16 * r()), label: 'Shell: npm run x' });
  for (let i = 0; i < 24; i++) steps.push(tool(0.22));
  steps.push({ k: 'end', chars: 300 }, { k: 'prompt', chars: 200, imgs: [1196] });
  for (let i = 0; i < 40; i++) steps.push(tool(0.45));
  steps.push({ k: 'end', chars: 300 });
  const { L } = await gen(steps, { sizes: [[1280, 720]], edit });
  assert.equal(L.calibration.steps, 1);
  assert.equal(L.confidence.rateNote, true);
});

test('an image of unknown size on a model id burnwhy does not recognise is bounded at the high tier (R9-L1)', () => {
  // priced on the standard tier (known sizes), but the note's bound can't be kept low by an unknown id
  assert.equal(schemeOf('claude', 'other'), 'std');
  assert.equal(capSchemeOf('claude', 'other'), 'high');
  assert.equal(capSchemeOf('claude', 'claude-new'), 'high');
  assert.equal(capSchemeOf('claude', 'claude-old'), 'std');
  assert.equal(capSchemeOf('codex', 'other'), 'oai');
  assert.equal(MAX_IMAGE_TOKENS[capSchemeOf('claude', 'other')], 4784);
});
