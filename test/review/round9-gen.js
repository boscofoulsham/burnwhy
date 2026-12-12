// Independent review, round 9: a session generator written for this round. Not a test file itself.
//
// What is new against the earlier review generators:
//   - every image keeps its pixel size, and its true cost is worked out again on every request from
//     that request's model (a /model switch re-prices the images already in context on the new tier);
//   - an image's data can be real (PNG or JPEG bytes), a file path (Claude in Chrome style), or cut
//     off; the generator's truth never depends on which;
//   - the newer tokenizer's true ratio is a parameter (the published ~1.3 is only "approximately");
//   - compactions can keep messages (compactMetadata.preservedMessages) and /rewind writes the
//     2.1.335 marker, with every line's true context tracked through both;
//   - tool outputs come from a small set of realistic kinds, each with its own density.
// Binary image and PDF files and the reference image cost (a port of Anthropic's published Python
// resize) come from round8-gen.js; the sessions, the truth and the bookkeeping are written here.
import { join } from 'node:path';
import { encodeProjectDir } from '../../src/claude.js';
import { writeJsonl } from './helpers.js';
import { pngFile, jpegFile, pdfFile, trueImageTokens } from './round8-gen.js';

export function rand(seed) {
  let x = (seed * 7919 + 17) >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    let t = x ^ (x >>> 16);
    t = Math.imul(t, 0x45d9f3b) >>> 0;
    return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
  };
}

const WORDS = {
  code: 'export const function return await async import from interface type string number boolean if else for of in try catch throw new class extends implements private public readonly'.split(' '),
  log: 'PASS FAIL ok not ms test suite expected received at line col src/ dist/ warn error info debug retry timeout'.split(' '),
  prose: 'the user wants a change so that the order page shows the total and the status when they open it from the list'.split(' '),
  page: 'Sign in Home Pricing Docs Blog Careers Contact Search Results Filter Sort Next Previous Add to cart Checkout Total'.split(' '),
};
export function words(n, r, kind = 'code') {
  const w = WORDS[kind];
  let s = '';
  while (s.length < n) s += w[Math.floor(r() * w.length)] + (r() < 0.1 ? '\n' : ' ');
  return s.slice(0, n);
}

const isNew = (model) => /opus-4-[789]|opus-5|sonnet-5|mythos/.test(model);

/**
 * steps:
 *   {k:'prompt', chars, imgs:[img], pdf:{pages, perPage}}
 *   {k:'tool', name, input, label, chars, dens, kind, imgs:[img]}
 *   {k:'end', chars} {k:'model', model} {k:'mark', name}
 *   {k:'ghost', tok}: tokens in context the transcript has no line for (text, scales with the
 *     tokenizer; tok in the older tokenizer's units; builder, round 11c)
 *   {k:'compact', keep: markName?, summary} {k:'rewind', to: markName}
 * img: {w, h, data: 'png'|'jpeg'|'path'|'cut'}
 */
