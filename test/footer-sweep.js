// A generated sweep of tokenizer switches that cannot be measured, with an oracle for the footer's
// direction sentence (burnwhy.review11.md, R11b-L1). Each shape is generated at a true ratio r and
// at the published 1.3 (same seed, same content), and the oracle compares the two:
//   H: tokens charged to "Content the transcript does not show"
//   E: tokens charged to the wrong cause among the visible causes (everything but the image/PDF
//      content and H), against the generator's truth
// The footer's two claims are then checked:
//   "the difference is mostly found as content the transcript does not show": H grew, by at least
//      as much as E did;
//   "it comes out of that content first and the rest is spread over the other causes": H did not
//      grow, and at least half of what moved came out of H, as far as H had any to give.
// A footer that says the difference "mixes with that content's own error … either way" makes no
// claim of direction and always passes. Used by test/footer-sweep.test.js.
import { join } from 'node:path';
import { mkdirSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseClaudeSession } from '../src/claude.js';
import { attribute } from '../src/attribute.js';
import { renderSession, makeStyle } from '../src/render.js';
import { gen9, coding } from './review/round9-gen.js';

export const OP = 'claude-opus-4-8', SN = 'claude-sonnet-4-6';
const SHOT = 'MCP output: browser screenshot';
const ART = new Set(['prompts', SHOT, 'hidden', 'ghost']);
const shot = (data, w = 1920, h = 1080) => ({ k: 'tool', name: 'mcp__browser__screenshot', input: {}, label: SHOT, chars: 60, dens: 0.3, kind: 'page', imgs: [{ w, h, data }] });

/**
 * One shape: dir 'up' (Sonnet 4.6 -> Opus 4.8) or 'down'; image 'arrive' (one 1920x1080 image with
 * the switch), 'context' (eight earlier screenshots) or 'both'; hidden: a 10-page PDF sent early on;
 * size 'known' (PNG data) or 'unknown' (a file path where the data should be); arriveSize, when
 * given, for the image arriving with the switch only; shots, how many screenshots in context (8);
 * pages, the PDF's pages (10); ghost, tokens of content the transcript does not show at all, a
 * few turns before the switch (R11c-L1).
 */
export function shapeSteps({ seed, image, hidden, size, arriveSize = size, shots = 8, pages = 10, perPage = 3000, w = 1920, h = 1080, ghost = 0 }) {
  const data = size === 'known' ? 'png' : 'path';
  const arriveData = arriveSize === 'known' ? 'png' : 'path';
  const SW = 10;
  return coding({
    seed,
    n: 70,
    hook: (i) => (image !== 'arrive' && i < 3 * shots && i % 3 === 1 ? { replace: true, steps: [shot(data, w, h)] } : null),
    turnHook: (t) => {
      if (t === 2 && hidden) return Object.assign([], { prompt: { pdf: { pages, perPage } } });
      if (t === 7 && ghost) return [{ k: 'ghost', tok: ghost }];
      if (t === SW) return Object.assign([{ k: 'model', model: 'SWITCH' }], image !== 'context' ? { prompt: { imgs: [{ w: 1920, h: 1080, data: arriveData }] } } : {});
      return null;
    },
  });
}

function bucketsOf(L) {
  const est = {};
  for (const c of L.causes) {
    const b = c.cat === 'reply' || c.cat === 'tool_input' ? 'replies' : c.cat === 'prompt' ? 'prompts' : c.cat === 'instructions' ? 'reminders' : c.cat === 'compact_summary' ? 'summary' : c.cat === 'hidden' ? 'hidden' : c.cat === 'output' ? null : ['unseen', 'system', 'tools', 'mcp_tools', 'listings'].includes(c.cat) ? 'fixed' : c.label.replace('/w/shop/', '');
    if (b) est[b] = (est[b] || 0) + c.exact;
  }
  return est;
}

