// Independent review, round 7 (reviewing 341d9bf): the rate fit that starts from requests with no
// image or document in context, jumps next to a document left out of the fit, and the two new
// low-confidence notes (input spread over visible causes; a fitted rate far from the document-free
// one). Ten realistic sessions with a known answer (round7-gen.js: every tool output has its own
// density, outputs from a few hundred characters to 60k, screenshots at their real token cost,
// PDFs, compactions that keep messages, rewinds, a model switch, Codex). Open findings are todo tests
// named after the finding (see burnwhy.review7.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { parseClaudeSession } from '../../src/claude.js';
import { parseCodexSession } from '../../src/codex.js';
import { attribute } from '../../src/attribute.js';
import { gen7, genCodex, session, rng } from './round7-gen.js';
import { gen6 } from './round6-gen.js';
import { steps5 } from './round5-gen.js';
import { tmp } from './helpers.js';

const mk = (name) => ({ k: 'mark', name });
// burnwhy's causes, grouped the way the generator keys its truth
const groupOf = (c) => {
  if (['system', 'tools', 'mcp_tools', 'unseen'].includes(c.cat)) return 'fixed';
  if (c.cat === 'output') return null;
  if (['reply', 'tool_input'].includes(c.cat)) return 'replies';
  if (c.cat === 'instructions') return 'reminders';
  if (c.cat === 'prompt') return 'prompts';
  if (c.cat === 'compact_summary') return 'summary';
  if (c.cat === 'hidden' || c.cat === 'overfixed') return 'hidden';
  return c.label;
};
const SHOT = 'MCP output: playwright browser_take_screenshot';
function measure(L, truth) {
  const est = {};
  for (const c of L.causes) {
    const g = groupOf(c);
    if (g) est[g] = (est[g] || 0) + c.exact;
  }
  // text-only causes: everything but what carries an image or PDF (and its hidden part)
  let err = 0, tot = 0;
  for (const [g, v] of Object.entries(truth)) {
    if (['docs', 'prompts', 'hidden', SHOT].includes(g)) continue;
    assert.ok(g in est, `no cause for ${g}`);
    err += Math.abs(est[g] - v);
    tot += v;
  }
  const cf = L.confidence;
  const notes = [];
  if (cf.hiddenShare >= 0.05) notes.push('hidden');
  if (cf.spreadShare >= 0.05) notes.push('spread');
  // builder, R7-L1: the rate note's bar (a minimum of document-free increments and a shift several
  // standard errors wide) is decided in attribute() as confidence.rateNote
  if (cf.rateNote) notes.push('rate');
  // builder, R7-M1 and R8-M1: images whose size the transcript does not give, judged at the most one
  // image can cost (confidence.imageNote)
  if (cf.imageNote) notes.push('images');
  return { est, textErr: err / tot, notes, k: L.calibration.k, cleanK: cf.cleanK, ratio: (g) => est[g] / truth[g] };
}

