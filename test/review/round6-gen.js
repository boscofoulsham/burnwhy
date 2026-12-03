// Independent review, round 6: a Claude Code session generator that tracks the true context line by
// line, so compactions that keep messages can be stacked (a second compaction keeping messages the
// first one kept), rewinds can land inside a kept tail, and kept messages can carry PDFs.
// Written from the shipped Claude Code 2.1.335 bundle (read with `strings`):
//   - auto / "Summarize up to here" compaction: context = boundary, summary, kept rows; the boundary
//     lists the kept rows in compactMetadata.preservedMessages {anchorUuid: summary, uuids, allUuids}
//     (gjr); "Summarize from here": boundary, kept rows, summary (Toa), anchor = the boundary
//   - kept rows are not written again after the boundary
//   - /rewind persists {type:"last-prompt", leafUuid: persistAnchor, explicit:true, rewound:true,
//     cutUuid} (c$t, rgn); persistAnchor is the last user/assistant row before the cut (Jgt)
//   - a /rewind whose cut part holds a compaction (Tq): the marker is written first (bq); in cloud
//     sessions only (iC() = CLAUDE_CODE_REMOTE) a new boundary (manual, preTokens 0, durationMs 0)
//     follows, keeping the rows after the last boundary still in context (anchor = itself), then the
//     same marker again
// Every request's input is the true size of what is in context. Not a test file itself.
import { join } from 'node:path';
import { encodeProjectDir } from '../../src/claude.js';
import { writeJsonl } from './helpers.js';
import { words } from './round4-gen.js';

