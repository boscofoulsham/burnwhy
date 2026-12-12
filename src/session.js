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

// ---------- shell wrappers ----------
// Codex keeps the shell wrapper in the rollout. On macOS and Linux that is ["bash","-lc","<script>"];
// on Windows it is PowerShell or cmd.exe, often with a full path to the executable:
//   ["powershell.exe","-Command","..."], ["pwsh","-NoProfile","-Command","..."],
//   ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe","-Command","..."],
//   ["cmd.exe","/c","..."], ["C:\\Program Files\\Git\\bin\\bash.exe","-lc","..."]
// Shapes and accepted flags follow Codex's own unwrapping, extract_powershell_command and
// extract_bash_command in openai/codex codex-rs/shell-command/src/powershell.rs and bash.rs
// (main branch, fetched 2026-12-12), and the cmd.exe /c form reported in openai/codex#9581.
// Codex can also put a UTF-8 console line before a PowerShell script (UTF8_OUTPUT_PREFIX there).
// The same wrappers can appear inside a single command string, so both forms are unwrapped.
const PS_UTF8_PREFIX = /^\s*try\s*\{\s*\[Console\]::OutputEncoding\s*=\s*\[System\.Text\.Encoding\]::UTF8\s*\}\s*catch\s*\{\s*\}\s*/i;
const PS_SWITCHES = new Set(['-nologo', '-noprofile', '-noninteractive', '-nop', '-noni']);

/** "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -> "pwsh"; "/bin/bash" -> "bash". */
function shellName(word) {
  return String(word).split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
}

/** Index of the word after which the wrapped script starts, or -1 if words[0] is not a wrapper. */
function scriptStart(words) {
  const sh = shellName(words[0] ?? '');
  if (/^(ba|z)?sh$/.test(sh)) return /^-l?c$/.test(words[1] ?? '') ? 1 : -1;
  if (sh === 'powershell' || sh === 'pwsh') {
    for (let i = 1; i < words.length; i++) {
      const f = words[i].toLowerCase();
      if (f === '-command' || f === '-c') return i;
      if (f === '-executionpolicy' || f === '-ep') i++;
      else if (!PS_SWITCHES.has(f)) return -1;
    }
    return -1;
  }
  if (sh === 'cmd') {
    for (let i = 1; i < words.length; i++) {
      if (/^\/c$/i.test(words[i])) return i;
      if (!/^\/[a-z]$/i.test(words[i]) || /^\/k$/i.test(words[i])) return -1;
    }
  }
  return -1;
}

/** The first few words of a command string (quotes group, and are removed), with where each ends. */
function headWords(s, n) {
  const out = [];
  let i = 0;
  while (out.length < n) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let w = '';
    while (i < s.length && !/\s/.test(s[i])) {
      const q = s[i];
      if (q === '"' || q === "'") {
        const j = s.indexOf(q, i + 1);
        const end = j < 0 ? s.length : j;
        w += s.slice(i + 1, end);
        i = j < 0 ? s.length : j + 1;
      } else {
        w += q;
        i++;
      }
    }
    out.push({ w, end: i });
  }
  return out;
}

/**
 * The script a shell call actually ran, with any bash/PowerShell/cmd.exe wrapper removed.
 * Arrays (Codex argv) and strings both work; anything else returns null.
 */
export function unwrapShell(cmd) {
  for (let depth = 0; depth < 3; depth++) {
    if (Array.isArray(cmd)) {
      const words = cmd.map((x) => String(x ?? ''));
      const k = scriptStart(words);
      cmd = k >= 0 ? words.slice(k + 1).join(' ') : words.join(' ');
      if (k < 0) break;
      continue;
    }
    if (typeof cmd !== 'string') return null;
    const head = headWords(cmd, 8);
    const k = scriptStart(head.map((h) => h.w));
    if (k < 0) break;
    let rest = cmd.slice(head[k].end).trim();
    // a quoted script loses its quotes; anything chained after it (`bash -lc "npm test" && echo ok`)
    // stays, as it ran too
    const q = rest[0];
    const j = q === '"' || q === "'" ? rest.indexOf(q, 1) : -1;
    if (j > 0 && (j === rest.length - 1 || /\s/.test(rest[j + 1]))) rest = rest.slice(1, j) + rest.slice(j + 1);
    cmd = rest;
  }
  return typeof cmd === 'string' ? cmd.replace(PS_UTF8_PREFIX, '') : null;
}

/**
 * Normalises a shell command to a short, stable label so repeated runs group together:
 * "cd app && FOO=1 npm run test -- --watch=false | tee log" -> "npm run test".
 */
