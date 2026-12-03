// Independent review, round 8 (reviewing 5a64bea): images counted in tokens from their pixel size
// (src/images.js), images of unknown size sized from the session's own jumps, PDFs as one page
// image, and the rate note's new bar. Sessions come from round8-gen.js, written from scratch for
// this round: real image files (PNG, JPEG with EXIF, WebP), real multi-page PDFs, screenshots that
// arrive with dense page text in the same tool result, images with a file path in place of the
// data, and an image truth from a port of Anthropic's published Python reference. Open findings were
// todo tests named after the finding (see burnwhy.review8.md); R8-M1 and R8-M2 are fixed and now
// plain tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { parseClaudeSession } from '../../src/claude.js';
import { parseCodexSession } from '../../src/codex.js';
import { attribute } from '../../src/attribute.js';
import { sessionJson } from '../../src/render.js';
import { imageSize, claudeImageTokens } from '../../src/images.js';
import { gen8, genCodex8, prng, pngFile, jpegFile, webpFile, trueImageTokens } from './round8-gen.js';
import { tmp } from './helpers.js';

const groupOf = (c) => {
  if (['system', 'tools', 'mcp_tools', 'unseen', 'skills'].includes(c.cat)) return 'fixed';
  if (c.cat === 'output') return null;
  if (['reply', 'tool_input'].includes(c.cat)) return 'replies';
  if (c.cat === 'instructions') return 'reminders';
  if (c.cat === 'prompt') return 'prompts';
  if (c.cat === 'compact_summary') return 'summary';
  if (c.cat === 'hidden' || c.cat === 'overfixed') return 'hidden';
  return c.label;
};
function score(L, truth, imgLabels = []) {
  const est = {};
  for (const c of L.causes) {
    const g = groupOf(c);
    if (g) est[g] = (est[g] || 0) + c.exact;
  }
  let err = 0, tot = 0;
  for (const [g, v] of Object.entries(truth)) {
    if (imgLabels.includes(g)) continue;
    err += Math.abs((est[g] || 0) - v);
    tot += v;
  }
  return { est, textErr: err / tot, ratio: (g) => (est[g] || 0) / truth[g] };
}

