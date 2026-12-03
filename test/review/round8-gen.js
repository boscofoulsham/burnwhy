// Independent review, round 8: a generator written from scratch (it shares no code with the earlier
// review generators), for sessions with REAL image data. Not a test file itself.
//
// What it does differently from round7-gen.js, which the builder's image tests are built on:
//   - images are valid files (PNG with a real zlib stream and CRCs, a baseline JPEG with EXIF,
//     DQT, SOF0, DHT and SOS segments, a lossy WebP), at the pixel sizes real tools produce;
//   - a tool result can hold an image AND a dense block of page text (Claude in Chrome style:
//     screenshot plus the page's text), or several images of different sizes;
//   - an image's data can be missing (a file path where the base64 should be);
//   - PDFs are real multi-page PDF files, priced per page (page image + extracted text);
//   - the truth of each image comes from a re-implementation of Anthropic's published Python
//     reference (vision-coordinates, "Resize your image before uploading"), not from src/images.js.
// The true context of every request is tracked exactly, and the generator's truth is keyed by the
// cause label burnwhy gives the same content (or a group: fixed, replies, prompts, reminders,
// summary).
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import { encodeProjectDir } from '../../src/claude.js';
import { writeJsonl } from './helpers.js';

export function prng(seed) {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

const VOCAB = 'the a order user id total price amount status error test pass fail const let return function async await import export from if else for while true false null undefined string number object array map filter reduce push pop key value json api route db query select insert update delete where join index schema migrate token cache request response header body config env path file line col'.split(' ');
/** Text of exactly n characters, made of words. */
export function text(n, r) {
  let s = '';
  while (s.length < n) s += VOCAB[Math.floor(r() * VOCAB.length)] + (r() < 0.12 ? '\n' : ' ');
  return s.slice(0, n);
}

// ------------------------------------------------------------------ real image files

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
/** A valid w x h RGB PNG (flat rows with a little noise, as screenshots compress). */
export function pngFile(w, h, r = Math.random) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + w * 3, 0xf0);
  row[0] = 0;
  const raw = Buffer.alloc(row.length * h);
  for (let y = 0; y < h; y++) {
    row.copy(raw, y * row.length);
    if (y % 37 === 0) for (let x = 0; x < Math.min(w, 64); x++) raw[y * row.length + 1 + x * 3] = Math.floor(r() * 256);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** A baseline JPEG's segments (SOI, APP0, APP1 EXIF with orientation, DQT, SOF0, DHT, SOS, scan, EOI). */
export function jpegFile(w, h, { exifBytes = 2000, orientation = 1, scanBytes = 40000 } = {}) {
  const seg = (m, body) => {
    const b = Buffer.alloc(4);
    b[0] = 0xff;
    b[1] = m;
    b.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([b, body]);
  };
  const app0 = seg(0xe0, Buffer.from([...Buffer.from('JFIF\0'), 1, 1, 0, 0, 72, 0, 72, 0, 0]));
  const exif = Buffer.alloc(exifBytes, 0x11);
  Buffer.from('Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01', 'latin1').copy(exif, 0);
  exif[24] = 0;
  exif[25] = orientation;
  const app1 = seg(0xe1, exif);
  const dqt = seg(0xdb, Buffer.alloc(65, 1));
  const sofb = Buffer.alloc(15);
  sofb[0] = 8;
  sofb.writeUInt16BE(h, 1);
  sofb.writeUInt16BE(w, 3);
  sofb[5] = 3;
  for (let c = 0; c < 3; c++) sofb.set([c + 1, c ? 0x11 : 0x22, c ? 1 : 0], 6 + c * 3);
  const sof = seg(0xc0, sofb);
  const dht = seg(0xc4, Buffer.alloc(29, 0));
  const sos = seg(0xda, Buffer.from([3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]));
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, app1, dqt, sof, dht, sos, Buffer.alloc(scanBytes, 0x55), Buffer.from([0xff, 0xd9])]);
}
/** A lossy (VP8) WebP's header and a body. */
export function webpFile(w, h, bodyBytes = 20000) {
  const vp8 = Buffer.alloc(10 + bodyBytes);
  vp8.set([0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a], 0);
  vp8.writeUInt16LE(w, 6);
  vp8.writeUInt16LE(h, 8);
  const hd = Buffer.alloc(8);
  hd.write('VP8 ', 0, 'latin1');
  hd.writeUInt32LE(vp8.length, 4);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(4 + hd.length + vp8.length, 4);
  riff.write('WEBP', 8, 'latin1');
  return Buffer.concat([riff, hd, vp8]);
}
/** A real PDF with n pages (each with a line of text), as base64. */
export function pdfFile(n) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${Array.from({ length: n }, (_, i) => `${3 + 2 * i} 0 R`).join(' ')}] /Count ${n} >>`];
  for (let i = 0; i < n; i++) {
    const s = `BT /F1 12 Tf 72 720 Td (Page ${i + 1}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + 2 * i} 0 R >>`);
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  }
  let out = '%PDF-1.7\n';
  const off = [];
  objs.forEach((o, i) => {
    off.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, 'latin1').toString('base64');
}

// ------------------------------------------------------------------ true token costs

/** Anthropic's reference resize (vision-coordinates page), ported line by line from its Python. */
function refResized(width, height, maxEdge, maxTok) {
  const cnt = (w, h) => Math.ceil(w / 28) * Math.ceil(h / 28);
  const fits = (w, h) => Math.ceil(w / 28) * 28 <= maxEdge && Math.ceil(h / 28) * 28 <= maxEdge && cnt(w, h) <= maxTok;
  if (fits(width, height)) return [width, height];
  if (height > width) {
    const [rh, rw] = refResized(height, width, maxEdge, maxTok);
    return [rw, rh];
  }
  const ar = width / height;
  let lo = 1, hi = width;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid, Math.max(Math.round(mid / ar), 1))) lo = mid;
    else hi = mid;
  }
  return [lo, Math.max(Math.round(lo / ar), 1)];
}
export function trueImageTokens(w, h, model) {
  const high = /opus-4-([7-9])|opus-5|sonnet-5|mythos/.test(model);
  const [a, b] = high ? refResized(w, h, 2576, 4784) : refResized(w, h, 1568, 1568);
  return Math.ceil(a / 28) * Math.ceil(b / 28);
}
const newTok = (model) => /opus-4-([7-9])|opus-5|sonnet-5|mythos/.test(model);

// ------------------------------------------------------------------ the transcript

/**
 * Steps:
 *   {k:'prompt', chars, imgs:[img], pdf:{pages, perPage}}
 *   {k:'tool', name, input, label, chars, dens, imgs:[img]}   images after the text in the result
 *   {k:'end'}  {k:'compact', summary}  {k:'model', model}
 * img: {w, h, fmt: 'png'|'jpeg'|'webp', missing?: true}  (missing: a file path in place of the data)
 */
export function gen8({ home, cwd, seed = 1, steps, model: model0 = 'claude-sonnet-4-6', sid = '8c8c8c8c-1111-4222-8333-944445555666' }) {
  const r = prng(seed + 1000);
  const file = join(home, '.claude', 'projects', encodeProjectDir(cwd), `${sid}.jsonl`);
  const out = [];
  let model = model0;
  let clock = Date.parse('2026-12-03T09:00:00Z');
  const ts = () => new Date((clock += 2500)).toISOString();
  let parent = null, uid = 0;
  const env = (o) => {
    const uuid = `${sid.slice(0, 8)}-${String(++uid).padStart(4, '0')}-4abc-8def-${String(uid).padStart(12, '0')}`;
    const line = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.335', gitBranch: 'main', uuid, timestamp: ts(), ...o };
    parent = uuid;
    out.push(line);
    return line;
  };
  // fixed part: a system prompt, 24 tools, and 600 tokens the transcript does not show
  const sys = text(14000, r);
  const tools = Array.from({ length: 24 }, (_, i) => ({ name: `T${i}`, description: text(700, r), input_schema: { type: 'object', properties: { q: { type: 'string', description: text(150, r) } } } }));
  const fixedTxt = 0.26 * sys.length + 0.33 * tools.reduce((a, t) => a + JSON.stringify(t).length, 0) + 600;
  out.push({ type: 'api-request-shape', sessionId: sid, shapeHash: 'e'.repeat(64), timestamp: ts(), version: '2.1.335', shape: { system: [{ type: 'text', text: sys }], tools } });
  const truth = {};
  const truthImg = {}; // per label: the image part
  let ctx = []; // {label, txt, img}
  let prevT = 0;
  const calls = [];
  let n = 0, tid = 0;
  const imgBlock = (im) => {
    if (im.missing) return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: `/tmp/claude-chrome-shot-${++tid}.png` } };
    const buf = im.fmt === 'jpeg' ? jpegFile(im.w, im.h, { orientation: im.orientation || 1 }) : im.fmt === 'webp' ? webpFile(im.w, im.h) : pngFile(im.w, im.h, r);
    return { type: 'image', source: { type: 'base64', media_type: `image/${im.fmt || 'png'}`, data: buf.toString('base64') } };
  };
  const call = (blocks) => {
    const m = newTok(model) ? 1.3 : 1;
    let T = fixedTxt * m;
    for (const c of ctx) T += c.txt * m + c.img;
    T = Math.round(T);
    truth.fixed = (truth.fixed || 0) + fixedTxt * m;
    for (const c of ctx) {
      truth[c.label] = (truth[c.label] || 0) + c.txt * m + c.img;
      truthImg[c.label] = (truthImg[c.label] || 0) + c.img;
    }
    const read = Math.min(prevT, T - 5);
    const write = T - read - 5;
    prevT = T;
    const usage = { input_tokens: 5, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: 200 + 50 * blocks.length, cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } };
    out.push({ type: 'api-request', sessionId: sid, timestamp: ts(), version: '2.1.335', querySource: 'repl_main_thread', shapeHash: 'e'.repeat(64), params: { model, max_tokens: 32000 } });
    const id = `msg_r8_${sid.slice(0, 6)}_${String(++n).padStart(5, '0')}`;
    let rep = 0;
    for (const b of blocks) {
      env({ type: 'assistant', requestId: `req_r8_${n}`, message: { id, type: 'message', role: 'assistant', model, content: [b], stop_reason: null, usage } });
      rep += b.type === 'thinking' ? b.thinking.length : b.type === 'text' ? b.text.length : JSON.stringify(b.input).length + b.name.length;
    }
    calls.push({ T, out: usage.output_tokens, model });
    ctx.push({ label: 'replies', txt: 0.27 * rep + 6 * blocks.length, img: 0 });
  };
  const addCtx = (label, txt, imgs) => {
    let img = 0;
    for (const im of imgs || []) img += im.tok ?? trueImageTokens(im.w, im.h, model);
    ctx.push({ label, txt, img });
  };
  for (const st of steps) {
    if (st.k === 'prompt') {
      const s = text(st.chars, r);
      const blocks = (st.imgs || []).map(imgBlock);
      let pdfTok = 0;
      if (st.pdf) {
        blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfFile(st.pdf.pages) } });
        pdfTok = st.pdf.pages * st.pdf.perPage;
      }
      env({ type: 'user', message: { role: 'user', content: blocks.length ? [...blocks, { type: 'text', text: s }] : s } });
      // the prompt's images are priced on the model of the requests that carry them; for a fixed
      // model per stretch that is the current one (sessions with a switch keep track below)
      addCtx('prompts', (st.dens || 0.25) * s.length + 6, st.imgs);
      if (pdfTok) ctx[ctx.length - 1].img += pdfTok;
      ctx[ctx.length - 1].imgs = st.imgs;
      env({ type: 'attachment', attachment: { type: 'date', content: text(100, r) } });
      ctx.push({ label: 'reminders', txt: 0.26 * 100 + 4, img: 0 });
    } else if (st.k === 'tool') {
      const id = `toolu_r8_${++tid}`;
      call([{ type: 'thinking', thinking: text(st.think ?? Math.round(150 + 500 * r()), r), signature: 'sig' }, { type: 'tool_use', id, name: st.name, input: st.input }]);
      const body = text(st.chars, r);
      const content = st.imgs && st.imgs.length ? [{ type: 'text', text: body }, ...st.imgs.map(imgBlock)] : body;
      env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, toolUseResult: { type: 'text' } });
      addCtx(st.label, st.dens * body.length + 6, st.imgs);
      ctx[ctx.length - 1].imgs = st.imgs;
    } else if (st.k === 'end') {
      call([{ type: 'text', text: text(st.chars || 400, r) }]);
      out.push({ type: 'last-prompt', lastPrompt: 'p', leafUuid: parent, sessionId: sid });
    } else if (st.k === 'model') {
      model = st.model;
      env({ type: 'system', subtype: 'local_command', content: '<command-name>/model</command-name>', level: 'info', isMeta: false });
      // images in context are re-priced on the new model's tier
      for (const c of ctx) if (c.imgs) c.img = c.imgs.reduce((a, im) => a + (im.tok ?? trueImageTokens(im.w, im.h, model)), 0);
    } else if (st.k === 'compact') {
      const tail = parent;
      parent = null;
      env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', logicalParentUuid: tail, compactMetadata: { trigger: 'auto', preTokens: prevT } });
      const sum = text(st.summary || 8000, r);
      env({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: sum } });
      ctx = [{ label: 'summary', txt: 0.25 * sum.length + 6, img: 0 }];
    } else throw new Error(`gen8: unknown step ${st.k}`);
  }
  writeJsonl(file, out);
  return { file, truth, truthImg, calls, total: calls.reduce((a, c) => a + c.T + c.out, 0) };
}

// ------------------------------------------------------------------ Codex

/** A Codex rollout with real PNG screenshots as data URLs; images priced with OpenAI's patch rule. */
export function genCodex8({ home, cwd, seed = 1, responses = 50, model = 'gpt-5.5', shots = {}, compactAt = -1, imgTok }) {
  const r = prng(seed + 77);
  const id = '019b8888-0000-7000-8000-00000000000' + (seed % 10);
  const base = Date.parse('2026-12-03T08:00:00Z');
  const iso = (s) => new Date(base + s * 1000).toISOString();
  const L = [];
  let sec = 0;
  const cx = (type, payload) => L.push({ timestamp: iso(sec), type, payload });
  const instr = text(12000, r);
  cx('session_meta', { id, timestamp: iso(0), cwd, originator: 'codex_cli_rs', cli_version: '0.140.0', instructions: null, base_instructions: { text: instr }, git: { branch: 'main' } });
  const fixed = 0.25 * instr.length;
  let ctx = [];
  const truth = { fixed: 0 };
  const tot = { input: 0, cached: 0, output: 0 };
  let prev = 0, sum = 0;
  for (let q = 0; q < responses; q++) {
    sec += 3;
    if (q % 4 === 0) {
      cx('turn_context', { cwd, approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' }, model, effort: 'medium', summary: 'auto' });
      const t = text(Math.round(200 + 700 * r()), r);
      const ims = shots[q] || [];
      cx('response_item', { type: 'message', role: 'user', content: [...ims.map(([w, h]) => ({ type: 'input_image', image_url: `data:image/png;base64,${pngFile(w, h, r).toString('base64')}` })), { type: 'input_text', text: t }] });
      ctx.push({ label: 'prompts', tok: 0.25 * t.length + ims.reduce((a, [w, h]) => a + imgTok(w, h), 0) });
    }
    if (q === compactAt) {
      const msg = text(6000, r);
      cx('compacted', { message: msg, replacement_history: [] });
      ctx = [{ label: 'summary', tok: 0.25 * msg.length }];
    }
    const T = Math.round(fixed + ctx.reduce((a, c) => a + c.tok, 0));
    truth.fixed += fixed;
    for (const c of ctx) truth[c.label] = (truth[c.label] || 0) + c.tok;
    const rs = text(Math.round(200 + 400 * r()), r);
    cx('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: rs }], content: null, encrypted_content: 'gAAAA' + 'z'.repeat(600) });
    const cmd = q % 3 === 0 ? 'cargo test' : `sed -n 1,200p src/lib${q % 5}.rs`;
    const args = JSON.stringify({ cmd, workdir: cwd });
    cx('response_item', { type: 'function_call', name: 'exec_command', arguments: args, call_id: `c${q}` });
    const last = { input: T, cached: Math.min(prev, T), output: Math.round(150 + 400 * r()) };
    prev = T;
    tot.input += last.input;
    tot.cached += last.cached;
    tot.output += last.output;
    sum += T + last.output;
    cx('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: tot.input, cached_input_tokens: tot.cached, output_tokens: tot.output, reasoning_output_tokens: 0, total_tokens: tot.input + tot.output }, last_token_usage: { input_tokens: last.input, cached_input_tokens: last.cached, output_tokens: last.output, reasoning_output_tokens: 0, total_tokens: last.input + last.output }, model_context_window: 272000 }, rate_limits: null });
    ctx.push({ label: 'replies', tok: 0.27 * (rs.length + args.length) + 10 });
    sec += 2;
    const o = text(Math.round(q % 3 === 0 ? 2000 + 8000 * r() : 1500 + 6000 * r()), r);
    cx('response_item', { type: 'function_call_output', call_id: `c${q}`, output: o });
    ctx.push({ label: q % 3 === 0 ? 'Shell: cargo test' : `Read src/lib${q % 5}.rs`, tok: (q % 3 === 0 ? 0.27 : 0.3 + 0.04 * r()) * o.length });
  }
  const file = join(home, '.codex', 'sessions', '2026', '12', '03', `rollout-2026-12-03T08-00-00-${id}.jsonl`);
  writeJsonl(file, L);
  return { file, truth, total: sum };
}