export function commandLabel(cmd) {
  cmd = unwrapShell(cmd);
  if (typeof cmd !== 'string') return '(command)';
  let segs = cmd.split(/&&|\|\||;|\r?\n/).map((x) => x.trim()).filter(Boolean);
  // setup steps that are not the command itself: changing folder, setting variables (POSIX shells,
  // PowerShell's Set-Location/sl/Push-Location and $env:NAME = ..., cmd.exe's cd /d and set)
  segs = segs.filter((x) => !/^(cd|chdir|pushd|export|set|source|\.|set-location|sl|push-location)(\s|$)/i.test(x) && !/^\$[\w:]+\s*=/.test(x));
  // PowerShell's call operator (`& 'C:\\tools\\npm.cmd' test`) is not part of the command
  let seg = (segs[0] || cmd.trim()).split('|')[0].trim().replace(/^&\s*/, '');
  let words;
  if (/^["']/.test(seg)) {
    // a quoted program path can hold spaces: "C:\\Program Files\\nodejs\\npm.cmd" test
    const h = headWords(seg, 1)[0];
    words = [h.w, ...seg.slice(h.end).split(/\s+/).filter(Boolean)];
  } else words = seg.split(/\s+/).filter(Boolean);
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  if (words[0] === 'sudo' || words[0] === 'time' || words[0] === 'timeout') {
    words.shift();
    if (words[0] && /^\d/.test(words[0])) words.shift();
  }
  if (!words.length) return '(command)';
  let w0 = words[0].replace(/^["']|["']$/g, '');
  // Windows: a full path to the program, and npm.cmd / cargo.exe / build.ps1 name the same command
  if (WIN.test(w0)) w0 = w0.split(/[\\/]/).pop();
  w0 = w0.replace(/\.(cmd|bat|exe|ps1)$/i, '');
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
  cmd = unwrapShell(cmd);
  if (typeof cmd !== 'string') return null;
  let s = cmd.trim().split('|')[0].trim();
  // PowerShell: (Get-Content src\\a.rs)[0..50] reads one file and keeps some lines
  const sub = /^\(\s*((?:get-content|gc)\s[^()]*?)\s*\)\s*(\[[^\]]*\])?$/i.exec(s);
  if (sub) s = sub[1];
  if (/[;&><`$]/.test(s)) return null;
  // quotes group a path with spaces ("C:\\Users\\Jane Doe\\a.rs") and are removed
  const words = headWords(s, Infinity).map((h) => h.w);
  if (!words.length) return null;
  const bin = words[0];
  if (/^(get-content|gc)$/i.test(bin)) return psReadPath(words.slice(1));
  if (!/^(cat|head|tail|sed|nl|less|more|bat)$/.test(bin)) return null;
  if (bin === 'sed' && !(words[1] === '-n')) return null;
  const files = words.slice(1).filter((w, i, a) => !w.startsWith('-') && !(bin === 'sed' && a[i - 1] === '-n') && !/^\d+$/.test(w) && !(i > 0 && /^-(n|c)$/.test(a[i - 1])));
  if (files.length !== 1) return null;
  return files[0].replace(/^["']|["']$/g, '');
}

// PowerShell's Get-Content (alias gc) reading one file, e.g. `Get-Content src\app.ts -TotalCount 200`.
// Parameters: https://learn.microsoft.com/powershell/module/microsoft.powershell.management/get-content
const PS_PATH_PARAMS = /^-(path|literalpath|pspath|lp)$/i;
const PS_VALUE_PARAMS = /^-(totalcount|head|first|tail|last|readcount|encoding|delimiter|stream)$/i;
const PS_SWITCH_PARAMS = /^-(raw|wait|force|asbytestream)$/i;

function psReadPath(args) {
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const colon = /^-(path|literalpath|pspath|lp):(.+)$/i.exec(a);
    if (colon) files.push(colon[2]);
    else if (PS_PATH_PARAMS.test(a)) files.push(args[++i]);
    else if (PS_VALUE_PARAMS.test(a)) i++;
    else if (PS_SWITCH_PARAMS.test(a)) continue;
    else if (a.startsWith('-')) return null;
    else files.push(a);
  }
  if (files.length !== 1 || !files[0] || /[*?,]/.test(files[0])) return null;
  return files[0].replace(/^["']|["']$/g, '');
}

export function mcpServerOf(toolName) {
  const m = /^mcp__(.+?)__(.+)$/.exec(toolName || '');
  return m ? { server: m[1], tool: m[2] } : null;
}

export const TEST_RUNNER = /\b(npm|pnpm|yarn|bun) (run )?test\b|\b(jest|vitest|pytest|mocha|ava|rspec|phpunit|tox|nox)\b|\bgo test\b|\bcargo (nextest|test)\b|\b(mvn|gradle|\.\/gradlew) (test|check)\b|\bdotnet test\b|\bmix test\b|\bpython3? -m (pytest|unittest)\b|\bnode --test\b/;
