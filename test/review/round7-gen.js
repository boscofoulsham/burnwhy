// Independent review, round 7: realistic sessions with a known answer. Not a test file itself.
// What the earlier generators keep constant, these vary: every tool output has its own density
// (tokens per character: code, test logs, JSON, prose and grep output differ), outputs range from a
// few hundred characters to 60k, files are re-read, and screenshots carry their real token cost
// (Sonnet 4.6 and earlier cap an image near 1,560 tokens; Opus 4.7 and later read up to 2576 px on
// the long edge, ~3,200-4,800 tokens per screenshot). PDFs cost a set number of tokens per page.
// Each line's true context is tracked as in round6-gen.js (compactions that keep messages, rewinds
// with the 2.1.335 marker). Truth is keyed by the cause label burnwhy gives the same content, or by
// a group: fixed, replies, prompts, reminders, summary, and docs (the real cost of every image and
// PDF block, which burnwhy splits between a placeholder in the carrying item and its hidden cause).
import { join } from 'node:path';
import { encodeProjectDir } from '../../src/claude.js';
import { writeJsonl } from './helpers.js';
import { words } from './round4-gen.js';

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const IMG = () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } });
const DOC = () => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjcK' } });

/**
 * Claude Code 2.1.335-shaped transcript. Steps:
 *   {k:'prompt', chars, imgs:[tok...], pdf:{pages, perPage}}  a typed prompt (pasted images, a PDF)
 *   {k:'tool', name, input, chars, dens, label, imgs:[tok...]}  one tool call and its result
 *   {k:'end'} {k:'mark', name} {k:'compact', keep?, summary?} {k:'rewind', to}
 *   {k:'model', model}  the next requests use this model (a /model switch)
 */
