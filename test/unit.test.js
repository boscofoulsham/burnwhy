import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandLabel, shellReadPath, mcpServerOf, shortPath, TEST_RUNNER, clean, newSession, makeItem } from '../src/session.js';
import { calibrate, roundCauses } from '../src/attribute.js';
import { findRate, ratesFor, normaliseModel, loadPrices } from '../src/prices.js';
import { sparkline } from '../src/render.js';
import { contentChars, encodeProjectDir } from '../src/claude.js';
import { fmtTokens } from '../src/patterns.js';

test('commandLabel groups repeated runs of the same command', () => {
  assert.equal(commandLabel('npm test'), 'npm test');
  assert.equal(commandLabel('cd app && CI=1 npm run test -- --watch=false | tee log'), 'npm run test');
  assert.equal(commandLabel('pytest -q tests/test_api.py'), 'pytest');
  assert.equal(commandLabel('git diff --stat'), 'git diff');
  assert.equal(commandLabel(['bash', '-lc', 'cargo test --all']), 'cargo test');
  assert.equal(commandLabel('sudo docker build .'), 'docker build');
  assert.equal(commandLabel(''), '(command)');
  assert.equal(commandLabel(undefined), '(command)');
});

test('shellReadPath recognises single-file reads only', () => {
  assert.equal(shellReadPath('cat package.json'), 'package.json');
  assert.equal(shellReadPath('sed -n 1,400p src/invoice.rs'), 'src/invoice.rs');
  assert.equal(shellReadPath(['bash', '-lc', 'head -n 50 README.md']), 'README.md');
  assert.equal(shellReadPath('cat a.txt b.txt'), null);
  assert.equal(shellReadPath('cat a.txt > b.txt'), null);
  assert.equal(shellReadPath('sed -i s/a/b/ x'), null);
  assert.equal(shellReadPath('npm test'), null);
});

test('mcpServerOf splits mcp__server__tool', () => {
  assert.deepEqual(mcpServerOf('mcp__playwright__browser_click'), { server: 'playwright', tool: 'browser_click' });
  assert.deepEqual(mcpServerOf('mcp__my_db_v2__query'), { server: 'my_db_v2', tool: 'query' });
  assert.equal(mcpServerOf('Read'), null);
});

test('shortPath makes paths relative to the project', () => {
  assert.equal(shortPath('/home/dev/app/src/x.ts', '/home/dev/app'), 'src/x.ts');
  assert.equal(shortPath('/etc/hosts', '/home/dev/app'), '/etc/hosts');
  assert.equal(shortPath('rel/x.ts', '/home/dev/app'), 'rel/x.ts');
});

test('TEST_RUNNER spots common test commands', () => {
  for (const c of ['npm test', 'pnpm run test', 'pytest -q', 'go test ./...', 'cargo test', 'npx vitest run', 'python -m pytest']) assert.ok(TEST_RUNNER.test(c), c);
  for (const c of ['npm install', 'git status', 'cat test.txt']) assert.ok(!TEST_RUNNER.test(c), c);
});

test('calibrate recovers k and the hidden baseline from exact data', () => {
  const pts = [10000, 20000, 35000, 50000, 80000, 120000].map((x) => ({ x, T: 3000 + 0.3 * x }));
  const c = calibrate(pts);
  assert.equal(c.method, 'fit');
  assert.ok(Math.abs(c.k - 0.3) < 1e-9);
  assert.ok(Math.abs(c.B - 3000) < 1e-6);
});

test('calibrate falls back to 4 chars/token when the fit is not credible', () => {
  assert.equal(calibrate([{ x: 100, T: 50 }]).method, 'default');
  const flat = [1, 2, 3, 4, 5].map(() => ({ x: 1000, T: 500 }));
  const c = calibrate(flat);
  assert.equal(c.method, 'default');
  assert.equal(c.k, 0.25);
  assert.equal(c.B, 250);
  // negative slope -> fallback
  assert.equal(calibrate([1, 2, 3, 4, 5].map((i) => ({ x: i * 1000, T: 10000 - i * 900 }))).method, 'default');
});