export async function one(base, o, ratio) {
  const dir = mkdtempSync(join(base, 's-'));
  const home = join(dir, 'home'), cwd = join(dir, 'app');
  mkdirSync(cwd, { recursive: true });
  const [from, to] = o.dir === 'up' ? [SN, OP] : [OP, SN];
  const steps = shapeSteps(o).map((s) => (s.k === 'model' ? { k: 'model', model: to } : s));
  const g = gen9({ home, cwd, seed: o.seed, model: from, ratio, steps });
  const L = attribute(await parseClaudeSession(g.file));
  if (L.totals.all !== g.total) throw new Error('totals differ');
  rmSync(dir, { recursive: true, force: true });
  const est = bucketsOf(L);
  let E = 0;
  for (const [b, t] of Object.entries(g.truth)) if (!ART.has(b)) E += Math.abs((est[b] || 0) - t);
  const text = renderSession(L, [], { top: 10, fixes: 0, big: 5000 }, makeStyle(false));
  const note = (/This session used both Claude tokenizers[^\n]*(?:\n(?!\n)[^\n]*)*/.exec(text) || [''])[0].replace(/\s+/g, ' ');
  return { H: est.hidden || 0, E, note, cal: L.calibration };
}

/** What the footer claims for a true ratio r: 'found', 'out', or null (no direction claimed). */
export function claimOf(note, r) {
  if (/mixes with that content's own error/.test(note) && !/Where a switch came with/.test(note)) return null;
  const m = /The switch was to the (newer|older) tokenizer/.exec(note);
  if (!m) return null; // measured, or not skipped, or several switches (not generated here)
  const jump = m[1] === 'newer' ? r > 1.3 : r < 1.3;
  return jump ? 'found' : 'out';
}

/** Whether the numbers contradict a claim. */
export function contradicts(claim, at, base) {
  if (!claim) return false;
  const dH = at.H - base.H, dE = at.E - base.E;
  const slack = 5000 + 0.02 * base.H;
  if (claim === 'found') return !(dH > slack && dH >= dE);
  // 'out': H must not grow, and must give at least half of what moved, as far as it can
  if (dH > slack) return true;
  const moved = -Math.min(dH, 0) + Math.max(dE, 0);
  return -Math.min(dH, 0) < 0.5 * Math.min(base.H, moved) - slack;
}

export const RATIOS = [1.1, 1.2, 1.4, 1.5];
export function shapes(seeds) {
  const out = [];
  for (const seed of seeds) {
    for (const dir of ['up', 'down']) for (const image of ['arrive', 'context', 'both']) for (const hidden of [false, true]) for (const size of ['known', 'unknown']) out.push({ seed, dir, image, hidden, size });
    // shapes where little is found as hidden content before the switch, yet a direction would be
    // contradicted: a 2-page PDF sent early (its page images don't scale with the tokenizer), and
    // a few screenshots of unknown size carried into a switch to the older tokenizer
    for (const dir of ['up', 'down']) out.push({ seed, dir, image: 'arrive', hidden: true, size: 'known', pages: 2 });
    for (const shots of [1, 2]) out.push({ seed, dir: 'down', image: 'context', hidden: false, size: 'unknown', shots });
    out.push({ seed, dir: 'down', image: 'context', hidden: false, size: 'unknown', w: 1280, h: 720 });
    // a little content the transcript does not show at all (2.5k to 4k tokens, around the step bar
    // and 1% of a request), then a PNG with the switch: any of it carried makes the switch "mixes"
    // (R11c-L1: with the old 1% line instead, some of these claimed a direction the numbers deny)
    for (const ghost of [2500, 3000, 3500, 4000]) for (const dir of ['up', 'down']) out.push({ seed, dir, image: 'arrive', hidden: false, size: 'known', ghost });
  }
  return out;
}

/** Runs the sweep; returns one row per shape and ratio. */
export async function sweep(seeds, ratios = RATIOS) {
  const base = mkdtempSync(join(tmpdir(), 'bw-sweep-'));
  const rows = [];
  try {
    for (const o of shapes(seeds)) {
      const b = await one(base, o, 1.3);
      for (const r of ratios) {
        const at = await one(base, o, r);
        const claim = claimOf(at.note, r);
        rows.push({ ...o, r, claim, bad: contradicts(claim, at, b), dH: Math.round(at.H - b.H), dE: Math.round(at.E - b.E), H0: Math.round(b.H), note: at.note, cal: at.cal });
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  return rows;
}