export function gen7({ home, cwd, sid = '7b1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', steps, model: model0 = 'claude-sonnet-4-6', shape = true, version = '2.1.335' }) {
  const dir = join(home, '.claude', 'projects', encodeProjectDir(cwd));
  const file = join(dir, `${sid}.jsonl`);
  const L = [];
  let model = model0;
  let t = Date.parse('2026-12-02T10:00:00Z');
  let parent = null;
  let un = 0;
  const ts = () => new Date((t += 3000)).toISOString();
  const newId = () => `${sid.slice(0, 8)}-${String(++un).padStart(4, '0')}-4000-8000-000000000000`;
  const lines = [];
  const kind = new Map();
  let ctxL = [];
  let carry = []; // {label, tok, u, img}: img = image/PDF pixels (not rescaled by the tokenizer)
  const env = (o) => {
    const uuid = newId();
    const line = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: sid, version, gitBranch: 'main', uuid, timestamp: ts(), ...o };
    parent = uuid;
    L.push(line);
    lines.push(uuid);
    ctxL.push(uuid);
    kind.set(uuid, o.subtype === 'compact_boundary' ? 'boundary' : o.isCompactSummary ? 'summary' : o.type);
    return line;
  };
  const sys = words(12000, 'sys');
  const tools = [];
  for (let i = 0; i < 30; i++) tools.push({ name: `Tool${i}`, description: words(800, 'd' + i), input_schema: { type: 'object', properties: { a: { type: 'string', description: words(200, 'p') } } } });
  const fixedTrue = 0.27 * sys.length + 0.31 * tools.reduce((n, x) => n + JSON.stringify(x).length, 0) + 300;
  L.push({ type: 'permission-mode', permissionMode: 'default', sessionId: sid });
  if (shape) L.push({ type: 'api-request-shape', sessionId: sid, shapeHash: 'd'.repeat(64), timestamp: ts(), version, shape: { system: [{ type: 'text', text: sys }], tools } });
  const truth = {};
  const marks = {};
  const calls = [];
  let prev = 0;
  let n = 0;
  const add = (label, tok, img = false) => carry.push({ label, tok, u: lines[lines.length - 1], img });
  // the newer tokenizer: ~1.3x the tokens for the same text (images and PDF pages are pixels)
  const mult = () => (/opus-4-[789]|opus-5/.test(model) ? 1.3 : 1);
  const call = (blocks) => {
    const m = mult();
    let T = fixedTrue * m;
    for (const c of carry) T += c.tok * (c.img ? 1 : m);
    T = Math.round(T);
    for (const c of carry) truth[c.label] = (truth[c.label] || 0) + c.tok * (c.img ? 1 : m);
    truth.fixed = (truth.fixed || 0) + fixedTrue * m;
    const read = Math.max(0, Math.min(prev, T - 3));
    const write = Math.max(0, T - read - 3);
    const out = 150 + 40 * blocks.length;
    const usage = { input_tokens: 3, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: out, cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } };
    if (shape) L.push({ type: 'api-request', sessionId: sid, timestamp: ts(), version, querySource: 'repl_main_thread', shapeHash: 'd'.repeat(64), params: { model, max_tokens: 32000 } });
    const id = `msg_01R7${sid.slice(0, 8)}${String(++n).padStart(6, "0")}`;
    for (const b of blocks) env({ type: 'assistant', requestId: `req_011R7${n}`, message: { id, type: 'message', role: 'assistant', model, content: [b], stop_reason: null, usage } });
    calls.push({ T, out });
    prev = T;
    add('replies', blocks.reduce((a, b) => a + 0.3 * JSON.stringify(b).length, 0) + 10);
  };
  const endTurn = () => L.push({ type: 'last-prompt', lastPrompt: 'p', leafUuid: parent, sessionId: sid });
  const attach = (type, chars) => {
    env({ type: 'attachment', attachment: { type, content: words(chars, type) } });
    add('reminders', 0.26 * chars);
  };
  const leafOf = (cl) => {
    for (let i = cl.length - 1; i >= 0; i--) if (['user', 'assistant', 'summary'].includes(kind.get(cl[i]))) return cl[i];
    return null;
  };
  let tn = 0;
  for (const st of steps) {
    if (st.k === 'prompt') {
      const s = words(st.chars, 'p');
      const blocks = [];
      for (const _ of st.imgs || []) blocks.push(IMG());
      if (st.pdf) for (let i = 0; i < (st.pdf.count || 1); i++) blocks.push(DOC());
      env({ type: 'user', message: { role: 'user', content: blocks.length ? [...blocks, { type: 'text', text: s }] : s } });
      add('prompts', 0.25 * s.length + 8);
      for (const tok of st.imgs || []) add('docs', tok, true);
      if (st.pdf) add('docs', st.pdf.pages * st.pdf.perPage * (st.pdf.count || 1), true);
      attach('date', 120);
    } else if (st.k === 'tool') {
      const tid = `toolu_01R7${++tn}x`;
      call([{ type: 'thinking', thinking: words(st.think ?? 300, 'th'), signature: 'sig' }, { type: 'tool_use', id: tid, name: st.name, input: st.input }]);
      const body = words(st.chars, st.label.slice(-6));
      const content = st.imgs && st.imgs.length ? [{ type: 'text', text: body }, ...st.imgs.map(IMG)] : body;
      env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content }] }, toolUseResult: { stdout: 'x', stderr: '' } });
      add(st.label, st.dens * body.length + 8);
      for (const tok of st.imgs || []) add('docs', tok, true);
    } else if (st.k === 'model') {
      model = st.model;
      env({ type: 'system', subtype: 'local_command', content: `<command-name>/model</command-name>`, level: 'info', isMeta: false });
    } else if (st.k === 'mark') marks[st.name] = { line: lines.length, ctxL: [...ctxL], carry: [...carry], parent };
    else if (st.k === 'end') {
      call([{ type: 'text', text: words(st.chars || 500, 'done') }]);
      endTurn();
    } else if (st.k === 'compact') {
      const before = [...ctxL];
      let kept = [];
      if (st.keep) kept = before.slice(before.indexOf(lines[marks[st.keep].line]));
      const keptSet = new Set(kept);
      const keptCarry = carry.filter((c) => keptSet.has(c.u));
      const tail = parent;
      parent = null;
      const m = mult();
      const b = env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', logicalParentUuid: tail, compactMetadata: { trigger: 'auto', preTokens: Math.round(fixedTrue * m + carry.reduce((a, c) => a + c.tok * (c.img ? 1 : m), 0)) } });
      const sum = words(st.summary || 9000, 'summary');
      const s = env({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: sum } });
      if (kept.length) b.compactMetadata.preservedMessages = { anchorUuid: s.uuid, uuids: kept, allUuids: kept };
      ctxL = [b.uuid, s.uuid, ...kept];
      carry = [{ label: 'summary', tok: 0.26 * sum.length + 8, u: s.uuid }, ...keptCarry];
      parent = kept.length ? kept[kept.length - 1] : s.uuid;
    } else if (st.k === 'rewind') {
      const m = marks[st.to];
      const target = lines[m.line];
      const at = ctxL.indexOf(target);
      if (at < 0) throw new Error('gen7: rewinds stay inside the current stretch');
      ctxL = ctxL.slice(0, at);
      const keep = new Set(ctxL);
      carry = carry.filter((c) => keep.has(c.u));
      L.push({ type: 'last-prompt', lastPrompt: 'p', leafUuid: leafOf(ctxL), explicit: true, rewound: true, cutUuid: target, sessionId: sid });
      parent = ctxL[ctxL.length - 1];
    } else throw new Error(`gen7: unknown step ${st.k}`);
  }
  writeJsonl(file, L);
  return { file, truth, calls, total: calls.reduce((a, c) => a + c.T + c.out, 0) };
}

