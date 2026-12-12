// End-to-end: run the real CLI (node bin/burnwhy.js) against a temporary HOME that holds the
// fixture sessions in the same folders Claude Code and Codex use.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { encodeProjectDir } from '../src/claude.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIX = join(ROOT, 'test', 'fixtures');
const EXP = JSON.parse(readFileSync(join(FIX, 'expected.json'), 'utf8'));
const SNAP = join(ROOT, 'test', 'snapshots');

let BASE, HOME, PROJECT, EMPTY;
// Snapshots are taken on the fixture files as shipped (paths under /home/dev/shop-api), not on
// the copies rewritten to point at the temp project: the temp path's length would otherwise
// change the content sizes, and with them the numbers, from one machine to the next.
const RAW_CLAUDE = join(ROOT, 'examples', 'claude', 'projects', '-home-dev-shop-api', `${EXP.claude.id}.jsonl`);
const RAW_CODEX = join(FIX, 'codex', 'sessions', '2026', '11', '30', `rollout-2026-11-30T15-10-02-${EXP.codex.id}.jsonl`);

/**
 * Replaces a path in a JSONL transcript with another, escaped right for every level it sits at.
 * A Codex function_call keeps its arguments as a JSON string inside the JSON line, so a Windows
 * path there needs escaping twice; escaping it once (as a plain text replace would) leaves
 * `"D:\a\..."` in the arguments, which is not valid JSON, and the command is lost.
 * Lines that are not JSON (the deliberately cut-off last line) get a plain once-escaped replace.
 */
function rewritePath(text, from, to) {
  const swap = (v) => {
    if (typeof v === 'string') {
      if (/^\s*[{[]/.test(v) && v.includes(from)) {
        try {
          return JSON.stringify(swap(JSON.parse(v)));
        } catch {
          /* not JSON after all */
        }
      }
      return v.split(from).join(to);
    }
    if (Array.isArray(v)) return v.map(swap);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]));
    return v;
  };
  const esc = JSON.stringify(to).slice(1, -1);
  return text
    .split('\n')
    .map((line) => {
      const cr = line.endsWith('\r') ? '\r' : '';
      const body = cr ? line.slice(0, -1) : line;
      if (!body.includes(from)) return line;
      try {
        return JSON.stringify(swap(JSON.parse(body))) + cr;
      } catch {
        return body.split(from).join(esc) + cr;
      }
    })
    .join('\n');
}

function copyTree(src, dst, transform) {
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name);
    const d = join(dst, e.name);
    if (e.isDirectory()) {
      mkdirSync(d, { recursive: true });
      copyTree(s, d, transform);
    } else writeFileSync(d, transform(readFileSync(s, 'utf8')));
  }
}

before(() => {
  // realpath: on macOS the temp dir is a symlink (/var -> /private/var) and the CLI sees the real path
  BASE = realpathSync.native(mkdtempSync(join(tmpdir(), 'burnwhy-e2e-')));
  HOME = join(BASE, 'home');
  PROJECT = join(BASE, 'work', 'shop-api');
  EMPTY = join(BASE, 'work', 'empty-project');
  mkdirSync(PROJECT, { recursive: true });
  mkdirSync(EMPTY, { recursive: true });
  // point the fixture sessions at our temp project
  const rewrite = (text) => rewritePath(text, '/home/dev/shop-api', PROJECT);
  const claudeProj = join(HOME, '.claude', 'projects', encodeProjectDir(PROJECT));
  mkdirSync(claudeProj, { recursive: true });
  copyTree(join(FIX, '..', '..', 'examples', 'claude', 'projects', '-home-dev-shop-api'), claudeProj, rewrite);
  copyTree(join(FIX, 'claude-old', 'projects', '-home-dev-shop-api'), claudeProj, rewrite);
  mkdirSync(join(HOME, '.codex'), { recursive: true });
  copyTree(join(FIX, 'codex'), join(HOME, '.codex'), rewrite);
});

after(() => {
  if (BASE) rmSync(BASE, { recursive: true, force: true });
});

