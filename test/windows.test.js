// Transcripts written on Windows, read on any OS: CRLF line endings, Windows paths, and the shell
// wrappers Codex keeps in the rollout on Windows (powershell.exe / pwsh -Command, cmd.exe /c).
// These run on Linux and macOS too, so a Windows-only break shows up everywhere.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseClaudeSession } from '../src/claude.js';
import { parseCodexSession } from '../src/codex.js';
import { attribute } from '../src/attribute.js';
import { detectAll } from '../src/patterns.js';
import { commandLabel, shellReadPath, unwrapShell, shortPath } from '../src/session.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const EXP = JSON.parse(readFileSync(join(FIX, 'expected.json'), 'utf8'));
const MAIN = join(FIX, '..', '..', 'examples', 'claude', 'projects', '-home-dev-shop-api', `${EXP.claude.id}.jsonl`);
const CODEX = join(FIX, 'codex', 'sessions', '2026', '11', '30', `rollout-2026-11-30T15-10-02-${EXP.codex.id}.jsonl`);

const DIR = mkdtempSync(join(tmpdir(), 'bw-win-'));
after(() => rmSync(DIR, { recursive: true, force: true }));

// the checkout may already be CRLF (git autocrlf on Windows); start from LF so both runs differ
const lf = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const toCrlf = (text) => text.split('\n').join('\r\n');
const causes = (L) => L.causes.map((c) => [c.key, c.tokens]);

