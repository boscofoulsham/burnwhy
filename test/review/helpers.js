// Shared helpers for the independent review's adversarial tests.
// Builds transcripts in the shape Claude Code / Codex write them, in a throwaway HOME.
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, createWriteStream, rmSync } from 'node:fs';
import { after } from 'node:test';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BIN = join(ROOT, 'bin', 'burnwhy.js');

// Every folder made with tmp() is removed when the test file that made it finishes (each test
// file runs in its own process, so this hook belongs to that file). The scale tests write
// hundreds of MB; leaving them behind filled the disk on repeated runs.
const made = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
export function tmp(prefix = 'bw-review-') {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(d);
  return d;
}

export function writeJsonl(path, lines, { eol = '\n', trailing = true } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const body = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join(eol);
  writeFileSync(path, body + (trailing ? eol : ''));
  return path;
}

let n = 0;
const T0 = Date.parse('2026-11-30T10:00:00.000Z');
export const ts = (sec) => new Date(T0 + sec * 1000).toISOString();

export function usage(fresh, write, read, output, extra = {}) {
  return { input_tokens: fresh, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output, ...extra };
}

export function asst(id, u, { content = [{ type: 'text', text: 'ok' }], model = 'claude-sonnet-4-5-20250929', sec = n, extra = {}, cwd = '/w/p' } = {}) {
  n++;
  return { type: 'assistant', sessionId: 'sess', uuid: `u${n}`, cwd, timestamp: ts(sec), message: { id, role: 'assistant', model, content, ...(u === undefined ? {} : { usage: u }) }, ...extra };
}

export function userText(text, { sec = n, extra = {}, cwd = '/w/p' } = {}) {
  n++;
  return { type: 'user', sessionId: 'sess', uuid: `u${n}`, cwd, timestamp: ts(sec), message: { role: 'user', content: text }, ...extra };
}

export function toolUse(msgId, toolId, name, input, u, opts = {}) {
  return asst(msgId, u, { ...opts, content: [{ type: 'tool_use', id: toolId, name, input }] });
}

export function toolResult(toolId, content, { sec = n, extra = {}, cwd = '/w/p' } = {}) {
  n++;
  return { type: 'user', sessionId: 'sess', uuid: `u${n}`, cwd, timestamp: ts(sec), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content }] }, ...extra };
}

export function sumUsage(us) {
  return us.reduce((a, u) => a + (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0), 0);
}

/** Runs the real CLI with an isolated HOME. */
export function run(args, { home, cwd, env = {}, nodeArgs = [], timeout = 300000 } = {}) {
  const r = spawnSync(process.execPath, [...nodeArgs, BIN, ...args], {
    cwd: cwd || home,
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: home, USERPROFILE: home, TZ: 'UTC', NO_COLOR: '1', ...env },
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    timeout,
  });
  return { code: r.status, out: r.stdout, err: r.stderr, signal: r.signal, error: r.error };
}

/** Streams a large file line by line without holding it in memory. */
export async function writeBig(path, count, lineFor) {
  mkdirSync(dirname(path), { recursive: true });
  const ws = createWriteStream(path);
  for (let i = 0; i < count; i++) {
    const chunk = lineFor(i);
    if (!ws.write(chunk)) await new Promise((r) => ws.once('drain', r));
  }
  await new Promise((r) => ws.end(r));
}