export function gen6({ home, cwd, sid = '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', steps, model = 'claude-sonnet-4-6' }) {
  const dir = join(home, '.claude', 'projects', encodeProjectDir(cwd));
  const file = join(dir, `${sid}.jsonl`);
  const L = [];
  let t = Date.parse('2026-12-02T10:00:00Z');
  let parent = null;
  let un = 0;
  const ts = () => new Date((t += 3000)).toISOString();
  const newId = () => `${sid.slice(0, 8)}-${String(++un).padStart(4, '0')}-4000-8000-000000000000`;
  const lines = []; // uuids in file order
  const kind = new Map(); // uuid -> user | assistant | attachment | system | boundary | summary
  let ctxL = []; // uuids in context, in context order
  let carry = []; // what is in context: {label, tok, u} (u = the line it came with)
  const env = (o, extra = {}) => {
    const uuid = newId();
    const line = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.335', gitBranch: 'main', uuid, timestamp: ts(), ...o, ...extra };
    parent = uuid;
    L.push(line);
    lines.push(uuid);
    ctxL.push(uuid);
    kind.set(uuid, o.subtype === 'compact_boundary' ? 'boundary' : o.isCompactSummary ? 'summary' : o.type);
    return line;
  };
  const sys = words(11000, 'sys');
  const tools = [];
  for (let i = 0; i < 40; i++) tools.push({ name: `Tool${i}`, description: words(700, 'd' + i), input_schema: { type: 'object', properties: { a: { type: 'string', description: words(180, 'p') } } } });
  const fixedTrue = 0.27 * sys.length + 0.31 * tools.reduce((n, x) => n + JSON.stringify(x).length, 0) + 300;
  L.push({ type: 'permission-mode', permissionMode: 'default', sessionId: sid });
  L.push({ type: 'api-request-shape', sessionId: sid, shapeHash: 'c'.repeat(64), timestamp: ts(), version: '2.1.335', shape: { system: [{ type: 'text', text: sys }], tools } });
  const truth = {};
  const marks = {};
  const calls = [];
  let prev = 0;
  let n = 0;
  const add = (label, tok) => carry.push({ label, tok, u: lines[lines.length - 1] });
  const size = () => fixedTrue + carry.reduce((a, c) => a + c.tok, 0);
  const call = (blocks) => {
    const T = Math.round(size());
    for (const c of carry) truth[c.label] = (truth[c.label] || 0) + c.tok;
    truth.fixed = (truth.fixed || 0) + fixedTrue;
    const read = Math.max(0, Math.min(prev, T - 3));
    const write = Math.max(0, T - read - 3);
    const out = 120 + 40 * blocks.length;
    const usage = { input_tokens: 3, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: out, cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } };
    L.push({ type: 'api-request', sessionId: sid, timestamp: ts(), version: '2.1.335', querySource: 'repl_main_thread', shapeHash: 'c'.repeat(64), params: { model, max_tokens: 32000 } });
    const id = `msg_01R6${String(++n).padStart(6, '0')}`;
    for (const b of blocks) env({ type: 'assistant', requestId: `req_011R6${n}`, message: { id, type: 'message', role: 'assistant', model, content: [b], stop_reason: null, usage } });
    calls.push({ T, out });
    prev = T;
    add('replies', blocks.reduce((a, b) => a + 0.3 * JSON.stringify(b).length, 0) + 10);
  };
  const endTurn = () => L.push({ type: 'last-prompt', lastPrompt: 'p', leafUuid: parent, sessionId: sid });
  const attach = (type, chars) => {
    env({ type: 'attachment', attachment: { type, content: words(chars, type) } });
    add('reminders', 0.26 * chars);
  };
  const prompt = (chars) => {
    const s = words(chars, 'p');
    env({ type: 'user', message: { role: 'user', content: s } });
    add('prompts', 0.25 * s.length + 8);
    attach('date', 120);
  };
  const tool = (st) => {
    const tid = `toolu_01R6${n + 1}x`;
    call([{ type: 'thinking', thinking: words(300, 'th'), signature: 'sig' }, { type: 'tool_use', id: tid, name: st.name, input: st.input }]);
    const body = words(st.chars, st.label);
    env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: body }] }, toolUseResult: { stdout: 'x', stderr: '' } });
    add(st.label, (st.dens ?? 0.27) * body.length + 8);
  };
  // persistAnchor (Jgt): the last user/assistant row of a context
  const leafOf = (cl) => {
    for (let i = cl.length - 1; i >= 0; i--) if (['user', 'assistant', 'summary'].includes(kind.get(cl[i]))) return cl[i];
    return null;
  };
  const marker = (leaf, cut, st) => L.push({ type: 'last-prompt', lastPrompt: 'p', leafUuid: leaf, explicit: true, rewound: true, ...(st.marker === 'noCut' ? {} : { cutUuid: cut }), sessionId: sid });
  const listMods = (uuids, st) => {
    let u = [...uuids];
    if (st.drop) u.splice(st.drop.at, st.drop.n || 1); // a partial list
    if (st.missing) u.splice(1, 0, 'ffffffff-0000-4000-8000-00000000dead'); // a row not in the file
    if (st.empty) u = [];
    return u;
  };
  for (const st of steps) {
    if (st.k === 'prompt') prompt(st.chars);
    else if (st.k === 'tool') tool(st);
    else if (st.k === 'mark') marks[st.name] = { line: lines.length, ctxL: [...ctxL], carry: [...carry], parent };
    else if (st.k === 'pdf') {
      const docs = [];
      for (let i = 0; i < (st.count || 1); i++) docs.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjcK' } });
      env({ type: 'user', message: { role: 'user', content: [...docs, { type: 'text', text: 'the spec is attached' }] } });
      add('prompts', 0.25 * 20 + 8);
      add('PDF', st.pages * 2000 * (st.count || 1));
    } else if (st.k === 'ghost') add('ghost', st.tok);
    else if (st.k === 'attach') attach(st.type || 'thinking_stripped', st.chars || 200);
    else if (st.k === 'syscmd') env({ type: 'system', subtype: 'local_command', content: `<command-name>/${st.name}</command-name>`, level: 'info', isMeta: false });
    else if (st.k === 'end') {
      call([{ type: 'text', text: words(400, 'done') }]);
      endTurn();
    } else if (st.k === 'compact') {
      const before = [...ctxL];
      const beforeCarry = [...carry];
      let kept = [];
      if (st.keep) kept = before.slice(before.indexOf(lines[marks[st.keep].line]));
      if (st.from) kept = before.slice(0, before.indexOf(lines[marks[st.from].line]));
      if (kept.includes(undefined) || (st.keep && before.indexOf(lines[marks[st.keep].line]) < 0)) throw new Error('gen6: keep mark is not in context');
      const keptSet = new Set(kept);
      const keptCarry = beforeCarry.filter((c) => keptSet.has(c.u));
      const tail = parent;
      parent = null;
      const b = env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', logicalParentUuid: tail, compactMetadata: { trigger: st.trigger || (st.from ? 'manual' : 'auto'), preTokens: Math.round(size()) } });
      if (st.from && kept.length) parent = kept[kept.length - 1];
      const sum = words(st.summary || 9000, 'summary');
      const s = env({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: sum } });
      const sumEntry = { label: 'summary', tok: 0.26 * sum.length + 8, u: s.uuid };
      if (kept.length && !st.noMeta) {
        const anchor = st.from ? b.uuid : s.uuid;
        const uuids = listMods(kept, st);
        if (!st.segmentOnly) b.compactMetadata.preservedMessages = { anchorUuid: anchor, uuids, allUuids: kept };
        if (st.segmentOnly || st.both) b.compactMetadata.preservedSegment = { headUuid: kept[0], anchorUuid: anchor, tailUuid: kept[kept.length - 1] };
      }
      ctxL = st.from ? [b.uuid, ...kept, s.uuid] : [b.uuid, s.uuid, ...kept];
      carry = st.from ? [...keptCarry, sumEntry] : [sumEntry, ...keptCarry];
      parent = st.from || !kept.length ? s.uuid : kept[kept.length - 1];
    } else if (st.k === 'rewind') {
      // /rewind "Restore conversation" to the row written right after the mark
      const m = marks[st.to];
      const target = lines[m.line];
      const at = ctxL.indexOf(target);
      if (at >= 0) {
        ctxL = ctxL.slice(0, at);
        const keep = new Set(ctxL);
        carry = carry.filter((c) => keep.has(c.u));
        if (st.marker !== false) marker(leafOf(ctxL), target, st);
        parent = ctxL[ctxL.length - 1];
      } else {
        // the cut part holds a compaction: the context is the one at the mark again
        const leaf = leafOf(m.ctxL);
        if (st.marker !== false) marker(leaf, target, st);
        ctxL = [...m.ctxL];
        carry = [...m.carry];
        parent = m.parent;
        if (st.cloud) {
          let lb = -1;
          for (let i = ctxL.length - 1; i >= 0; i--) if (kind.get(ctxL[i]) === 'boundary') { lb = i; break; }
          const kept = ctxL.slice(lb + 1);
          parent = null;
          const D = env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', logicalParentUuid: m.parent, compactMetadata: { trigger: 'manual', preTokens: 0, durationMs: 0 } });
          D.compactMetadata.preservedMessages = { anchorUuid: D.uuid, uuids: kept, allUuids: kept };
          ctxL = [D.uuid, ...kept];
          if (st.cloud === 'twice' && st.marker !== false) marker(leaf, target, st);
          parent = m.parent;
        }
      }
      if (st.attachAfter) attach('thinking_stripped', 200);
    } else throw new Error(`gen6: unknown step ${st.k}`);
  }
  writeJsonl(file, L);
  return { file, truth, calls, total: calls.reduce((a, c) => a + c.T + c.out, 0), lines: L };
}