const u = (r, a, b) => a + (b - a) * r();
const FILES = ['src/api/orders.ts', 'src/api/cart.ts', 'src/db/models.ts', 'web/App.tsx'];
function coding(r, cwd) {
  const x = r();
  if (x < 0.3) {
    const f = FILES[Math.floor(r() * FILES.length)];
    return { k: 'tool', name: 'Read', input: { file_path: `${cwd}/${f}` }, label: `Read ${f}`, chars: Math.round(u(r, 1200, 20000)), dens: u(r, 0.27, 0.33) };
  }
  if (x < 0.45) return { k: 'tool', name: 'Bash', input: { command: 'pnpm test' }, label: 'Shell: pnpm test', chars: Math.round(u(r, 2000, 14000)), dens: u(r, 0.24, 0.3) };
  if (x < 0.58) return { k: 'tool', name: 'Grep', input: { pattern: 'cart', output_mode: 'content' }, label: 'Search results: Grep', chars: Math.round(u(r, 300, 6000)), dens: u(r, 0.3, 0.38) };
  if (x < 0.72) return { k: 'tool', name: 'Edit', input: { file_path: `${cwd}/src/api/cart.ts`, old_string: 'x', new_string: 'y' }, label: 'Tool output: Edit', chars: Math.round(u(r, 120, 600)), dens: 0.3 };
  if (x < 0.86) return { k: 'tool', name: 'mcp__github__get_pull_request', input: { n: 41 }, label: 'MCP output: github get_pull_request', chars: Math.round(u(r, 2000, 18000)), dens: u(r, 0.36, 0.44) };
  return { k: 'tool', name: 'WebFetch', input: { url: 'https://example.org/x', prompt: 's' }, label: 'Web: WebFetch', chars: Math.round(u(r, 2000, 12000)), dens: u(r, 0.21, 0.25) };
}
function build(seed, n, cwd, { before = {}, tool = null, promptAt = {} } = {}) {
  const r = prng(seed);
  const s = [];
  let i = 0, t = 0;
  while (i < n) {
    s.push({ k: 'prompt', chars: Math.round(100 + 800 * r()), ...(promptAt[t] || {}) });
    const m = 1 + Math.floor(r() * 6);
    for (let j = 0; j < m && i < n; j++, i++) {
      for (const b of before[i] || []) s.push(b);
      s.push((tool && tool(i, r)) || coding(r, cwd));
    }
    s.push({ k: 'end', chars: Math.round(150 + 900 * r()) });
    t++;
  }
  return s;
}
async function run(steps, { seed = 1, model = 'claude-sonnet-4-6' } = {}) {
  const base = tmp('bw-r8-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const g = gen8({ home, cwd, seed, steps: steps(cwd), model });
  const L = attribute(await parseClaudeSession(g.file));
  assert.equal(L.totals.all, g.total, 'totals stay exact');
  assert.equal(Math.round(L.causes.reduce((a, c) => a + c.exact, 0)), g.total, 'causes add up');
  return { g, L };
}

const SHOT = 'MCP output: claude-in-chrome computer';
const chrome = (missing) => (i, r) => {
  const x = r();
  if (x < 0.45) return { k: 'tool', name: 'mcp__claude-in-chrome__computer', input: { action: 'screenshot' }, label: SHOT, chars: Math.round(u(r, 1500, 6000)), dens: u(r, 0.38, 0.45), imgs: [{ w: 1456, h: 816, fmt: 'jpeg', missing }] };
  if (x < 0.75) return { k: 'tool', name: 'mcp__claude-in-chrome__get_page_text', input: {}, label: 'MCP output: claude-in-chrome get_page_text', chars: Math.round(u(r, 6000, 20000)), dens: u(r, 0.33, 0.42) };
  return { k: 'tool', name: 'mcp__claude-in-chrome__navigate', input: { url: 'https://shop.example/x' }, label: 'MCP output: claude-in-chrome navigate', chars: Math.round(u(r, 100, 400)), dens: 0.3 };
};

// ---------------------------------------------------------------- image files and costs

test('round8: pixel sizes from valid PNG, JPEG (EXIF, rotated) and WebP files, MIME-wrapped base64, and cut-off data', () => {
  const r = prng(3);
  for (const [w, h] of [[1456, 816], [2880, 1800], [1170, 2532], [1, 1], [8000, 300]]) {
    for (const buf of [pngFile(w, h, r), jpegFile(w, h, { orientation: 6, exifBytes: 60000 }), webpFile(w, h)]) {
      const b64 = buf.toString('base64');
      assert.deepEqual(imageSize(b64), { w, h });
      assert.deepEqual(imageSize(b64.replace(/(.{76})/g, '$1\r\n')), { w, h }, 'MIME line breaks');
      // cut off: either the true size or no size, never a wrong one
      for (const n of [20, 40, 100, 1000, 60000]) {
        const got = imageSize(b64.slice(0, n));
        assert.ok(got === null || (got.w === w && got.h === h), `${w}x${h} cut at ${n}: ${JSON.stringify(got)}`);
      }
    }
  }
});

test('round8: token cost matches a port of Anthropic\'s published Python reference on 3,000 random sizes', () => {
  const r = prng(11);
  for (let i = 0; i < 3000; i++) {
    const w = 1 + Math.floor(r() * 8000), h = 1 + Math.floor(r() * 8000);
    assert.equal(claudeImageTokens(w, h, 'standard'), trueImageTokens(w, h, 'claude-sonnet-4-6'), `${w}x${h} standard`);
    assert.equal(claudeImageTokens(w, h, 'high'), trueImageTokens(w, h, 'claude-opus-4-8'), `${w}x${h} high`);
  }
});

// ---------------------------------------------------------------- sessions

test('round8: screenshots of known size that come with dense page text are charged near their cost, with no note', async () => {
  for (const seed of [1, 2]) {
    const { g, L } = await run((cwd) => build(seed, 60, cwd, { tool: chrome(false) }), { seed, model: 'claude-opus-4-8' });
    const sc = score(L, g.truth, [SHOT]);
    assert.ok(sc.ratio(SHOT) > 0.88 && sc.ratio(SHOT) < 1.08, `seed ${seed}: screenshots ${sc.ratio(SHOT).toFixed(3)}x`);
    assert.ok(sc.textErr < 0.13, `seed ${seed}: text error ${sc.textErr}`);
    assert.equal(L.confidence.guessedImageShare, 0);
    assert.equal(L.confidence.rateNote, false);
    assert.ok(L.confidence.hiddenShare < 0.005);
  }
});

test('round8: pasted Retina, rotated-JPEG and WebP screenshots on Opus 4.8 cost what the reference says', async () => {
  const imgs = [{ w: 2880, h: 1800 }, { w: 1920, h: 1080, fmt: 'jpeg', orientation: 6 }, { w: 1440, h: 900, fmt: 'webp' }];
  const { g, L } = await run((cwd) => build(1, 60, cwd, { promptAt: { 2: { imgs: [imgs[0]] }, 6: { imgs: [imgs[1]] }, 9: { imgs: [imgs[2]] } } }), { model: 'claude-opus-4-8' });
  // every image is counted: the share charged to images equals the truth to the token
  const trueImg = Object.values(g.truthImg).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(L.confidence.media / trueImg - 1) < 0.002, `images ${L.confidence.media} vs ${trueImg}`);
  assert.equal(L.confidence.rateNote, false);
});