test('roundCauses keeps integer shares summing to the integer total', () => {
  const causes = [{ tokens: 1.4 }, { tokens: 1.4 }, { tokens: 1.2 }];
  roundCauses(causes, 4);
  assert.equal(causes.reduce((a, c) => a + c.tokens, 0), 4);
  const many = Array.from({ length: 97 }, (_, i) => ({ tokens: (i * 7.31) % 13.7 }));
  const total = many.reduce((a, c) => a + c.tokens, 0);
  roundCauses(many, total);
  assert.equal(many.reduce((a, c) => a + c.tokens, 0), Math.round(total));
});

test('price table: longest prefix wins, cloud prefixes ignored, tiers applied', () => {
  const t = loadPrices();
  assert.equal(normaliseModel('us.anthropic.claude-sonnet-4-5-20250929-v1:0'), 'claude-sonnet-4-5-20250929-v1:0');
  assert.equal(findRate(t, 'claude-sonnet-4-5-20250929').input, 3);
  assert.equal(findRate(t, 'claude-opus-4-20250514').input, 15);
  assert.equal(findRate(t, 'claude-opus-4-5-20251101').input, 5);
  assert.equal(findRate(t, 'claude-opus-5-5').output, 20);
  assert.equal(findRate(t, 'gpt-5-codex'), null);
  // gateway names: a provider prefix is dropped and the dot form is read as the hyphen form (R9-L1)
  assert.equal(normaliseModel('anthropic/claude-opus-4.8'), 'claude-opus-4-8');
  assert.equal(normaliseModel('openrouter/anthropic/claude-sonnet-4.6'), 'claude-sonnet-4-6');
  assert.equal(normaliseModel('claude-3.5-sonnet'), 'claude-3-5-sonnet');
  assert.equal(normaliseModel('gpt-5.1-codex'), 'gpt-5.1-codex');
  assert.equal(findRate(t, 'anthropic/claude-opus-4.8').input, 5);
  const low = ratesFor(t, 'claude-haiku-5-5', 50000);
  const high = ratesFor(t, 'claude-haiku-5-5', 150000);
  assert.ok(high.input > low.input);
  assert.ok(Math.abs(ratesFor(t, 'claude-sonnet-4-5', 1).read - 0.3e-6) < 1e-15);
});

test('sparkline buckets long series into at most the given width', () => {
  const { line, buckets } = sparkline(Array.from({ length: 200 }, (_, i) => i), 50);
  assert.equal([...line].length, 50);
  assert.equal(buckets[0].from, 0);
  assert.equal(buckets.at(-1).to, 200);
  assert.equal([...line].at(-1), '█');
  assert.equal(sparkline([]).line, '');
});

test('content sizing counts text, images and nested tool results', () => {
  assert.equal(contentChars('abc'), 3);
  // image blocks are counted in tokens (src/images.js), not characters
  assert.equal(contentChars([{ type: 'text', text: 'abcd' }, { type: 'image', source: { data: 'x'.repeat(99999) } }]), 4);
  assert.equal(contentChars(null), 0);
});

test('project folder encoding matches the documented rule', () => {
  assert.equal(encodeProjectDir('/Users/you/my-project'), '-Users-you-my-project');
  assert.equal(encodeProjectDir('/home/a b/ü.x'), '-home-a-b---x');
});

test('fmtTokens is short and stable', () => {
  assert.equal(fmtTokens(999), '999');
  assert.equal(fmtTokens(1500), '1.5k');
  assert.equal(fmtTokens(1000), '1k');
  assert.equal(fmtTokens(420000), '420k');
  assert.equal(fmtTokens(1395516), '1.4M');
  assert.equal(fmtTokens(12345678), '12.3M');
  assert.equal(fmtTokens(2511300000), '2.51B');
});

test('text from transcripts cannot inject terminal escapes', () => {
  assert.equal(clean('a\x1b[2Jb\nc'), 'a [2Jb c');
  const s = newSession('claude', 'x');
  makeItem(s, { cat: 'read', group: 'evil\x1b]0;pwned\x07.ts', label: 'Read evil\x1b[31m.ts', chars: 1 });
  assert.doesNotMatch(s.items[0].label + s.items[0].group, /[\x00-\x1f]/);
});