// Tool kinds, with the density range of their output (tokens per character) and size range.
const FILES = ['src/routes/orders.ts', 'src/routes/users.ts', 'src/db/schema.ts', 'src/lib/money.ts', 'src/app.ts', 'test/orders.test.ts', 'src/lib/auth.ts', 'package.json', 'src/db/migrate.ts', 'README.md'];
export function toolFor(r, cwd, { small = false, browser = false, model = '', shot = null } = {}) {
  const u = (a, b) => a + (b - a) * r();
  const size = (a, b) => Math.round(small ? u(150, 1500) : u(a, b));
  const x = r();
  if (browser && x < 0.5) {
    // a 1280x720 viewport is ~1,229 tokens on any model (w*h/750); high-res captures on Opus 4.7+
    // run ~3,200-4,800
    const [lo, hi] = shot || (/opus-4-[789]|opus-5/.test(model) ? [3200, 4800] : [1100, 1560]);
    const tok = Math.round(u(lo, hi));
    if (x < 0.3) return { k: 'tool', name: 'mcp__playwright__browser_take_screenshot', input: { type: 'png' }, chars: 60, dens: 0.3, label: 'MCP output: playwright browser_take_screenshot', imgs: [tok], img: true };
    return { k: 'tool', name: 'mcp__playwright__browser_snapshot', input: {}, chars: size(6000, 24000), dens: u(0.3, 0.38), label: 'MCP output: playwright browser_snapshot' };
  }
  if (x < 0.3) {
    const f = FILES[Math.floor(r() * FILES.length)];
    return { k: 'tool', name: 'Read', input: { file_path: `${cwd}/${f}` }, chars: size(1500, 22000), dens: u(0.26, 0.33), label: `Read ${f}` };
  }
  if (x < 0.45) return { k: 'tool', name: 'Bash', input: { command: 'npm test 2>&1 | tail -80', description: 'Run tests' }, chars: size(2500, 11000), dens: u(0.24, 0.3), label: 'Shell: npm test' };
  if (x < 0.55) return { k: 'tool', name: 'Bash', input: { command: 'git diff', description: 'Show diff' }, chars: size(800, 9000), dens: u(0.28, 0.35), label: 'Shell: git diff' };
  if (x < 0.68) return { k: 'tool', name: 'Grep', input: { pattern: 'order', output_mode: 'content' }, chars: size(400, 5000), dens: u(0.3, 0.38), label: 'Search results: Grep' };
  if (x < 0.8) return { k: 'tool', name: 'Edit', input: { file_path: `${cwd}/src/app.ts`, old_string: 'a', new_string: 'b' }, chars: Math.round(u(150, 500)), dens: 0.3, label: 'Tool output: Edit' };
  if (x < 0.9) return { k: 'tool', name: 'mcp__linear__get_issue', input: { id: 'ENG-12' }, chars: size(1500, 16000), dens: u(0.34, 0.42), label: 'MCP output: linear get_issue' };
  return { k: 'tool', name: 'WebFetch', input: { url: 'https://example.com/docs', prompt: 'summarise' }, chars: size(3000, 14000), dens: u(0.21, 0.26), label: 'Web: WebFetch' };
}

/**
 * A realistic session: turns of a prompt and 1-7 tool calls. `extra` puts steps before request i
 * (counted in tool calls), `turnAt` before turn t's prompt. Returns the step list.
 */
export function session({ seed, n = 70, cwd, small = false, browser = false, model = 'claude-sonnet-4-6', shot = null, extra = {}, turnAt = {}, promptAt = {} }) {
  const r = rng(seed);
  const out = [];
  let i = 0, turn = 0;
  while (i < n) {
    for (const s of turnAt[turn] || []) out.push(s);
    out.push({ k: 'prompt', chars: Math.round(80 + r() * 900), ...(promptAt[turn] || {}) });
    const m = 1 + Math.floor(r() * 7);
    for (let j = 0; j < m && i < n; j++, i++) {
      for (const s of extra[i] || []) out.push(s);
      out.push(toolFor(r, cwd, { small, browser, model, shot }));
    }
    out.push({ k: 'end', chars: Math.round(200 + r() * 1200) });
    turn++;
  }
  return out;
}

// ---------------------------------------------------------------- Codex
const cx = (type, payload, timestamp) => ({ timestamp, type, payload });
/**
 * A Codex rollout (0.13x shape) with a true context: base instructions, user messages (with
 * input_image screenshots), reasoning summaries, exec_command calls and outputs of varied density,
 * and a `compacted` line. Each response's last_token_usage.input_tokens is the true context.
 */
