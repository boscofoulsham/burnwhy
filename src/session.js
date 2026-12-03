// Agent-neutral session model shared by the Claude Code and Codex readers.
//
// A session is a timeline of events in the order the agent wrote them:
//   { t: 'item', i }        content that entered the model's context (an index into items[])
//   { t: 'call', c }        one request to the model, with the usage the API reported (index into calls[])
//   { t: 'shape', hash }    the system prompt + tool definitions in effect from here on changed
//   { t: 'compact', ... }   the conversation was compacted: earlier history left the context
//   { t: 'rewind', drop }   a /rewind: the history items in drop[] left the context
// The attribution step replays this timeline to work out what was in context at each call.

import { win32, posix } from 'node:path';

export function newSession(agent, file) {
  return {
    agent,
    file,
    id: null,
    cwd: null,
    version: null,
    models: new Set(),
    start: null,
    end: null,
    items: [],
    calls: [],
    timeline: [],
    shapes: new Map(), // hash -> array of item indexes (fixed context)
    compactions: [],
    rewinds: 0, // Claude Code /rewind forks that took messages out of the context
    subagents: [],
    toolCalls: [], // { name, ts, path?, command?, server? } every tool the model asked for
    badLines: 0,
    duplicateCalls: 0,
    replayedCalls: 0, // Codex sub-agents and forks: the parent's usage, replayed at the start
    parentId: null, // Codex sub-agents and forks: the parent thread
    childKind: null, // 'subagent' | 'fork'
    description: null, // subagents only
    agentId: null,
  };
}

export function touchTime(s, ts) {
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms)) return null;
  if (s.start === null || ms < s.start) s.start = ms;
  if (s.end === null || ms > s.end) s.end = ms;
  return ms;
}

/** Adds an item to the session (not to the timeline). Returns its index. */
/** Strips control characters (terminal escapes, newlines) from text that ends up on screen. */
export function clean(v) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
}

export function makeItem(s, item) {
  s.items.push({
    cat: item.cat,
    group: clean(item.group ?? ''),
    label: clean(item.label ?? item.group ?? ''),
    chars: Math.max(0, item.chars | 0),
    ts: item.ts ?? null,
    tool: item.tool ?? null,
    path: item.path == null ? null : clean(item.path),
    command: item.command ?? null,
    server: item.server ?? null,
    deferred: item.deferred ?? false,
    // image and document blocks, counted in tokens, not characters (src/images.js): per pricing
    // scheme, how many, and how much of it is for images whose size was assumed. A PDF's pages and
    // an image of unknown size are not fully in the transcript, so a jump in reported input next to
    // such a block is likely theirs.
    media: item.media && item.media.n > 0 ? item.media : null,
  });
  return s.items.length - 1;
}

export function pushItem(s, item) {
  const i = makeItem(s, item);
  s.timeline.push({ t: 'item', i });
  return i;
}

export function pushCall(s, call) {
  s.calls.push({
    ts: call.ts ?? null,
    model: call.model ? clean(call.model) : 'unknown',
    fresh: nn(call.fresh),
    write5m: nn(call.write5m),
    write1h: nn(call.write1h),
    read: nn(call.read),
    output: nn(call.output),
    id: call.id ?? null,
    shape: null,
  });
  if (call.model) s.models.add(clean(call.model));
  const c = s.calls.length - 1;
  s.timeline.push({ t: 'call', c });
  return c;
}

export function nn(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// ---------- labels ----------

const WIN = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/**
 * Path relative to the project, with "/" separators, so the same file always groups together.
 * Windows paths are handled with path.win32 on every platform, because a transcript written on
 * Windows can be read on macOS or Linux.
 */
export function shortPath(p, cwd) {
  if (!p || typeof p !== 'string') return String(p ?? '');
  const win = WIN.test(p) || (cwd && WIN.test(cwd));
  const P = win ? win32 : posix;
  if (cwd && P.isAbsolute(p)) {
    const r = P.relative(win ? win32.normalize(cwd) : cwd, win ? win32.normalize(p) : p);
    if (r && !r.startsWith('..') && !P.isAbsolute(r)) return r.split('\\').join('/');
  }
  return win ? win32.normalize(p).split('\\').join('/') : p;
}

const PKG_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'pnpx', 'bunx', 'uv', 'poetry', 'pipenv', 'cargo', 'go', 'make', 'docker', 'git', 'kubectl', 'gradle', './gradlew', 'mvn', 'dotnet', 'mix', 'bundle', 'python', 'python3', 'node', 'deno']);