export function gen9({ home, cwd, steps, seed = 1, model: model0 = 'claude-sonnet-4-6', ratio = 1.3, sid = '9d9d9d9d-aaaa-4bbb-8ccc-dddddddddddd', mcpTools = 6 }) {
  const r = rand(seed);
  const file = join(home, '.claude', 'projects', encodeProjectDir(cwd), `${sid}.jsonl`);
  const out = [];
  let model = model0;
  let clock = Date.parse('2026-12-03T13:00:00Z');
  const stamp = () => new Date((clock += 2000 + Math.floor(r() * 4000))).toISOString();
  let parent = null, un = 0;
  const kind = new Map();
  let cl = []; // uuids in context, in order
  let ctx = []; // {u, label, txt, imgs:[{w,h}], fixedTok}
  const env = (o) => {
    const uuid = `${sid.slice(0, 8)}-${String(++un).padStart(4, '0')}-4999-8999-${String(un).padStart(12, '0')}`;
    const line = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.335', gitBranch: 'main', uuid, timestamp: stamp(), ...o };
    parent = uuid;
    out.push(line);
    cl.push(uuid);
    kind.set(uuid, o.subtype === 'compact_boundary' ? 'boundary' : o.isCompactSummary ? 'summary' : o.type);
    return line;
  };
  // fixed part: system prompt, 18 built-in tools, MCP tools, and 900 tokens not in the transcript
  const sys = words(16000, r, 'prose');
  const tools = Array.from({ length: 18 }, (_, i) => ({ name: `Builtin${i}`, description: words(900, r, 'prose'), input_schema: { type: 'object', properties: { x: { type: 'string', description: words(120, r, 'prose') } } } }));
  for (let i = 0; i < mcpTools; i++) tools.push({ name: `mcp__browser__tool${i}`, description: words(1100, r, 'prose'), input_schema: { type: 'object', properties: { ref: { type: 'string' } } } });
  const fixedTxt = 0.24 * sys.length + 0.3 * tools.reduce((a, t) => a + JSON.stringify(t).length, 0) + 900;
  out.push({ type: 'api-request-shape', sessionId: sid, shapeHash: 'f'.repeat(64), timestamp: stamp(), version: '2.1.335', shape: { system: [{ type: 'text', text: sys }], tools } });
  const truth = {}, truthImg = {};
  const calls = [];
  const marks = {};
  let prevT = 0, n = 0, tid = 0;
  const imgTok = (im) => trueImageTokens(im.w, im.h, model);
  const block = (im) => {
    if (im.data === 'path') return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: `/var/folders/x1/T/claude-chrome/screenshot-${++tid}.png` } };
    const b64 = (im.data === 'jpeg' ? jpegFile(im.w, im.h, { scanBytes: 8000 }) : pngFile(im.w, im.h, r)).toString('base64');
    return { type: 'image', source: { type: 'base64', media_type: im.data === 'jpeg' ? 'image/jpeg' : 'image/png', data: im.data === 'cut' ? b64.slice(0, 12) : b64 } };
  };
  const call = (blocks) => {
    const m = isNew(model) ? ratio : 1;
    let T = fixedTxt * m;
    truth.fixed = (truth.fixed || 0) + fixedTxt * m;
    for (const c of ctx) {
      const img = c.imgs.reduce((a, im) => a + imgTok(im), 0) + (c.fixedTok || 0);
      const v = c.txt * m + img;
      T += v;
      truth[c.label] = (truth[c.label] || 0) + v;
      truthImg[c.label] = (truthImg[c.label] || 0) + img;
    }
    T = Math.round(T);
    const read = Math.max(0, Math.min(prevT, T - 4));
    const write = T - read - 4;
    prevT = T;
    const usage = { input_tokens: 4, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: 120 + 60 * blocks.length, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: write } };
    out.push({ type: 'api-request', sessionId: sid, timestamp: stamp(), version: '2.1.335', querySource: 'repl_main_thread', shapeHash: 'f'.repeat(64), params: { model, max_tokens: 32000 } });
    const id = `msg_r9_${sid.slice(0, 8)}_${String(++n).padStart(5, "0")}`;
    let chars = 0;
    for (const b of blocks) {
      env({ type: 'assistant', requestId: `req_r9_${sid.slice(0, 8)}_${n}`, message: { id, type: 'message', role: 'assistant', model, content: [b], stop_reason: null, usage } });
      chars += b.type === 'thinking' ? b.thinking.length : b.type === 'text' ? b.text.length : JSON.stringify(b.input).length + b.name.length;
      ctx.push({ u: parent, label: 'replies', txt: 0.27 * chars + 5, imgs: [] });
      chars = 0;
    }
    calls.push({ T, out: usage.output_tokens, model });
  };
  for (const st of steps) {
    if (st.k === 'prompt') {
      const s = words(st.chars, r, 'prose');
      const blocks = (st.imgs || []).map(block);
      let pdf = 0;
      if (st.pdf) {
        blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfFile(st.pdf.pages) } });
        pdf = st.pdf.pages * st.pdf.perPage;
      }
      env({ type: 'user', message: { role: 'user', content: blocks.length ? [...blocks, { type: 'text', text: s }] : s } });
      ctx.push({ u: parent, label: 'prompts', txt: 0.23 * s.length + 6, imgs: st.imgs || [], fixedTok: pdf });
      env({ type: 'attachment', attachment: { type: 'date', content: words(90, r, 'prose') } });
      ctx.push({ u: parent, label: 'reminders', txt: 0.25 * 90 + 4, imgs: [] });
    } else if (st.k === 'tool') {
      const id = `toolu_r9_${++tid}`;
      call([{ type: 'thinking', thinking: words(st.think ?? Math.round(120 + 400 * r()), r, 'prose'), signature: 'sig' }, { type: 'tool_use', id, name: st.name, input: st.input }]);
      const body = words(st.chars, r, st.kind || 'code');
      const content = st.imgs && st.imgs.length ? [{ type: 'text', text: body }, ...st.imgs.map(block)] : body;
      env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, toolUseResult: { type: 'text' } });
      ctx.push({ u: parent, label: st.label, txt: st.dens * body.length + 6, imgs: st.imgs || [] });
    } else if (st.k === 'end') {
      call([{ type: 'text', text: words(st.chars || 300, r, 'prose') }]);
      out.push({ type: 'last-prompt', lastPrompt: 'p', leafUuid: parent, sessionId: sid });
    } else if (st.k === 'ghost') {
      ctx.push({ u: parent, label: 'ghost', txt: st.tok, imgs: [] });
    } else if (st.k === 'model') {
      model = st.model;
      env({ type: 'system', subtype: 'local_command', content: '<command-name>/model</command-name>', level: 'info', isMeta: false });
    } else if (st.k === 'mark') {
      marks[st.name] = { u: null, at: out.length };
    } else if (st.k === 'compact') {
      let kept = [];
      if (st.keep) {
        const first = out.slice(marks[st.keep].at).find((l) => l.uuid && cl.includes(l.uuid));
        kept = cl.slice(cl.indexOf(first.uuid));
      }
      const keptSet = new Set(kept);
      const keptCtx = ctx.filter((c) => keptSet.has(c.u));
      const tail = parent;
      parent = null;
      const b = env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', logicalParentUuid: tail, compactMetadata: { trigger: 'auto', preTokens: prevT } });
      const sum = words(st.summary || 8000, r, 'prose');
      const s = env({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: sum } });
      if (kept.length) b.compactMetadata.preservedMessages = { anchorUuid: s.uuid, uuids: kept, allUuids: kept };
      cl = [b.uuid, s.uuid, ...kept];
      ctx = [{ u: s.uuid, label: 'summary', txt: 0.24 * sum.length + 6, imgs: [] }, ...keptCtx];
      parent = kept.length ? kept[kept.length - 1] : s.uuid;
    } else if (st.k === 'rewind') {
      // back to the typed prompt written after the mark
      const target = out.slice(marks[st.to].at).find((l) => l.type === 'user' && typeof l.message?.content === 'string' || (l.type === 'user' && Array.isArray(l.message?.content) && !l.message.content.some((b) => b.type === 'tool_result')));
      const at = cl.indexOf(target.uuid);
      if (at < 0) throw new Error('gen9: rewind target not in context');
      const leafAt = (() => {
        for (let i = at - 1; i >= 0; i--) if (['user', 'assistant', 'summary'].includes(kind.get(cl[i]))) return cl[i];
        return null;
      })();
      cl = cl.slice(0, at);
      const keep = new Set(cl);
      ctx = ctx.filter((c) => keep.has(c.u));
      out.push({ type: 'last-prompt', lastPrompt: 'p', leafUuid: leafAt, explicit: true, rewound: true, cutUuid: target.uuid, sessionId: sid });
      parent = cl[cl.length - 1];
    } else throw new Error(`gen9: unknown step ${st.k}`);
  }
  writeJsonl(file, out);
  return { file, truth, truthImg, calls, total: calls.reduce((a, c) => a + c.T + c.out, 0) };
}