test('round8: real multi-page PDFs (1, 3 and 12 pages at 3,500 tokens a page) leave text causes and the rate as without them', async () => {
  const none = await run((cwd) => build(2, 80, cwd));
  const pdf = await run((cwd) => build(2, 80, cwd, { promptAt: { 2: { pdf: { pages: 1, perPage: 3500 } }, 7: { pdf: { pages: 3, perPage: 3500 } }, 12: { pdf: { pages: 12, perPage: 3500 } } } }));
  const a = score(none.L, none.g.truth), b = score(pdf.L, pdf.g.truth, ['prompts']);
  assert.ok(Math.abs(b.textErr - a.textErr) < 0.01, `text error ${b.textErr} vs ${a.textErr}`);
  // a 1-page PDF at turn 2 is mostly under the bar (12-23% found) and is carried all session: the
  // rate moves +1.3% on this seed (README: an unfound 2-page PDF moves it under 1%)
  assert.ok(Math.abs(pdf.L.calibration.k / none.L.calibration.k - 1) < 0.02, `k ${pdf.L.calibration.k} vs ${none.L.calibration.k}`);
  assert.ok(pdf.L.confidence.hiddenShare >= 0.05, 'the hidden note covers the PDFs');
});

test('round8: Codex rollouts with real PNG data URLs are charged their patch cost', async () => {
  const base = tmp('bw-r8c-');
  const home = join(base, 'home'), cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  // gpt-5.5 at `high` detail (2,500 patches, 2,048 px) gives the same as burnwhy's gpt-5.2 sizing for these
  const oai = (w, h) => {
    const f = Math.min(1, 2048 / Math.max(w, h));
    return Math.ceil(Math.ceil(Math.floor(w * f) / 32) * Math.ceil(Math.floor(h * f) / 32) * 1.2);
  };
  const g = genCodex8({ home, cwd, seed: 1, responses: 60, compactAt: 30, shots: { 8: [[1920, 1080]], 20: [[1280, 720]], 40: [[1280, 720]] }, imgTok: oai });
  const L = attribute(await parseCodexSession(g.file));
  assert.equal(L.totals.all, g.total);
  assert.equal(L.confidence.guessedImageShare, 0);
  assert.ok(L.confidence.media > 0);
});

test('round8: the rate note stays quiet on 20 clean sessions with a pasted screenshot after 4 to 9 turns', async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const { L } = await run((cwd) => build(seed, 70, cwd, { promptAt: { [4 + (seed % 6)]: { imgs: [{ w: 1920, h: 1080 }] } } }), { seed });
    assert.equal(L.confidence.rateNote, false, `seed ${seed}: shift ${L.confidence.rateShift} se ${L.confidence.rateShiftSE}`);
  }
});

