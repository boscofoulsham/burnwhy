// Independent review, round 4: the round-3 Claude Code session generator, shared by round4 tests
// (copied from round3.test.js, where it is not exported; extended with screenshots in tool results,
// hidden content with no placeholder, and a request-level hook). Not a test file itself.
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { encodeProjectDir } from '../../src/claude.js';
import { tmp, writeJsonl } from './helpers.js';

export function words(n, seed) {
  const w = ['const', 'return', 'order', 'await', 'expect(', ')', '{', '}', 'src/routes/x.ts', 'PASS', 'invoice', seed];
  let s = '';
  let i = 0;
  while (s.length < n) s += w[(i++ * 7 + seed.length) % w.length] + (i % 9 ? ' ' : '\n');
  return s.slice(0, n);
}

export const SONNET46 = 'claude-sonnet-4-6';
export const OPUS48 = 'claude-opus-4-8';

export function claudeGen({ home, cwd, sid = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', steps, model = SONNET46, mult = 1, deferred = 0 }) {
  const dir = join(home, '.claude', 'projects', encodeProjectDir(cwd));
  const file = join(dir, `${sid}.jsonl`);
  const L = [];
  let t = Date.parse('2026-11-30T10:00:00Z');
  let parent = null;
  let un = 0;
  const ts = () => new Date((t += 3000)).toISOString();
  const env = (o) => {
    const uuid = `${sid.slice(0, 8)}-${String(++un).padStart(4, '0')}-4000-8000-000000000000`;
    const line = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.333', gitBranch: 'main', uuid, timestamp: ts(), ...o };
    parent = uuid;
    return line;
  };
  const sys = words(11000, 'sys');
  const tools = [];
  for (let i = 0; i < 40; i++) tools.push({ name: `Tool${i}`, description: words(700, 'd' + i), input_schema: { type: 'object', properties: { a: { type: 'string', description: words(180, 'p') } } } });
  const dtools = [];
  for (let i = 0; i < deferred; i++) dtools.push({ name: `mcp__github__tool_${i}`, description: words(2200, 'gh' + i), input_schema: { type: 'object', properties: { owner: { type: 'string', description: words(300, 'o') }, repo: { type: 'string', description: words(300, 'r') } } }, defer_loading: true });
  const fixedTrue = 0.27 * sys.length + 0.31 * tools.reduce((n, x) => n + JSON.stringify(x).length, 0) + 300 + 8 * deferred;
  L.push({ type: 'permission-mode', permissionMode: 'default', sessionId: sid });
  L.push({ type: 'api-request-shape', sessionId: sid, shapeHash: 'a'.repeat(64), timestamp: ts(), version: '2.1.333', shape: { system: [{ type: 'text', text: sys }], tools: [...tools, ...dtools] } });
  L.push(env({ type: 'attachment', attachment: { type: 'nested_memory', path: `${cwd}/CLAUDE.md`, rendered: [{ content: words(5200, 'claudemd') }] } }));
  let ctx = fixedTrue + 0.26 * 5200 + 8; // in previous-tokenizer tokens
  const truth = {};
  let uns = 0;
  const marks = {};
  const carry = [];
  const calls = [];
  let prev = 0;
  let n = 0;
  const call = (blocks) => {
    // round 4: content marked unscaled (image/PDF page pixels) does not change with the tokenizer
    const T = Math.round((ctx - uns) * mult + uns);
    for (const c of carry) truth[c.label] = (truth[c.label] || 0) + c.tok * (c.unscaled ? 1 : mult);
    truth.fixed = (truth.fixed || 0) + fixedTrue * mult;
    const read = Math.max(0, Math.min(prev, T - 3));
    const write = Math.max(0, T - read - 3);
    const out = 120 + 40 * blocks.length;
    const usage = { input_tokens: 3, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: out, service_tier: 'standard', cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } };
    L.push({ type: 'api-request', sessionId: sid, timestamp: ts(), version: '2.1.333', querySource: 'repl_main_thread', shapeHash: 'a'.repeat(64), params: { model, max_tokens: 32000 }, keep: n, tail: [`h${n}`] });
    L.push({ type: 'api-request-blob', sessionId: sid, hash: `h${n}`, message: { role: 'user', content: 'x' } });
    const id = `msg_01R3${String(++n).padStart(6, '0')}`;
    for (const b of blocks) L.push(env({ type: 'assistant', requestId: `req_011R3${n}`, message: { id, type: 'message', role: 'assistant', model, content: [b], stop_reason: null, stop_sequence: null, usage } }));
    calls.push({ T, out, model });
    prev = T;
    const outTok = blocks.reduce((a, b) => a + 0.3 * JSON.stringify(b).length, 0) + 10;
    ctx += outTok;
    carry.push({ label: 'replies', tok: outTok });
  };
  for (const st of steps) {
    if (st.k === 'prompt') {
      const s = words(st.chars, 'p');
      L.push(env({ type: 'user', message: { role: 'user', content: s } }));
      ctx += 0.25 * s.length + 8;
      carry.push({ label: 'prompts', tok: 0.25 * s.length + 8 });
    } else if (st.k === 'pdf') {
      const docs = [];
      for (let i = 0; i < (st.count || 1); i++) docs.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjcK' } });
      L.push(env({ type: 'user', message: { role: 'user', content: [...docs, { type: 'text', text: 'the spec is attached' }] } }));
      const tok = st.pages * 2000 * (st.count || 1);
      ctx += tok;
      carry.push({ label: 'PDF', tok, unscaled: !!st.unscaled });
      if (st.unscaled) uns += tok;
    } else if (st.k === 'shot') {
      // round 4: a screenshot returned by an MCP tool (image block, optional text), true size st.tok;
      // its data is cut off (size unknown) unless st.data gives it (builder, round 11)
      const tid = `toolu_01R4sh${n + 1}`;
      call([{ type: 'tool_use', id: tid, name: 'mcp__playwright__browser_take_screenshot', input: {} }]);
      const content = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: st.data || 'iVBORw0KGgo' } }];
      if (st.text) content.push({ type: 'text', text: words(st.text, 'snap') });
      L.push(env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content }] } }));
      const tok = st.tok + (st.text ? (st.dens ?? 0.27) * st.text : 0) + 8;
      ctx += tok;
      carry.push({ label: 'screenshot', tok });
    } else if (st.k === 'mark') {
      // round 4: remember the conversation at this point (for a later /rewind to it)
      marks[st.name] = { ctx, carry: [...carry], parent, uns };
    } else if (st.k === 'rewind') {
      // round 4: /rewind "Restore conversation": the next message's parentUuid points back to the
      // marked point, and everything after it leaves the context (the lines stay in the file)
      const m = marks[st.name];
      ctx = m.ctx;
      carry.length = 0;
      carry.push(...m.carry);
      parent = m.parent;
      uns = m.uns;
    } else if (st.k === 'ghost') {
      // round 4: tokens in the request that the transcript has no line for at all
      ctx += st.tok;
      carry.push({ label: 'ghost', tok: st.tok });
    } else if (st.k === 'model') {
      // /model: Claude Code prints the switch as local-command lines; the next request is on the new model
      L.push(env({ type: 'user', message: { role: 'user', content: `<local-command-stdout>Set model to ${st.model}</local-command-stdout>` } }));
      ctx += 12;
      carry.push({ label: 'reminders', tok: 12 });
      model = st.model;
      mult = st.mult;
    } else if (st.k === 'toolsearch') {
      const tid = `toolu_01R3ts${n + 1}`;
      call([{ type: 'tool_use', id: tid, name: 'ToolSearch', input: { query: st.query || 'github issues', max_results: st.names.length } }]);
      L.push(env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: st.names.map((i) => ({ type: 'tool_reference', tool_name: dtools[i].name })) }] }, toolUseResult: { matches: st.names.map((i) => dtools[i].name), query: st.query || 'github issues' } }));
      // the API expands each tool_reference into the tool's full definition at this point
      const { defer_loading, ...def } = dtools[0];
      void defer_loading;
      const tok = st.names.reduce((a, i) => a + 0.31 * JSON.stringify({ ...def, name: dtools[i].name, description: dtools[i].description }).length, 0) + 10;
      ctx += tok;
      carry.push({ label: 'loaded tools', tok });
    } else if (st.k === 'tool') {
      const tid = `toolu_01R3${n + 1}x`;
      call([{ type: 'thinking', thinking: words(300, 'th'), signature: 'sig' }, { type: 'tool_use', id: tid, name: st.name, input: st.input }]);
      const body = words(st.chars, st.label);
      L.push(env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: body }] }, toolUseResult: { stdout: 'x', stderr: '', interrupted: false } }));
      const tok = (st.dens ?? 0.27) * body.length + 8;
      ctx += tok;
      carry.push({ label: st.label, tok });
    } else if (st.k === 'compact') {
      L.push(env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', compactMetadata: { trigger: 'auto', preTokens: Math.round(ctx) } }));
      const sum = words(9000, 'summary');
      L.push(env({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: sum } }));
      ctx = fixedTrue + 0.26 * sum.length + 8;
      carry.length = 0;
      uns = 0;
      carry.push({ label: 'summary', tok: 0.26 * sum.length + 8 });
    } else if (st.k === 'end') {
      call([{ type: 'text', text: words(400, 'done') }]);
    }
  }
  L.push(env({ type: 'assistant', isApiErrorMessage: true, message: { id: 'err1', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'API Error' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }));
  const lines = L.map((x) => JSON.stringify(x));
  lines.push(JSON.stringify(env({ type: 'user', message: { role: 'user', content: 'half' } })).slice(0, 40));
  writeJsonl(file, lines, { trailing: false });
  return { file, truth, calls, total: calls.reduce((a, c) => a + c.T + c.out, 0) };
}