// Tool kinds a coding session uses, with their output density (tokens/char) and size.
export function codingTool(r) {
  const u = (a, b) => a + (b - a) * r();
  const x = r();
  if (x < 0.3) {
    const f = ['src/api/orders.ts', 'src/api/cart.ts', 'src/db/models.ts', 'src/ui/Checkout.tsx', 'src/lib/tax.ts'][Math.floor(r() * 5)];
    return { k: 'tool', name: 'Read', input: { file_path: `/w/shop/${f}` }, chars: Math.round(u(1200, 18000)), dens: u(0.27, 0.33), kind: 'code', label: `Read ${f}` };
  }
  if (x < 0.5) return { k: 'tool', name: 'Bash', input: { command: 'pnpm test' }, chars: Math.round(u(2000, 12000)), dens: u(0.23, 0.29), kind: 'log', label: 'Shell: pnpm test' };
  if (x < 0.65) return { k: 'tool', name: 'Grep', input: { pattern: 'total', output_mode: 'content' }, chars: Math.round(u(300, 6000)), dens: u(0.31, 0.37), kind: 'code', label: 'Search results: Grep' };
  if (x < 0.8) return { k: 'tool', name: 'Edit', input: { file_path: '/w/shop/src/api/orders.ts', old_string: 'a', new_string: 'b' }, chars: Math.round(u(120, 600)), dens: 0.3, kind: 'code', label: 'Tool output: Edit' };
  return { k: 'tool', name: 'Bash', input: { command: 'git log --oneline -20' }, chars: Math.round(u(600, 3000)), dens: u(0.28, 0.34), kind: 'log', label: 'Shell: git log' };
}