function run(args, { cwd = PROJECT, env = {} } = {}) {
  const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'burnwhy.js'), ...args], {
    cwd,
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME, USERPROFILE: HOME, TZ: 'UTC', NO_COLOR: '1', ...env },
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function snapshot(name, text) {
  // clock times are shown in local time; keep the snapshot independent of the runner's time zone
  text = text.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, 'YYYY-MM-DD hh:mm');
  const p = join(SNAP, name);
  if (process.env.UPDATE_SNAPSHOTS || !existsSync(p)) {
    mkdirSync(SNAP, { recursive: true });
    writeFileSync(p, text);
    return;
  }
  // git can check the snapshot out with CRLF line endings (core.autocrlf on Windows); .gitattributes
  // pins it to LF, and the saved side is normalised too in case a checkout ignores that. The CLI's
  // own output is compared as is, so a stray \r in the report still fails.
  const want = readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(text, want, `snapshot ${name} changed; rerun with UPDATE_SNAPSHOTS=1 if intended`);
}

test('npx burnwhy: newest session for this folder, full report matches the snapshot', () => {
  const r = run(['--session', EXP.claude.id]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Claude Code session 4f1c2d9e/);
  assert.match(r.out, /1\.4M tokens/);
  assert.match(r.out, /Shell: npm test \(4x\)/);
  assert.match(r.out, /src\/routes\/orders\.ts was read 4 times/);
  assert.match(r.out, /prompt cache expired 1 time/);
  assert.match(r.out, /playwright/);
  assert.doesNotMatch(r.out, /\x1b\[/, 'NO_COLOR is honoured');
  const raw = run(['--session', RAW_CLAUDE]);
  assert.equal(raw.code, 0, raw.err);
  snapshot('claude-session.txt', raw.out);
});

test('default run picks the newest session in the current project (walks up from a subfolder)', () => {
  const sub = join(PROJECT, 'src');
  mkdirSync(sub, { recursive: true });
  const r = run(['--agent', 'claude'], { cwd: sub });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Claude Code session/);
  const any = run([]);
  assert.equal(any.code, 0, any.err);
  assert.match(any.out, /burnwhy {2}(Claude Code|Codex) session/);
});

test('--json: causes sum to the reported total and include per-request data', () => {
  const r = run(['--session', EXP.claude.id.slice(0, 8), '--json']);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.totals.all, EXP.claude.all);
  assert.equal(j.causes.reduce((a, c) => a + c.tokens, 0), EXP.claude.all);
  assert.equal(j.perRequest.length, EXP.claude.mainCalls);
  assert.equal(j.subagents[0].requests, EXP.claude.subCalls);
  assert.ok(j.findings.some((f) => f.id === 'reread:src/routes/orders.ts'));
  assert.equal(j.pricing, null, 'no dollars unless asked');
  assert.equal(j.cwd, PROJECT);
});

test('--cost labels dollars as estimates from the price table', () => {
  const r = run(['--session', EXP.claude.id, '--cost']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Estimated cost: \$\d+\.\d+ at API list prices from prices\.json \(as of 2026-12-01\)/);
  assert.match(r.out, /est\. \$/);
  const plain = run(['--session', EXP.claude.id]);
  assert.doesNotMatch(plain.out, /\$/);
});

test('--prices with a custom table prices models the default table lacks', () => {
  const p = join(HOME, 'my-prices.json');
  writeFileSync(p, JSON.stringify({ as_of: 'test', models: { 'gpt-5-codex': { input: 1, cache_read: 0.1, output: 10 } } }));
  const r = run(['--session', EXP.codex.id, '--prices', p, '--json']);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  const want = ((EXP.codex.input - EXP.codex.cached) * 1 + EXP.codex.cached * 0.1 + EXP.codex.output * 10) / 1e6;
  assert.ok(Math.abs(j.totals.estCostUsd - want) < 1e-6, `${j.totals.estCostUsd} vs ${want}`);
  const bad = run(['--prices', join(HOME, 'nope.json')]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /could not read price table/);
});