export function steps({ n = 40, at = {} } = {}) {
  const out = [{ k: 'prompt', chars: 900 }];
  for (let i = 0; i < n; i++) {
    for (const s of at[i] || []) out.push(s);
    const m = i % 4;
    if (m === 0) out.push({ k: 'tool', name: 'Read', input: { file_path: `/w/app/src/f${i % 5}.ts` }, chars: 7000, dens: 0.31, label: `src/f${i % 5}.ts` });
    else if (m === 1) out.push({ k: 'tool', name: 'Bash', input: { command: 'npm test 2>&1', description: 'Run tests' }, chars: 9500, dens: 0.28, label: 'npm test' });
    else if (m === 2) out.push({ k: 'tool', name: 'Grep', input: { pattern: 'getOrder', output_mode: 'content' }, chars: 3000, dens: 0.27, label: 'Grep' });
    else out.push({ k: 'tool', name: 'Edit', input: { file_path: `/w/app/src/f${i % 5}.ts`, old_string: 'a', new_string: 'b' }, chars: 400, dens: 0.26, label: 'edit' });
  }
  out.push({ k: 'end' });
  return out;
}

export function setup() {
  const base = tmp('bw-review4-');
  const home = join(base, 'home');
  const cwd = join(base, 'app');
  mkdirSync(cwd, { recursive: true });
  return { home, cwd };
}