const CASES = {
  plain: (seed, cwd) => ({ steps: session({ seed, n: 80, cwd }) }),
  shots46: (seed, cwd) => ({ steps: session({ seed, n: 80, cwd, promptAt: { 3: { imgs: [1450] }, 9: { imgs: [1200] } } }) }),
  browser48: (seed, cwd) => ({ model: 'claude-opus-4-8', steps: session({ seed, n: 70, cwd, browser: true, model: 'claude-opus-4-8' }) }),
  pdfKeepRewind: (seed, cwd) => ({ steps: session({ seed, n: 90, cwd, promptAt: { 4: { pdf: { pages: 12, perPage: 1900 } } }, turnAt: { 9: [mk('k')], 10: [{ k: 'compact', keep: 'k' }], 12: [mk('a')], 14: [{ k: 'rewind', to: 'a' }] } }) }),
  pdfWithLog: (seed, cwd) => ({ steps: session({ seed, n: 80, cwd, extra: { 20: [{ k: 'prompt', chars: 50000, pdf: { pages: 8, perPage: 2100 } }] }, turnAt: { 14: [{ k: 'compact' }] } }) }),
  longSmall: (seed, cwd) => ({ shape: false, steps: session({ seed, n: 150, cwd, small: true, turnAt: { 5: [mk('r1')], 7: [{ k: 'rewind', to: 'r1' }], 10: [{ k: 'compact' }], 17: [mk('k')], 18: [{ k: 'compact', keep: 'k' }], 21: [mk('r2')], 22: [{ k: 'rewind', to: 'r2' }], 27: [{ k: 'compact' }] } }) }),
  smallShot: (seed, cwd) => ({ steps: session({ seed, n: 70, cwd, small: true, extra: { 5: [{ k: 'prompt', chars: 200, imgs: [1500] }] } }) }),
  switchDoc: (seed, cwd) => ({ steps: session({ seed, n: 80, cwd, promptAt: { 2: { imgs: [1400] }, 12: { pdf: { pages: 6, perPage: 2000 } } }, turnAt: { 6: [{ k: 'model', model: 'claude-opus-4-8' }] } }) }),
  codex: (seed) => ({ codex: { seed, responses: 60, compactAt: 35, imageAt: { 10: [1105], 40: [1105] } } }),
  firstShot: (seed, cwd) => ({ model: 'claude-opus-4-8', steps: session({ seed, n: 90, cwd, model: 'claude-opus-4-8', promptAt: { 0: { imgs: [4200] }, 12: { pdf: { pages: 15, perPage: 2000 } } }, turnAt: { 9: [mk('k')], 10: [{ k: 'compact', keep: 'k' }] } }) }),
};

async function run(name, seed = 1, custom = null) {
  const base = tmp('bw-r7-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  const c = custom || CASES[name](seed, cwd);
  let g, s;
  if (c.codex) {
    g = genCodex({ home, cwd, ...c.codex });
    s = await parseCodexSession(g.file);
  } else {
    g = gen7({ home, cwd, steps: c.steps, model: c.model, shape: c.shape ?? true });
    s = await parseClaudeSession(g.file);
  }
  const L = attribute(s);
  assert.equal(L.totals.all, g.total, `${name}: totals stay exact`);
  assert.equal(L.causes.reduce((a, x) => a + x.exact, 0).toFixed(3), g.total.toFixed(3), `${name}: causes add up`);
  return { g, s, L, m: measure(L, g.truth) };
}

test('round7: ten realistic sessions: exact totals, compactions and rewinds counted, text causes near the truth, the right notes', async () => {
  const want = {
    plain: { notes: [] },
    shots46: { notes: [] },
    // builder, R8-M1: the generator's image data has no pixel size, so the screenshots (3.2-4.8k
    // tokens each) are counted at the default 1,196: the excess above the step bar is found as
    // hidden content, the part under it is spread, and the image note says their share is uncertain
    browser48: { notes: ['hidden', 'spread', 'images'] },
    pdfKeepRewind: { notes: ['hidden'], rewinds: 1, compactions: 1 },
    pdfWithLog: { notes: ['spread'], compactions: 1 },
    longSmall: { notes: [], rewinds: 2, compactions: 3 },
    smallShot: { notes: [] },
    switchDoc: { notes: [] },
    // builder, R8-M1: two images whose data gives no size (1,105 tokens each, 2.7% of input on seed 1)
    // could be 12% at the most one Codex image can cost (4,916), so the image note says so
    codex: { notes: ['images'], compactions: 1 },
    firstShot: { notes: ['hidden'], compactions: 1 },
  };
  for (const [name, w] of Object.entries(want)) {
    const { s, m } = await run(name);
    assert.deepEqual(m.notes, w.notes, `${name}: notes`);
    assert.equal(s.rewinds || 0, w.rewinds || 0, `${name}: rewinds`);
    assert.equal(s.compactions.length, w.compactions || 0, `${name}: compactions`);
    // a single rate for content of different densities is off by ~8-13% on text causes; nothing
    // here should be far beyond that
    assert.ok(m.textErr < 0.16, `${name}: text causes off by ${(100 * m.textErr).toFixed(1)}%`);
  }
});

test('round7: sessions with no image or document get no document-free rate, no spread and no rate note', async () => {
  for (const name of ['plain', 'longSmall']) {
    for (let seed = 1; seed <= 4; seed++) {
      const { L } = await run(name, seed);
      assert.equal(L.confidence.cleanK, null, `${name} ${seed}`);
      assert.equal(L.confidence.spreadShare, 0, `${name} ${seed}`);
      assert.equal(L.confidence.rateShift, 0, `${name} ${seed}`);
    }
  }
});

test('round7: small tool outputs with a screenshot after the fifth request stay quiet', async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const { m } = await run('smallShot', seed);
    assert.deepEqual(m.notes, [], `seed ${seed}`);
  }
});