test('round8: the rate note fires when image data overstates what was sent (estimate 2.4x the real cost)', async () => {
  // 20 clean tool calls, then a screenshot every third call whose data says 2880x1800 (4,784 tokens
  // on Opus 4.8) but which cost 2,000 (as if a smaller copy was sent)
  for (const seed of [1, 2]) {
    const { L } = await run((cwd) => build(seed, 70, cwd, { tool: (i) => (i >= 20 && i % 3 === 0 ? { k: 'tool', name: 'mcp__playwright__browser_take_screenshot', input: {}, label: 'MCP output: playwright browser_take_screenshot', chars: 60, dens: 0.3, imgs: [{ w: 2880, h: 1800, tok: 2000 }] } : null) }), { seed, model: 'claude-opus-4-8' });
    assert.equal(L.confidence.rateNote, true, `seed ${seed}: shift ${L.confidence.rateShift}`);
  }
});

// ---------------------------------------------------------------- findings (fixed after round 8)

// R8-M1. Images of unknown size get one size, the median jump where they arrive. When most of them
// are small (zoom crops, 240x160 = 54 tokens) and the rest are full screenshots (1920x1080 = 1,560
// on Sonnet 4.6), every image is counted at ~50 tokens: images are charged 0.09-0.17x, the big ones'
// excess goes to text causes (text error up to 22%, against 11-14% for the same session without
// images), and the note, which measures the guessed images at the guessed size, stays quiet though
// images of unknown size are 10-17% of input.
// Builder, after round 8: images of unknown size are no longer sized from the session. They count at
// the default 1,196 (here 1.3-2.9x their real cost on seeds 1-6), and the image note is judged at the
// most one image can cost on the tier (1,568 here): 32-41% of input, so it fires on every seed.
test('round8: images of unknown size and mixed sizes are charged near their cost, or the report says it cannot', async () => {
  for (const seed of [1, 2, 4]) {
    const { g, L } = await run((cwd) => build(seed, 70, cwd, { tool: (i, r) => (i % 2 ? { k: 'tool', name: 'mcp__browser__zoom', input: {}, label: 'MCP output: browser zoom', chars: 40, dens: 0.3, imgs: [r() < 0.6 ? { w: 240, h: 160, missing: true } : { w: 1920, h: 1080, missing: true }] } : null) }), { seed });
    const x = score(L, g.truth, ['MCP output: browser zoom']).ratio('MCP output: browser zoom');
    assert.ok((x > 0.6 && x < 1.5) || L.confidence.imageNote || L.confidence.hiddenShare >= 0.05, `seed ${seed}: images charged ${x.toFixed(3)}x, no note`);
    // builder: the images are 10-24% of input here, so the note fires whatever they were charged
    assert.equal(L.confidence.imageNote, true, `seed ${seed}`);
    // the only note here: --json flags it too
    const j = sessionJson(L, []).confidence;
    assert.equal(j.imageLowConfidence, true);
    assert.equal(j.lowConfidence, true, `seed ${seed}: hidden ${j.unexplainedShare}, spread ${j.spreadShare}`);
  }
});

// R8-M2. Images of unknown size that arrived on Sonnet 4.6 (sized from their jumps there) are still in
// context at a switch to Opus 4.8, where they cost more (1920x1080: 1,560 -> 2,691). Opus requests use
// the unmeasured default (1,196), the switch is measured anyway, and the difference goes into the
// tokenizer ratio: the footer says 1.48-1.54x "measured at 1 switch" for a true 1.30; screenshots are
// charged 0.55x and no note appears.
// Builder, after round 8: a switch with an image of unknown size in context is skipped like one with
// hidden content, so the published 1.3 is used and the footer says why.
test('round8: a tokenizer switch with images of unknown size in context is not measured from them', async () => {
  const shot = { k: 'tool', name: 'mcp__playwright__browser_take_screenshot', input: {}, label: 'MCP output: playwright browser_take_screenshot', chars: 60, dens: 0.3, imgs: [{ w: 1920, h: 1080, missing: true }] };
  const { L } = await run((cwd) => build(1, 70, cwd, { before: { 30: [{ k: 'model', model: 'claude-opus-4-8' }] }, tool: (i) => (i < 28 && i % 3 === 1 ? shot : null) }));
  const c = L.calibration;
  assert.ok(c.tokenizerSwitches === 0 || Math.abs(c.tokenizerRatio - 1.3) < 0.05, `ratio ${c.tokenizerRatio} measured at ${c.tokenizerSwitches}`);
});
