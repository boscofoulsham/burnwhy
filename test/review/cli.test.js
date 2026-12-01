// Independent review: end-to-end CLI tests in a throwaway HOME (unicode, collisions, offline, read-only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { encodeProjectDir } from '../../src/claude.js';
import { tmp, writeJsonl, asst, userText, toolUse, toolResult, usage, sumUsage, run } from './helpers.js';

function session(home, cwd, id, us, { mtime } = {}) {
  const p = join(home, '.claude', 'projects', encodeProjectDir(cwd), `${id}.jsonl`);
  const lines = [userText('go', { cwd })];
  us.forEach((u, i) => lines.push(asst(`${id}-m${i}`, u, { cwd })));
  writeJsonl(p, lines);
  if (mtime) utimesSync(p, mtime / 1000, mtime / 1000);
  return p;
}

test('review cli: a project path with unicode, spaces and emoji is found without --session', () => {
  const base = tmp();
  const home = join(base, 'home');
  const cwd = join(base, 'wörk dir', 'проект 日本 🚀');
  mkdirSync(cwd, { recursive: true });
  const us = [usage(10, 3000, 0, 20), usage(10, 100, 3000, 20)];
  session(home, cwd, '11111111-aaaa-4000-8000-000000000001', us);
  const r = run(['--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.totals.all, sumUsage(us));
  assert.equal(j.cwd, cwd);
});

test('review cli: text output with unicode file paths keeps columns and does not throw', () => {
  const base = tmp();
  const home = join(base, 'home');
  const cwd = join(base, 'p');
  mkdirSync(cwd, { recursive: true });
  const p = join(home, '.claude', 'projects', encodeProjectDir(cwd), '22222222-aaaa-4000-8000-000000000001.jsonl');
  writeJsonl(p, [
    userText('go', { cwd }),
    toolUse('m1', 't1', 'Read', { file_path: join(cwd, 'src', '日本語のとても長いファイル名_🚀🚀🚀_αβγ_ñandú.ts') }, usage(5, 9000, 0, 5), { cwd }),
    toolResult('t1', 'x'.repeat(30000), { cwd }),
    asst('m2', usage(5, 100, 9000, 5), { cwd }),
  ]);
  const r = run([], { home, cwd });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Read src\/日本語/);
});

test('review cli: two projects whose names encode to the same folder (my-app, my_app) are not mixed up',
  { todo: 'MEDIUM: claudeLatestFor returns the newest file in the encoded folder without checking its recorded cwd' }, () => {
    const base = tmp();
    const home = join(base, 'home');
    const a = join(base, 'my-app');
    const b = join(base, 'my_app');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    assert.equal(encodeProjectDir(a), encodeProjectDir(b));
    const now = Date.now();
    session(home, b, '33333333-bbbb-4000-8000-000000000001', [usage(1, 1000, 0, 1)], { mtime: now - 60000 });
    session(home, a, '33333333-aaaa-4000-8000-000000000001', [usage(1, 5000, 0, 1)], { mtime: now });
    const r = run(['--json'], { home, cwd: b });
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).cwd, b, 'run from my_app, got the my-app session');
  });

test('review cli: makes no network calls (net, dns, http, fetch are trapped)', () => {
  const base = tmp();
  const home = join(base, 'home');
  const cwd = join(base, 'p');
  mkdirSync(cwd, { recursive: true });
  session(home, cwd, '44444444-aaaa-4000-8000-000000000001', [usage(10, 3000, 0, 20), usage(10, 100, 3000, 20)]);
  const trap = join(base, 'trap.cjs');
  const log = join(base, 'net.log');
  writeFileSync(trap, `
    const fs = require('fs'); const hit = (w) => { fs.appendFileSync(${JSON.stringify(log)}, w + '\\n'); throw new Error('network: ' + w); };
    const net = require('net'); net.Socket.prototype.connect = function () { hit('net.connect'); };
    const dns = require('dns'); dns.lookup = () => hit('dns.lookup'); dns.promises.lookup = async () => hit('dns.promises.lookup');
    for (const m of ['http', 'https']) { const x = require(m); x.request = () => hit(m + '.request'); x.get = () => hit(m + '.get'); }
    globalThis.fetch = async () => hit('fetch');
  `);
  for (const args of [[], ['--json'], ['--days', '30', '--cost'], ['--session', '44444444']]) {
    const r = run(args, { home, cwd, nodeArgs: ['-r', trap] });
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
  }
  let logged = '';
  try { logged = require('fs').readFileSync(log, 'utf8'); } catch { /* none */ }
  assert.equal(logged, '');
});