// R6-M1 on realistic sessions: an 8-page PDF pasted with a 50k-character log. Before 341d9bf the
// rate settled 6-9% above the document-free one with no note; now it stays near it and the spread
// note says how much was spread.
test('round7: a PDF pasted with a large log: the rate stays near the document-free one and most of the PDF is reported as spread', async () => {
  for (let seed = 1; seed <= 6; seed++) {
    const { m, L } = await run('pdfWithLog', seed);
    m.L = L;
    assert.ok(Math.abs(m.k / m.cleanK - 1) < 0.06, `seed ${seed}: k ${m.k.toFixed(4)} vs ${m.cleanK.toFixed(4)}`);
    // the PDF is 7-10% of these sessions' input; 5-7% is reported as spread (seed 4: 4.8%, just
    // under the note's 5% bar)
    assert.ok(m.L.confidence.spreadShare >= 0.045, `seed ${seed}: spread ${m.L.confidence.spreadShare}`);
  }
});

test('round7: rewinds above compactions whose earlier compaction kept a tail (cloud and local), and the tree rule next to a later compaction', async () => {
  const log = { k: 'tool', name: 'Bash', input: { command: 'cat build.log' }, chars: 60000, dens: 0.28, label: 'build.log' };
  const cases = {
    'cloud, twice': { turn: { 2: [mk('k')], 3: [{ k: 'compact', keep: 'k' }, { k: 'attach', type: 'hook_additional_context', chars: 3000 }, mk('a')], 5: [{ k: 'compact' }], 7: [{ k: 'rewind', to: 'a', cloud: 'twice' }] } },
    'local, marker only': { turn: { 2: [mk('k')], 3: [{ k: 'compact', keep: 'k' }, mk('a')], 5: [{ k: 'compact' }], 7: [{ k: 'rewind', to: 'a' }] } },
    'local, above two compactions': { turn: { 2: [mk('a')], 3: [{ k: 'compact' }], 5: [{ k: 'compact' }], 7: [{ k: 'rewind', to: 'a' }] } },
    'no marker, first kept message, then a compaction': { turn: { 3: [mk('k')], 5: [{ k: 'compact', keep: 'k' }], 7: [{ k: 'rewind', to: 'k', marker: false }], 8: [{ k: 'compact' }] }, at: { 13: [log] } },
  };
  for (const [name, o] of Object.entries(cases)) {
    const base = tmp('bw-r7-');
    const cwd = join(base, 'app');
    mkdirSync(cwd, { recursive: true });
    const g = gen6({ home: join(base, 'home'), cwd, steps: steps5(o) });
    const s = await parseClaudeSession(g.file);
    const L = attribute(s);
    assert.equal(L.totals.all, g.total, name);
    assert.equal(s.rewinds, 1, name);
    assert.equal(L.calls.filter((c) => c.compacted).length, s.compactions.length, name);
    const npm = L.causes.filter((c) => /^Shell: npm test/.test(c.label)).reduce((a, c) => a + c.exact, 0) / g.truth['npm test'];
    const sum = L.causes.filter((c) => c.cat === 'compact_summary').reduce((a, c) => a + c.exact, 0) / g.truth.summary;
    assert.ok(npm > 1.0 && npm < 1.09, `${name}: npm test ${npm.toFixed(3)}x`);
    assert.ok(sum > 1.05 && sum < 1.17, `${name}: summaries ${sum.toFixed(3)}x`);
    assert.ok(L.confidence.hiddenShare < 0.005, name);
  }
});

