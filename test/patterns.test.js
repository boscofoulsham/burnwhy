import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClaudeSession } from '../src/claude.js';
import { parseCodexSession } from '../src/codex.js';
import { attribute } from '../src/attribute.js';
import { detectAll, repeatedReads, bigOutputs, cacheMisses, findMisses, fixedOverhead, subagents, longContext, DEFAULTS } from '../src/patterns.js';
import { newSession, pushItem, pushCall } from '../src/session.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const EXP = JSON.parse(readFileSync(join(FIX, 'expected.json'), 'utf8'));
const MAIN = join(FIX, '..', '..', 'examples', 'claude', 'projects', '-home-dev-shop-api', `${EXP.claude.id}.jsonl`);
const CODEX = join(FIX, 'codex', 'sessions', '2026', '11', '30', `rollout-2026-11-30T15-10-02-${EXP.codex.id}.jsonl`);

let mainLedger;
async function main() {
  if (!mainLedger) mainLedger = attribute(await parseClaudeSession(MAIN));
  return mainLedger;
}

test('repeated reads: the file read 4 times is flagged, with its edits noticed', async () => {
  const f = repeatedReads(await main(), DEFAULTS);
  assert.equal(f.length, 1);
  assert.equal(f[0].id, 'reread:src/routes/orders.ts');
  assert.match(f[0].title, /read 4 times/);
  assert.match(f[0].fix, /edited 3 times/);
  assert.equal(repeatedReads(await main(), { ...DEFAULTS, rereadMin: 5 }).length, 0);
});

test('big outputs: the test log is flagged with a test-specific fix and the Bash cap noted', async () => {
  const f = bigOutputs(await main(), DEFAULTS);
  const t = f.find((x) => x.id === 'big:shell|npm test');
  assert.ok(t);
  assert.match(t.title, /~7\.5k per call \(4 times\)/);
  assert.match(t.fix, /npm test 2>&1 \| tail -50/);
  assert.match(t.fix, /30,000-character Bash output cap/);
  assert.match(t.fix, /BASH_MAX_OUTPUT_LENGTH/);
  assert.ok(!f.some((x) => x.id === 'big:read|src/routes/orders.ts'), 'reported as a repeated read instead');
  assert.equal(bigOutputs(await main(), { ...DEFAULTS, bigTokens: 50000 }).length, 0);
});

test('cache: the 9-minute pause is an idle expiry at the right request', async () => {
  const L = await main();
  const misses = findMisses(L.calls);
  assert.equal(misses.length, 1);
  assert.equal(misses[0].index, EXP.claude.idleMissCallIndex);
  assert.equal(misses[0].why, 'idle');
  assert.ok(misses[0].gap >= 9 * 60 * 1000);
  const f = cacheMisses(L);
  assert.equal(f[0].id, 'cache-idle');
  assert.match(f[0].fix, /5 minutes/);
});

test('cache: the post-compaction rewrite is not reported as a miss', async () => {
  const L = await main();
  assert.ok(!findMisses(L.calls).some((m) => L.calls[m.index].segment === 1));
});

test('fixed overhead: unused MCP server is named, deferred one is not', async () => {
  const f = fixedOverhead(await main(), DEFAULTS);
  assert.equal(f.length, 1);
  assert.match(f[0].fix, /MCP server \(playwright\)/);
  assert.doesNotMatch(f[0].fix, /linear/);
  assert.match(f[0].fix, /\.claude\/rules\//, 'CLAUDE.md is over 2k tokens per request');
});

test('subagents: the 45-request subagent is flagged', async () => {
  const f = subagents(await main());
  assert.equal(f.length, 1);
  assert.match(f[0].title, /Find callers of getOrder" made 45 requests/);
  assert.match(f[0].fix, /maxTurns/);
});

test('long context / compaction is reported', async () => {
  const f = longContext(await main(), { ...DEFAULTS, longContext: 60000 });
  assert.equal(f.length, 1);
  assert.match(f[0].lines[0], /compacted 1 time/);
});

test('findings are ranked by the tokens they account for', async () => {
  const f = detectAll(await main());
  for (let i = 1; i < f.length; i++) assert.ok(f[i - 1].tokens >= f[i].tokens);
  assert.ok(f.length >= 5);
});

test('Codex: fixes mention AGENTS.md, not CLAUDE.md', async () => {
  const L = attribute(await parseCodexSession(CODEX));
  const f = detectAll(L);
  const big = f.find((x) => x.id === 'big:shell|cargo test');
  assert.match(big.fix, /AGENTS\.md/);
  assert.ok(f.some((x) => x.id === 'reread:src/invoice.rs'));
});

test('a lean session produces no findings', () => {
  const s = newSession('claude', 'mem');
  s.cwd = '/p';
  let prev = 0;
  for (let i = 0; i < 8; i++) {
    pushItem(s, { cat: 'prompt', group: 'prompts', label: 'Your messages', chars: 400, ts: null });
    const T = 2000 + (i + 1) * 100;
    pushCall(s, { ts: new Date(Date.UTC(2026, 10, 30, 10, i)).toISOString(), model: 'claude-sonnet-4-5', fresh: 3, read: prev, write5m: T - prev - 3, output: 50 });
    prev = T;
  }
  const L = attribute(s);
  assert.deepEqual(detectAll(L), []);
});

test('a model switch mid-session is reported as a cache miss, not as idle', () => {
  const s = newSession('claude', 'mem');
  const t0 = Date.UTC(2026, 10, 30, 10, 0);
  pushItem(s, { cat: 'prompt', group: 'p', chars: 80000 });
  pushCall(s, { ts: new Date(t0).toISOString(), model: 'claude-opus-4-5', fresh: 3, write5m: 20000, read: 0 });
  pushItem(s, { cat: 'prompt', group: 'p', chars: 400 });
  pushCall(s, { ts: new Date(t0 + 30000).toISOString(), model: 'claude-haiku-4-5', fresh: 3, write5m: 20097, read: 0 });
  const m = findMisses(attribute(s).calls);
  assert.equal(m.length, 1);
  assert.equal(m[0].why, 'model');
});
