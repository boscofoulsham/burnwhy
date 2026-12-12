// The footer names the way a tokenizer switch went, and where a difference from the published
// ratio goes, only where the numbers bear it out (burnwhy.review11.md, R11b-L1). The oracle and the
// generated shapes are in test/footer-sweep.js. BURNWHY_SWEEP_SEEDS=1,2,3,4,5,6 runs more seeds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { sweep, one, contradicts, claimOf } from './footer-sweep.js';

const MIXES = /the difference mixes with that content's own error, so it can raise or lower that content's share and the other causes' either way\./;
const DIRECTION = /The switch was|Every switch was|After a switch to the/;

test('footer sweep: the footer never names a direction the numbers contradict', async () => {
  const seeds = (process.env.BURNWHY_SWEEP_SEEDS || '2').split(',').map(Number);
  const rows = await sweep(seeds);
  const bad = rows.filter((x) => x.bad);
  assert.deepEqual(bad.map((x) => `${x.seed} ${x.dir} ${x.image} ${x.hidden ? 'pdf' : '-'} ${x.size} ${x.r}: ${x.claim} dH ${x.dH} dE ${x.dE} H0 ${x.H0}`), []);
  // the oracle is not vacuous: both claims are made, in both directions
  for (const dir of ['up', 'down']) for (const claim of ['found', 'out']) assert.ok(rows.some((x) => x.dir === dir && x.claim === claim), `${dir} ${claim}`);
  // and a direction is never named with an earlier PDF in context, or with screenshots of unknown
  // size in context at a switch to the older tokenizer
  for (const x of rows) {
    if (x.hidden || (x.dir === 'down' && x.image !== 'arrive' && x.size === 'unknown')) {
      assert.equal(x.claim, null, `${x.dir} ${x.image} ${x.size} ${x.r}`);
      assert.match(x.note, MIXES);
    }
  }
});

// R11b-L1 (a) and (b): the reported cases. Each checks that the footer names no direction, and that
// the direction sentence the footer gave before (6eb8404) is contradicted by the numbers.
async function reported(o, r, oldClaim) {
  const base = mkdtempSync(join(tmpdir(), 'bw-r11b-'));
  try {
    const b = await one(base, o, 1.3);
    const at = await one(base, o, r);
    assert.equal(at.cal.tokenizerSwitchesSkipped, 1);
    assert.equal(at.cal.tokenizerSwitchesSkippedSure, 0);
    assert.equal(claimOf(at.note, r), null);
    assert.doesNotMatch(at.note, DIRECTION);
    assert.match(at.note, MIXES);
    assert.ok(contradicts(oldClaim, at, b), `the old "${oldClaim}" claim holds here: dH ${Math.round(at.H - b.H)}, dE ${Math.round(at.E - b.E)}`);
    return at;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('R11b-L1 (a): a PNG arriving with Sonnet -> Opus while an earlier PDF is in context, at a true 1.1', async () => {
  const at = await reported({ seed: 1, dir: 'up', image: 'arrive', hidden: true, size: 'known' }, 1.1, 'out');
  assert.match(at.note, /the one switch came with an image, so it could not be measured\)\. Other content the transcript does not show was also in context, and the difference mixes/);
});

test('R11b-L1 (a): a PNG arriving with Opus -> Sonnet while screenshots of unknown size are in context, at a true 1.5', async () => {
  await reported({ seed: 1, dir: 'down', image: 'both', hidden: false, size: 'unknown', arriveSize: 'known' }, 1.5, 'out');
});

test('R11b-L1 (b): screenshots of unknown size in context at Opus -> Sonnet, at a true 1.1, where little hidden is carried', async () => {
  // on these seeds the ratio error cancels most of the screenshots' high-tier excess before the switch
  for (const seed of [2, 3]) {
    const at = await reported({ seed, dir: 'down', image: 'context', hidden: false, size: 'unknown' }, 1.1, 'found');
    assert.match(at.note, /the one switch came while/);
  }
});

test('README: the direction sentence is limited to the cases the sweep bears out', () => {
  const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(readme, /and nothing else the transcript doesn't show was in context \(no hidden content, no earlier PDF, and on a switch to the older tokenizer no image of unknown size\), where a difference from it goes depends on which way the switch went/);
  assert.match(readme, /In every other case .* the difference mixes with that content's own error and can go either way, and the footer says that instead\./);
});