export function genCodex({ home, cwd, seed, responses = 50, compactAt = -1, imageAt = {}, id = '019ad777-0000-7000-8000-000000000001' }) {
  const r = rng(seed);
  const u = (a, b) => a + (b - a) * r();
  const base = Date.parse('2026-12-02T09:00:00Z');
  const iso = (sec) => new Date(base + sec * 1000).toISOString();
  const lines = [];
  let sec = 0;
  const instr = words(14000, 'codexsys');
  lines.push(cx('session_meta', { id, timestamp: iso(0), cwd, originator: 'codex_cli_rs', cli_version: '0.131.0', instructions: null, base_instructions: { text: instr }, git: { branch: 'main' } }, iso(0)));
  const fixed = 0.26 * instr.length;
  let carry = [];
  const truth = { fixed: 0 };
  const tot = { input: 0, cached: 0, output: 0, reasoning: 0 };
  let sum = 0;
  const tc = (last) => ({ type: 'token_count', info: { total_token_usage: { input_tokens: tot.input, cached_input_tokens: tot.cached, output_tokens: tot.output, reasoning_output_tokens: tot.reasoning, total_tokens: tot.input + tot.output }, last_token_usage: { input_tokens: last.input, cached_input_tokens: last.cached, output_tokens: last.output, reasoning_output_tokens: 100, total_tokens: last.input + last.output }, model_context_window: 272000 }, rate_limits: null });
  let prevIn = 0;
  for (let q = 0; q < responses; q++) {
    if (q % 5 === 0) {
      sec += 30;
      lines.push(cx('turn_context', { cwd, approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' }, model: 'gpt-5.1-codex', effort: 'medium', summary: 'auto' }, iso(sec)));
      const text = words(Math.round(u(100, 900)), 'ask' + q);
      const imgs = imageAt[q] || [];
      lines.push(cx('response_item', { type: 'message', role: 'user', content: [...imgs.map(() => ({ type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' })), { type: 'input_text', text }] }, iso(sec)));
      carry.push({ label: 'prompts', tok: 0.25 * text.length });
      for (const tok of imgs) carry.push({ label: 'docs', tok });
    }
    if (q === compactAt) {
      sec += 5;
      const msg = words(7000, 'csum');
      lines.push(cx('compacted', { message: msg, replacement_history: [] }, iso(sec)));
      carry = [{ label: 'summary', tok: 0.26 * msg.length }];
    }
    sec += 4;
    const T = Math.round(fixed + carry.reduce((a, c) => a + c.tok, 0));
    for (const c of carry) truth[c.label] = (truth[c.label] || 0) + c.tok;
    truth.fixed += fixed;
    const rs = words(Math.round(u(200, 700)), 'rs' + q);
    lines.push(cx('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: rs }], content: null, encrypted_content: 'gAAAA' + 'x'.repeat(800) }, iso(sec)));
    const x = r();
    const cmd = x < 0.35 ? 'cargo test' : x < 0.7 ? `sed -n 1,200p src/m${q % 6}.rs` : 'rg -n order src';
    const args = JSON.stringify({ cmd, workdir: cwd });
    lines.push(cx('response_item', { type: 'function_call', name: 'exec_command', arguments: args, call_id: `call_${q}` }, iso(sec)));
    const last = { input: T, cached: Math.min(prevIn, T), output: Math.round(u(200, 600)) };
    prevIn = T;
    tot.input += last.input;
    tot.cached += last.cached;
    tot.output += last.output;
    tot.reasoning += 100;
    sum += last.input + last.output;
    lines.push(cx('event_msg', tc(last), iso(sec)));
    lines.push(cx('event_msg', tc(last), iso(sec + 0.01)));
    carry.push({ label: 'replies', tok: 0.27 * (rs.length + args.length) + 20 });
    sec += 2;
    const out = words(Math.round(x < 0.35 ? u(2000, 12000) : x < 0.7 ? u(1500, 9000) : u(300, 4000)), 'out' + q);
    lines.push(cx('response_item', { type: 'function_call_output', call_id: `call_${q}`, output: out }, iso(sec)));
    const lbl = x < 0.35 ? 'Shell: cargo test' : x < 0.7 ? `Read src/m${q % 6}.rs` : 'Shell: rg';
    carry.push({ label: lbl, tok: (x < 0.35 ? u(0.24, 0.3) : x < 0.7 ? u(0.27, 0.34) : u(0.3, 0.38)) * out.length });
  }
  const dir = join(home, '.codex', 'sessions', '2026', '12', '02');
  const file = join(dir, `rollout-2026-12-02T09-00-00-${id}.jsonl`);
  writeJsonl(file, lines);
  return { file, truth, total: sum };
}