// ---------------------------------------------------------------- open findings

// R7-M1. Image placeholders are 6,400 characters at the fitted text rate, so on Claude 4.7+ (the
// newer tokenizer, ~1.3x the tokens per character) each is ~2.5k tokens, not the ~1,600 the README
// says, and the images are part of the rate fit. In a screenshot-heavy browser session on Opus 4.8
// with 1280x720 screenshots (~1,229 tokens each), screenshots were charged ~1.5x their cost, every
// text cause 0.64-0.76x, the fitted rate was ~25% low, and no note appeared (the first screenshot
// came before five requests without one, so there is no document-free rate to compare with).
// Builder: fixed. Images are counted in tokens (src/images.js) and kept out of the rate fit; these
// have no readable size, so they are sized from the jumps where they arrive. Snapshots: 0.95-0.97x.
test('round7: a screenshot-heavy session on Opus 4.8 charges text causes near their cost, or says it cannot', async () => {
  for (let seed = 1; seed <= 3; seed++) {
    const r = rng(seed);
    const steps = [];
    for (let t = 0; t < 12; t++) {
      steps.push({ k: 'prompt', chars: 300 });
      for (let j = 0; j < 6; j++) {
        if (j % 2 === 0) steps.push({ k: 'tool', name: 'mcp__playwright__browser_take_screenshot', input: { type: 'png' }, chars: 60, dens: 0.3, label: SHOT, imgs: [Math.round(1150 + 150 * r())] });
        else if (j === 3) steps.push({ k: 'tool', name: 'mcp__playwright__browser_snapshot', input: {}, chars: Math.round(3000 + 9000 * r()), dens: 0.3 + 0.08 * r(), label: 'MCP output: playwright browser_snapshot' });
        else steps.push({ k: 'tool', name: 'mcp__playwright__browser_click', input: { ref: 'e12' }, chars: Math.round(200 + 800 * r()), dens: 0.32, label: 'MCP output: playwright browser_click' });
      }
      steps.push({ k: 'end', chars: 400 });
    }
    const { m } = await run('browserHeavy', seed, { model: 'claude-opus-4-8', steps });
    const snap = m.ratio('MCP output: playwright browser_snapshot');
    assert.ok((snap > 0.85 && snap < 1.15) || m.notes.length > 0, `seed ${seed}: snapshots charged ${snap.toFixed(2)}x, notes ${m.notes}`);
  }
});

// R7-L1. The document-free rate is fitted on the requests before the first image, which can be a
// handful of short ones. On clean sessions (two pasted screenshots, each under the placeholder,
// nothing hidden; attribution identical to the round-6 code) it was 10-15% off the session's rate
// in 4 of 60 seeds, and the rate note fired: "Content the transcript does not show may have moved
// it, and every share with it."
// Builder: fixed. The note needs 15 document-free increments and a shift 3 standard errors wide
// (from the spread of the increments' densities); these seeds have 8-12 increments and are
// 1.8-3.4 standard errors off. 0 of 60 seeds fire now.
test('round7: a clean session with a screenshot in its first turns gets no rate note', async () => {
  for (const seed of [14, 36, 44, 51]) {
    const { m } = await run('shots46', seed);
    assert.ok(m.textErr < 0.13, `seed ${seed}: text off by ${m.textErr}`);
    assert.deepEqual(m.notes, [], `seed ${seed}: k ${m.k.toFixed(4)}, document-free ${m.cleanK.toFixed(4)}`);
  }
});