/** Turns of a prompt and 1-6 tool calls, n tool calls in all; hook(i, r) can return extra steps before call i. */
export function coding({ seed, n, hook = () => null, turnHook = () => null }) {
  const r = rand(seed + 50);
  const steps = [];
  let i = 0, turn = 0;
  while (i < n) {
    const pre = turnHook(turn, r);
    if (pre) steps.push(...pre);
    const p = { k: 'prompt', chars: Math.round(100 + 700 * r()) };
    const extraP = pre && pre.prompt;
    steps.push(extraP ? { ...p, ...extraP } : p);
    const m = 1 + Math.floor(r() * 6);
    for (let j = 0; j < m && i < n; j++, i++) {
      const h = hook(i, r);
      if (h && h.replace) steps.push(...h.steps);
      else {
        if (h) steps.push(...h);
        steps.push(codingTool(r));
      }
    }
    steps.push({ k: 'end', chars: Math.round(200 + 400 * r()) });
    turn++;
  }
  return steps;
}

// ------------------------------------------------------------------ Codex

/** A Codex rollout; images as data URLs (known size) or as a plain path/URL (unknown). */
export function genCodex9({ home, cwd, seed = 1, n = 40, model = 'gpt-5.5', imgs = {}, compactAt = -1, imgTok }) {
  const r = rand(seed + 300);
  const id = `019c9999-0000-7000-8000-0000000000${String(seed).padStart(2, '0')}`;
  const t0 = Date.parse('2026-12-03T07:00:00Z');
  let sec = 0;
  const iso = () => new Date(t0 + (sec += 2) * 1000).toISOString();
  const L = [];
  const ev = (type, payload) => L.push({ timestamp: iso(), type, payload });
  const instr = words(10000, r, 'prose');
  ev('session_meta', { id, timestamp: iso(), cwd, originator: 'codex_cli_rs', cli_version: '0.141.0', instructions: null, base_instructions: { text: instr }, git: { branch: 'main' } });
  const fixed = 0.25 * instr.length + 2500;
  let ctx = [];
  const truth = { fixed: 0 };
  const tot = { input: 0, cached: 0, output: 0 };
  let prev = 0, sum = 0;
  for (let q = 0; q < n; q++) {
    if (q % 5 === 0) {
      ev('turn_context', { cwd, approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' }, model, effort: 'medium', summary: 'auto' });
      const t = words(Math.round(150 + 600 * r()), r, 'prose');
      const ims = imgs[q] || [];
      const content = ims.map((im) => ({ type: 'input_image', image_url: im.data === 'url' ? `https://files.example.com/shot-${q}.png` : `data:image/png;base64,${pngFile(im.w, im.h, r).toString('base64')}` }));
      ev('response_item', { type: 'message', role: 'user', content: [...content, { type: 'input_text', text: t }] });
      ctx.push({ label: 'prompts', tok: 0.24 * t.length + ims.reduce((a, im) => a + imgTok(im.w, im.h), 0) });
    }
    if (q === compactAt) {
      const msg = words(5000, r, 'prose');
      ev('compacted', { message: msg, replacement_history: [] });
      ctx = [{ label: 'summary', tok: 0.24 * msg.length }];
    }
    const T = Math.round(fixed + ctx.reduce((a, c) => a + c.tok, 0));
    truth.fixed += fixed;
    for (const c of ctx) truth[c.label] = (truth[c.label] || 0) + c.tok;
    const rs = words(Math.round(150 + 300 * r()), r, 'prose');
    ev('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: rs }], content: null, encrypted_content: 'gAAAA' + 'q'.repeat(400) });
    const cmd = q % 2 ? 'pytest -q' : `cat app/mod${q % 4}.py`;
    const args = JSON.stringify({ cmd, workdir: cwd });
    ev('response_item', { type: 'function_call', name: 'exec_command', arguments: args, call_id: `k${q}` });
    const last = { input: T, cached: Math.min(prev, T), output: Math.round(120 + 300 * r()) };
    prev = T;
    tot.input += last.input;
    tot.cached += last.cached;
    tot.output += last.output;
    sum += T + last.output;
    ev('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: tot.input, cached_input_tokens: tot.cached, output_tokens: tot.output, reasoning_output_tokens: 0, total_tokens: tot.input + tot.output }, last_token_usage: { input_tokens: last.input, cached_input_tokens: last.cached, output_tokens: last.output, reasoning_output_tokens: 0, total_tokens: last.input + last.output }, model_context_window: 272000 }, rate_limits: null });
    ctx.push({ label: 'replies', tok: 0.27 * (rs.length + args.length) + 8 });
    const o = words(Math.round(1200 + 6000 * r()), r, q % 2 ? 'log' : 'code');
    ev('response_item', { type: 'function_call_output', call_id: `k${q}`, output: o });
    ctx.push({ label: q % 2 ? 'Shell: pytest -q' : `Read app/mod${q % 4}.py`, tok: (q % 2 ? 0.25 : 0.3) * o.length });
  }
  const file = join(home, '.codex', 'sessions', '2026', '12', '03', `rollout-2026-12-03T07-00-00-${id}.jsonl`);
  writeJsonl(file, L);
  return { file, truth, total: sum };
}