test('windows: Codex argv wrappers unwrap to the command that ran', () => {
  const cases = [
    [['powershell.exe', '-Command', 'cargo test'], 'cargo test'],
    [['pwsh', '-NoProfile', '-Command', 'npm run test -- --ci'], 'npm run test'],
    [['powershell', '-NoLogo', '-NoProfile', '-c', 'cargo test'], 'cargo test'],
    [['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-Command', 'cargo test'], 'cargo test'],
    [['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'go test ./...'], 'go test'],
    [['cmd.exe', '/c', 'npm test'], 'npm test'],
    [['cmd', '/d', '/s', '/c', 'npm test'], 'npm test'],
    [['C:\\Program Files\\Git\\bin\\bash.exe', '-lc', 'cargo test'], 'cargo test'],
    [['/bin/zsh', '-lc', 'cargo test'], 'cargo test'],
    // Codex's UTF-8 console line in front of a PowerShell script is not the command
    [['powershell.exe', '-Command', 'try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\ncargo test'], 'cargo test'],
  ];
  for (const [cmd, want] of cases) assert.equal(commandLabel(cmd), want, JSON.stringify(cmd));
  // a script file or an unknown flag is not unwrapped: there is no inline script to label
  assert.equal(commandLabel(['powershell.exe', '-File', 'build.ps1']), 'powershell');
  assert.equal(commandLabel(['cmd.exe', '/k', 'npm test']), 'cmd');
});

test('windows: wrappers inside a command string, PowerShell setup steps and CRLF', () => {
  assert.equal(commandLabel('powershell.exe -NoProfile -Command "cargo test"'), 'cargo test');
  assert.equal(commandLabel("bash -lc 'npm test'"), 'npm test');
  assert.equal(commandLabel('cmd /c npm run build'), 'npm run build');
  assert.equal(commandLabel('cmd.exe /c powershell -Command "cargo test"'), 'cargo test');
  assert.equal(commandLabel('Set-Location C:\\work\\app; npm test'), 'npm test');
  assert.equal(commandLabel('$env:CI = "1"; npm test'), 'npm test');
  assert.equal(commandLabel('cd /d C:\\work\\app && npm test'), 'npm test');
  assert.equal(commandLabel('cd app\r\nnpm test\r\n'), 'npm test');
  assert.equal(unwrapShell('cargo test\r\n'), 'cargo test\r\n', 'no wrapper: unchanged');
});

test('windows: PowerShell Get-Content and wrapped reads count as file reads', () => {
  assert.equal(shellReadPath(['powershell.exe', '-Command', 'Get-Content src\\invoice.rs']), 'src\\invoice.rs');
  assert.equal(shellReadPath('Get-Content -Path src\\invoice.rs -TotalCount 400'), 'src\\invoice.rs');
  assert.equal(shellReadPath('gc -LiteralPath "C:\\work\\app.rs" -Raw'), 'C:\\work\\app.rs');
  assert.equal(shellReadPath('Get-Content src/app.ts -Tail 50 -Encoding utf8'), 'src/app.ts');
  assert.equal(shellReadPath('get-content src/app.ts | Select-Object -First 50'), 'src/app.ts');
  assert.equal(shellReadPath(['pwsh', '-NoProfile', '-Command', 'cat src/app.ts']), 'src/app.ts');
  assert.equal(shellReadPath(['cmd.exe', '/c', 'more src\\app.ts']), 'src\\app.ts');
  assert.equal(shellReadPath('sed -n 1,20p src/app.ts\r\n'), 'src/app.ts');
  // not a single-file read
  assert.equal(shellReadPath('Get-Content *.rs'), null);
  assert.equal(shellReadPath('Get-Content a.rs, b.rs'), null);
  assert.equal(shellReadPath('Get-Content a.rs b.rs'), null);
  assert.equal(shellReadPath('Get-Content -Unknown a.rs'), null);
  assert.equal(shellReadPath(['powershell.exe', '-File', 'read.ps1']), null);
});

test('windows: quoted paths with spaces, colon parameters and (Get-Content ...)[range] are reads', () => {
  assert.equal(shellReadPath('Get-Content -Path "C:\\Users\\Jane Doe\\app\\a.rs"'), 'C:\\Users\\Jane Doe\\app\\a.rs');
  assert.equal(shellReadPath("Get-Content 'src\\my file.rs' -TotalCount 200"), 'src\\my file.rs');
  assert.equal(shellReadPath("gc -LiteralPath 'C:\\Users\\Jane Doe\\a.rs' -Raw"), 'C:\\Users\\Jane Doe\\a.rs');
  assert.equal(shellReadPath(['powershell.exe', '-Command', 'Get-Content -Path "C:\\Users\\dev\\my app\\src\\main.rs"']), 'C:\\Users\\dev\\my app\\src\\main.rs');
  assert.equal(shellReadPath('Get-Content -Path:src\\a.rs'), 'src\\a.rs');
  assert.equal(shellReadPath('gc -LiteralPath:"C:\\a b\\x.rs"'), 'C:\\a b\\x.rs');
  assert.equal(shellReadPath('(Get-Content src\\a.rs)[0..50]'), 'src\\a.rs');
  assert.equal(shellReadPath("cat 'src/my file.ts'"), 'src/my file.ts');
  assert.equal(shellReadPath('Get-Content "a b.rs" "c.rs"'), null, 'two files');
  // the same file, quoted with spaces, groups as one path relative to the project
  assert.equal(shortPath(shellReadPath('Get-Content -Path "C:\\Users\\Jane Doe\\app\\src\\a.rs"'), 'C:\\Users\\Jane Doe\\app'), 'src/a.rs');
});

test('windows: PowerShell preambles, npm.cmd, the call operator and quoted program paths', () => {
  assert.equal(commandLabel("$ErrorActionPreference = 'Stop'; cargo test"), 'cargo test');
  assert.equal(commandLabel('$ProgressPreference="SilentlyContinue"; npm test'), 'npm test');
  assert.equal(commandLabel('npm.cmd run build'), 'npm run build');
  assert.equal(commandLabel('cargo.exe test'), 'cargo test');
  assert.equal(commandLabel("& 'C:\\tools\\npm.cmd' test"), 'npm test');
  assert.equal(commandLabel(['cmd.exe', '/c', '"C:\\Program Files\\nodejs\\npm.cmd" test']), 'npm test');
  // a quoted executable path with spaces in front of the wrapper flags
  assert.equal(commandLabel('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "npm test"'), 'npm test');
  // a command chained after a quoted script ran too; the label is the first real command
  assert.equal(commandLabel('bash -lc "npm test" && echo ok'), 'npm test');
  assert.equal(commandLabel("pwsh -c 'npm test' ; echo done"), 'npm test');
  assert.equal(unwrapShell('bash -lc "npm test" && echo ok'), 'npm test && echo ok');
  assert.equal(commandLabel('bash -lc "cd app" && npm test'), 'npm test');
  // POSIX paths keep their full form, as before
  assert.equal(commandLabel('/usr/bin/python3 -m pytest'), '/usr/bin/python3');
  assert.equal(commandLabel('./gradlew test'), './gradlew test');
});

test('windows: bash -c (not only -lc) and wrappers nested in argv', () => {
  assert.equal(commandLabel(['bash', '-c', 'npm test']), 'npm test');
  assert.equal(shellReadPath(['bash', '-c', 'cat src/a.ts']), 'src/a.ts');
  assert.equal(shellReadPath("sh -c 'cat src/a.ts'"), 'src/a.ts');
  assert.equal(commandLabel(['bash', '-c', "sh -c 'npm test'"]), 'npm test');
  assert.equal(commandLabel(['cmd.exe', '/c', 'powershell -NoProfile -Command "cargo test"']), 'cargo test');
});

test('windows: CRLF transcripts give exactly the same report as LF (Claude Code and Codex)', async () => {
  for (const [name, src, parse] of [
    ['claude', MAIN, parseClaudeSession],
    ['codex', CODEX, parseCodexSession],
  ]) {
    const a = join(DIR, `${name}-lf.jsonl`);
    const b = join(DIR, `${name}-crlf.jsonl`);
    writeFileSync(a, lf(src));
    writeFileSync(b, toCrlf(lf(src)));
    assert.ok(readFileSync(b, 'utf8').includes('\r\n'));
    const A = attribute(await parse(a));
    const B = attribute(await parse(b));
    assert.ok(A.totals.all > 0, name);
    assert.equal(B.totals.all, A.totals.all, name);
    assert.equal(B.session.badLines, A.session.badLines, name);
    assert.deepEqual(causes(B), causes(A), name);
    assert.deepEqual(detectAll(B).map((f) => f.id), detectAll(A).map((f) => f.id), name);
  }
});

// The Codex fixture as Codex on Windows would write it: a Windows cwd, shell calls wrapped in
// PowerShell (argv form from the shell tool, string form from exec_command), Get-Content reads,
// and CRLF line endings. It must group the same way as the macOS/Linux original.
function windowsRollout() {
  const WIN = 'C:\\Users\\Jane Doe\\shop-api';
  let n = 0;
  const lines = lf(CODEX)
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line;
      const o = JSON.parse(line);
      const p = o.payload || {};
      if (typeof p.cwd === 'string') p.cwd = WIN;
      if (p.type === 'function_call' && typeof p.arguments === 'string') {
        const args = JSON.parse(p.arguments);
        args.workdir = WIN;
        if (args.cmd === 'cargo test') {
          // first run through the shell tool's argv, second through exec_command's string
          if (n++ === 0) {
            p.name = 'shell';
            delete args.cmd;
            args.command = ['powershell.exe', '-NoProfile', '-Command', 'cargo test'];
          } else args.cmd = 'powershell.exe -Command "cargo test"';
        } else if (/^sed -n 1,400p src\/invoice\.rs$/.test(args.cmd)) args.cmd = `Get-Content -Path "${WIN}\\src\\invoice.rs" -TotalCount 400`;
        p.arguments = JSON.stringify(args);
      }
      return JSON.stringify(o);
    });
  return toCrlf(lines.join('\n'));
}