test('review cli: never writes under HOME (session files untouched, no new files)', () => {
  const base = tmp();
  const home = join(base, 'home');
  const cwd = join(base, 'p');
  mkdirSync(cwd, { recursive: true });
  session(home, cwd, '55555555-aaaa-4000-8000-000000000001', [usage(10, 3000, 0, 20)]);
  const snap = () => {
    const out = [];
    const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else { const st = statSync(p); out.push(`${p}:${st.size}:${st.mtimeMs}`); } } };
    walk(home);
    return createHash('sha256').update(out.sort().join('\n')).digest('hex');
  };
  const before = snap();
  for (const args of [[], ['--json'], ['--days', '7'], ['--cost']]) assert.equal(run(args, { home, cwd }).code, 0);
  assert.equal(snap(), before);
});

test('review cli: --days counts a resumed/forked session\'s copied responses once', () => {
  const base = tmp();
  const home = join(base, 'home');
  const cwd = join(base, 'p');
  mkdirSync(cwd, { recursive: true });
  const shared = [usage(10, 3000, 0, 20), usage(10, 100, 3000, 20)];
  const extra = [usage(10, 200, 3100, 30)];
  const now = Date.now();
  const p1 = session(home, cwd, '66666666-aaaa-4000-8000-000000000001', shared, { mtime: now - 3600000 });
  // the fork copies the same message ids, then adds one more
  const p2 = join(home, '.claude', 'projects', encodeProjectDir(cwd), '66666666-bbbb-4000-8000-000000000001.jsonl');
  writeJsonl(p2, [userText('go', { cwd }), asst('66666666-aaaa-4000-8000-000000000001-m0', shared[0], { cwd }), asst('66666666-aaaa-4000-8000-000000000001-m1', shared[1], { cwd }), asst('fork-m2', extra[0], { cwd })]);
  void p1;
  const r = run(['--days', '1', '--json'], { home, cwd });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).totals.all, sumUsage([...shared, ...extra]));
});

test('review cli: an older-layout subagent file at the project top level (agent-*.jsonl) is not picked as "the newest session"',
  { todo: 'LOW (format ASSUMED from Claude Code 2.0.x layout): any top-level .jsonl is treated as a session' }, () => {
    const base = tmp();
    const home = join(base, 'home');
    const cwd = join(base, 'p');
    mkdirSync(cwd, { recursive: true });
    const now = Date.now();
    session(home, cwd, '77777777-aaaa-4000-8000-000000000001', [usage(10, 3000, 0, 20)], { mtime: now - 60000 });
    const ag = join(home, '.claude', 'projects', encodeProjectDir(cwd), 'agent-1a2b3c4d.jsonl');
    writeJsonl(ag, [asst('sub-m1', usage(1, 500, 0, 1), { cwd, extra: { isSidechain: true, agentId: '1a2b3c4d', sessionId: '77777777-aaaa-4000-8000-000000000001' } })]);
    const r = run(['--json'], { home, cwd });
    assert.equal(JSON.parse(r.out).id, '77777777-aaaa-4000-8000-000000000001');
  });

test('review cli: bad flag values and a missing --session give a clean usage error, not a stack trace', () => {
  const home = tmp();
  for (const args of [['--top', '-1'], ['--days', 'abc'], ['--agent', 'cursor'], ['--session', 'nope'], ['--prices', '/does/not/exist.json'], ['positional']]) {
    const r = run(args, { home });
    assert.equal(r.code, 2, `${args.join(' ')} -> ${r.code} ${r.err}`);
    assert.doesNotMatch(r.err, /\n\s+at /, 'no stack trace');
  }
});

test('review cli: --top 0.5 / --fixes 2.7 are rejected or rounded, not used as fractional slice bounds',
  { todo: 'LOW: posInt accepts fractions; --top 0.5 lists zero causes while the header says "top 0 of N"' }, () => {
    const base = tmp();
    const home = join(base, 'home');
    const cwd = join(base, 'p');
    mkdirSync(cwd, { recursive: true });
    session(home, cwd, '88888888-aaaa-4000-8000-000000000001', [usage(10, 3000, 0, 20)]);
    const r = run(['--top', '0.5'], { home, cwd });
    assert.ok(r.code === 2 || /top 1 of/.test(r.out), r.out);
  });
