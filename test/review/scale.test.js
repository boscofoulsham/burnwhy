// Independent review: large and long transcripts (streaming, memory, run time).
// These write a few hundred MB to the temp dir and take ~1-2 minutes in total.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { encodeProjectDir } from '../../src/claude.js';
import { tmp, writeBig, run, ts } from './helpers.js';

function setup(name) {
  const base = tmp();
  const home = join(base, 'home');
  const cwd = join(base, 'p');
  mkdirSync(cwd, { recursive: true });
  return { home, cwd, path: join(home, '.claude', 'projects', encodeProjectDir(cwd), `${name}.jsonl`) };
}

const line = (o) => JSON.stringify(o) + '\n';

test('review scale: ~230 MB transcript streams under a 160 MB heap and totals stay exact', { timeout: 600000 }, async () => {
  const { home, cwd, path } = setup('99999999-aaaa-4000-8000-000000000001');
  const N = 40000;
  const blob = 'x'.repeat(5000);
  let total = 0;
  await writeBig(path, N, (i) => {
    const u = { input_tokens: 3, cache_creation_input_tokens: 1300, cache_read_input_tokens: 1000 + (i % 200) * 1300, output_tokens: 20 };
    total += 3 + 1300 + u.cache_read_input_tokens + 20;
    let s = '';
    if (i % 200 === 0 && i) s += line({ type: 'system', subtype: 'compact_boundary', timestamp: ts(i), compactMetadata: { trigger: 'auto', preTokens: 260000 } });
    s += line({ type: 'assistant', cwd, timestamp: ts(i), message: { id: `m${i}`, model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `npm run step${i % 7}` } }], usage: u } });
    s += line({ type: 'user', cwd, timestamp: ts(i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: blob }] } });
    return s;
  });
  const t0 = Date.now();
  const r = run(['--json'], { home, cwd, nodeArgs: ['--max-old-space-size=160'] });
  const secs = (Date.now() - t0) / 1000;
  assert.equal(r.code, 0, `${r.signal || ''} ${r.err.slice(0, 500)}`);
  const j = JSON.parse(r.out);
  assert.equal(j.requests, N);
  assert.equal(j.totals.all, total);
  assert.equal(j.causes.reduce((a, c) => a + c.tokens, 0), total);
  assert.ok(secs < 120, `took ${secs}s`);
});

test('review scale: a session with 150k requests renders (no Math.max(...array) stack overflow)',
  { timeout: 600000, todo: 'LOW: render.js:121 and patterns.js:282 spread one argument per request into Math.max; >~120k requests throws RangeError' }, async () => {
    const { home, cwd, path } = setup('99999999-bbbb-4000-8000-000000000001');
    const N = 150000;
    await writeBig(path, N, (i) => line({ type: 'assistant', cwd, timestamp: ts(i), message: { id: `m${i}`, model: 'claude-haiku-4-5', content: [], usage: { input_tokens: 1, cache_read_input_tokens: 100, output_tokens: 1 } } }));
    const r = run([], { home, cwd });
    assert.equal(r.code, 0, r.err.slice(0, 300));
    assert.match(r.out, /150,?000 requests|150000 requests/);
  });

test('review scale: 6,000 requests with no compaction finishes in reasonable time (attribution is O(requests x items))', { timeout: 600000 }, async () => {
  const { home, cwd, path } = setup('99999999-cccc-4000-8000-000000000001');
  const N = 6000;
  await writeBig(path, N, (i) =>
    line({ type: 'assistant', cwd, timestamp: ts(i), message: { id: `m${i}`, model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: `${cwd}/f${i % 50}.ts` } }], usage: { input_tokens: 3, cache_creation_input_tokens: 60, cache_read_input_tokens: 60 * i, output_tokens: 10 } } }) +
    line({ type: 'user', cwd, timestamp: ts(i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'y'.repeat(200) }] } }));
  const t0 = Date.now();
  const r = run(['--json'], { home, cwd });
  const secs = (Date.now() - t0) / 1000;
  assert.equal(r.code, 0, r.err.slice(0, 300));
  // 6,000 requests x ~12,000 items in context = 7.2e7 visits per pass
  assert.ok(secs < 60, `took ${secs}s`);
  console.log(`# 6000-request no-compaction session: ${secs}s`);
});