test('windows: a Codex rollout written on Windows groups shell calls and reads like the original', async () => {
  const p = join(DIR, `rollout-2026-11-30T15-10-02-${EXP.codex.id}.jsonl`);
  writeFileSync(p, windowsRollout());
  const W = attribute(await parseCodexSession(p));
  const L = attribute(await parseCodexSession(CODEX));
  assert.equal(W.session.badLines, 0);
  assert.equal(W.session.cwd, 'C:\\Users\\Jane Doe\\shop-api');
  assert.equal(W.totals.all, L.totals.all);
  const keys = (X) => X.causes.map((c) => c.key);
  for (const want of ['shell|cargo test', 'read|src/invoice.rs']) {
    assert.ok(keys(L).includes(want), `original has ${want}`);
    assert.ok(keys(W).includes(want), `windows rollout has ${want}: ${keys(W).join(' | ')}`);
  }
  assert.ok(!keys(W).some((k) => /powershell|other_tool\|(exec_command|shell)$/i.test(k)), keys(W).join(' | '));
  const tok = (X, k) => X.causes.find((c) => c.key === k).tokens;
  for (const k of ['shell|cargo test', 'read|src/invoice.rs']) {
    // the wrapper adds a few characters to the tool call, not to the output being grouped
    assert.ok(Math.abs(tok(W, k) - tok(L, k)) / tok(L, k) < 0.02, `${k}: ${tok(W, k)} vs ${tok(L, k)}`);
  }
  const ids = detectAll(W).map((f) => f.id);
  assert.deepEqual(ids, detectAll(L).map((f) => f.id), 'same findings as the original');
});