test('Codex session by id prefix', () => {
  const r = run(['--session', '019ad5e2']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Codex session 019ad5e2/);
  assert.match(r.out, /cargo test/);
  const raw = run(['--session', RAW_CODEX]);
  assert.equal(raw.code, 0, raw.err);
  snapshot('codex-session.txt', raw.out);
});

test('fixture rewrite keeps Codex tool arguments valid JSON for a Windows project path', () => {
  // On Windows the temp project is D:\a\...; a once-escaped replace broke the arguments string,
  // so the CLI saw no command and reported "exec_command" instead of "cargo test".
  const win = 'D:\\a\\_temp\\burnwhy-e2e-x\\work\\shop-api';
  const text = readFileSync(RAW_CODEX, 'utf8');
  for (const t of [text, text.replace(/\r?\n/g, '\r\n')]) {
    const out = rewritePath(t, '/home/dev/shop-api', win);
    let calls = 0;
    for (const line of out.split('\n')) {
      if (!line.trim()) continue;
      assert.ok(!line.endsWith('\r') || t.includes('\r\n'), 'line endings kept');
      const o = JSON.parse(line);
      if (o.payload && o.payload.type === 'function_call') {
        calls++;
        assert.equal(JSON.parse(o.payload.arguments).workdir, win);
      }
      if (o.payload && typeof o.payload.cwd === 'string') assert.equal(o.payload.cwd, win);
    }
    assert.equal(calls, 5);
  }
});

test('--days 7 aggregates every session and counts each response once', () => {
  const r = run(['--days', '7', '--json']);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.sessions.length, 3);
  const codexAll = EXP.codex.input + EXP.codex.output;
  assert.equal(j.totals.all, EXP.claude.all + EXP.old.all + codexAll);
  assert.equal(j.causes.reduce((a, c) => a + c.tokens, 0), j.totals.all);
  const text = run(['--days', '7']);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /last 7 days: 3 sessions/);
  assert.match(text.out, /Biggest sessions/);
});

test('--days with --project limits to one project', () => {
  const r = run(['--days', '30', '--project', EMPTY, '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).sessions.length, 0);
});

test('no session for this folder: clear message, exit 1', () => {
  const r = run([], { cwd: EMPTY });
  assert.equal(r.code, 1);
  assert.match(r.err, /no Claude Code or Codex session found/);
  assert.match(r.err, /--days 7/);
});

test('bad input exits 2 with a reason', () => {
  assert.equal(run(['--days', 'x']).code, 2);
  assert.equal(run(['--bogus']).code, 2);
  assert.equal(run(['--agent', 'gemini']).code, 2);
  assert.equal(run(['--session', 'does-not-exist']).code, 2);
  assert.equal(run(['--session', 'a', '--days', '2']).code, 2);
});

test('a session with no usage yet says so, exit 0', () => {
  const p = join(HOME, 'fresh.jsonl');
  writeFileSync(p, JSON.stringify({ type: 'user', sessionId: 'fresh', cwd: PROJECT, timestamp: '2026-11-30T10:00:00Z', message: { role: 'user', content: 'hi' } }) + '\n');
  const r = run(['--session', p]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /no recorded model usage yet/);
});

test('--demo runs on the example session shipped in the package, with no sessions of your own', () => {
  const r = run(['--demo'], { cwd: EMPTY });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Claude Code session 4f1c2d9e/);
  assert.match(r.out, /Shell: npm test \(4x\)/);
  assert.equal(run(['--demo', '--days', '7']).code, 2);
});

test('--help and --version', () => {
  const h = run(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /Usage/);
  assert.equal(run(['--version']).out.trim(), JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version);
});

test('read-only: the run does not modify any session file', () => {
  const before = new Map();
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else before.set(relative(HOME, p), statSync(p).mtimeMs + ':' + statSync(p).size);
    }
  };
  walk(HOME);
  run(['--days', '7']);
  run(['--session', EXP.claude.id, '--cost']);
  for (const [p, v] of before) {
    const st = statSync(join(HOME, p));
    assert.equal(st.mtimeMs + ':' + st.size, v, p);
  }
});