/**
 * Normalises a shell command to a short, stable label so repeated runs group together:
 * "cd app && FOO=1 npm run test -- --watch=false | tee log" -> "npm run test".
 */
export function commandLabel(cmd) {
  if (Array.isArray(cmd)) {
    // Codex argv form: ["bash","-lc","<script>"]
    if (cmd.length >= 3 && /(^|\/)(ba|z)?sh$/.test(cmd[0]) && /^-l?c$/.test(cmd[1])) cmd = cmd.slice(2).join(' ');
    else cmd = cmd.join(' ');
  }
  if (typeof cmd !== 'string') return '(command)';
  let segs = cmd.split(/&&|\|\||;|\n/).map((x) => x.trim()).filter(Boolean);
  segs = segs.filter((x) => !/^(cd|pushd|export|set|source|\.)\s/.test(x) && !/^cd$/.test(x));
  let seg = (segs[0] || cmd.trim()).split('|')[0].trim();
  let words = seg.split(/\s+/).filter(Boolean);
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  if (words[0] === 'sudo' || words[0] === 'time' || words[0] === 'timeout') {
    words.shift();
    if (words[0] && /^\d/.test(words[0])) words.shift();
  }
  if (!words.length) return '(command)';
  const w0 = words[0].replace(/^["']|["']$/g, '');
  const out = [w0];
  const isWord = (w) => w && /^[A-Za-z][\w:.-]*$/.test(w);
  if (PKG_RUNNERS.has(w0) && isWord(words[1])) {
    out.push(words[1]);
    if ((words[1] === 'run' || words[1] === 'exec' || words[1] === '-m' || words[1] === 'test') && isWord(words[2])) out.push(words[2]);
  } else if (/^(test|build|run|check|lint|install|status|diff|log|show)$/.test(words[1] || '')) {
    out.push(words[1]);
  }
  return out.join(' ');
}

/** If a shell command is just reading one file (cat/head/tail/sed -n/nl/less), return its path. */
export function shellReadPath(cmd) {
  if (Array.isArray(cmd)) {
    if (cmd.length >= 3 && /(^|\/)(ba|z)?sh$/.test(cmd[0]) && /^-l?c$/.test(cmd[1])) cmd = cmd.slice(2).join(' ');
    else cmd = cmd.join(' ');
  }
  if (typeof cmd !== 'string') return null;
  const s = cmd.trim().split('|')[0].trim();
  if (/[;&><`$]/.test(s)) return null;
  const words = s.split(/\s+/);
  const bin = words[0];
  if (!/^(cat|head|tail|sed|nl|less|more|bat)$/.test(bin)) return null;
  if (bin === 'sed' && !(words[1] === '-n')) return null;
  const files = words.slice(1).filter((w, i, a) => !w.startsWith('-') && !(bin === 'sed' && a[i - 1] === '-n') && !/^\d+$/.test(w) && !(i > 0 && /^-(n|c)$/.test(a[i - 1])));
  if (files.length !== 1) return null;
  return files[0].replace(/^["']|["']$/g, '');
}

export function mcpServerOf(toolName) {
  const m = /^mcp__(.+?)__(.+)$/.exec(toolName || '');
  return m ? { server: m[1], tool: m[2] } : null;
}

export const TEST_RUNNER = /\b(npm|pnpm|yarn|bun) (run )?test\b|\b(jest|vitest|pytest|mocha|ava|rspec|phpunit|tox|nox)\b|\bgo test\b|\bcargo (nextest|test)\b|\b(mvn|gradle|\.\/gradlew) (test|check)\b|\bdotnet test\b|\bmix test\b|\bpython3? -m (pytest|unittest)\b|\bnode --test\b/;
