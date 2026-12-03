// Independent review, round 5: a Claude Code session generator for rewinds and compactions, in the
// line order Claude Code 2.1.33x writes (checked against a local 2.1.333 transcript and the shipped
// 2.1.335 bundle):
//   - a typed prompt is written first, then its attachments chained below it, then the response
//   - after each turn a {type:"last-prompt", leafUuid} line (no uuid of its own)
//   - /rewind persists {type:"last-prompt", leafUuid, explicit:true, rewound:true, cutUuid} at once,
//     and the next prompt's parentUuid is the last message kept
//   - compaction can keep a recent tail: compact_boundary.compactMetadata.preservedMessages
//     {anchorUuid, uuids, allUuids} and preservedSegment {headUuid, anchorUuid, tailUuid}; the kept
//     messages are NOT written again, they are referenced by uuid from before the boundary
// Every step keeps the true token count of what is in context, so tests can compare with truth.
// Not a test file itself.
import { join } from 'node:path';
import { encodeProjectDir } from '../../src/claude.js';
import { writeJsonl } from './helpers.js';
import { words } from './round4-gen.js';

export function gen5({ home, cwd, sid = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', steps, model = 'claude-sonnet-4-6', order = 'after' }) {
  const dir = join(home, '.claude', 'projects', encodeProjectDir(cwd));
  const file = join(dir, `${sid}.jsonl`);
  const L = [];
  let t = Date.parse('2026-12-01T10:00:00Z');
  let parent = null;
  let un = 0;
  const ts = () => new Date((t += 3000)).toISOString();
  const newId = () => `${sid.slice(0, 8)}-${String(++un).padStart(4, '0')}-4000-8000-000000000000`;
  const lines = []; // uuids of conversation lines in order, with their carry entries
  const env = (o, extra = {}) => {
    const uuid = newId();
    const line = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.335', gitBranch: 'main', uuid, timestamp: ts(), ...o, ...extra };
    parent = uuid;
    L.push(line);
    lines.push(uuid);
    return line;
  };
  const sys = words(11000, 'sys');
  const tools = [];
  for (let i = 0; i < 40; i++) tools.push({ name: `Tool${i}`, description: words(700, 'd' + i), input_schema: { type: 'object', properties: { a: { type: 'string', description: words(180, 'p') } } } });
  const fixedTrue = 0.27 * sys.length + 0.31 * tools.reduce((n, x) => n + JSON.stringify(x).length, 0) + 300;
  L.push({ type: 'permission-mode', permissionMode: 'default', sessionId: sid });
  L.push({ type: 'api-request-shape', sessionId: sid, shapeHash: 'b'.repeat(64), timestamp: ts(), version: '2.1.335', shape: { system: [{ type: 'text', text: sys }], tools } });
  let ctx = fixedTrue;
  const truth = {};
  // carry: what is in context, each entry {label, tok, line} (line = index into lines[])
  const carry = [];
  const marks = {};
  const calls = [];
  let prev = 0;
  let n = 0;
  let lastPrompt = null;
  let sideTotal = 0;
  const add = (label, tok) => {
    ctx += tok;
    carry.push({ label, tok, line: lines.length - 1 });
  };
  const call = (blocks) => {
    const T = Math.round(ctx);
    for (const c of carry) truth[c.label] = (truth[c.label] || 0) + c.tok;
    truth.fixed = (truth.fixed || 0) + fixedTrue;
    const read = Math.max(0, Math.min(prev, T - 3));
    const write = Math.max(0, T - read - 3);
    const out = 120 + 40 * blocks.length;
    const usage = { input_tokens: 3, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: out, cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } };
    L.push({ type: 'api-request', sessionId: sid, timestamp: ts(), version: '2.1.335', querySource: 'repl_main_thread', shapeHash: 'b'.repeat(64), params: { model, max_tokens: 32000 } });
    const id = `msg_01R5${String(++n).padStart(6, '0')}`;
    for (const b of blocks) env({ type: 'assistant', requestId: `req_011R5${n}`, message: { id, type: 'message', role: 'assistant', model, content: [b], stop_reason: null, usage } });
    calls.push({ T, out });
    prev = T;
    add('replies', blocks.reduce((a, b) => a + 0.3 * JSON.stringify(b).length, 0) + 10);
  };
  const endTurn = () => L.push({ type: 'last-prompt', lastPrompt: lastPrompt || '', leafUuid: parent, sessionId: sid });
  const attach = (type, chars) => {
    env({ type: 'attachment', attachment: { type, content: words(chars, type) } });
    add('reminders', 0.26 * chars);
  };
  const prompt = (chars) => {
    const s = words(chars, 'p');
    lastPrompt = s.slice(0, 40);
    if (order === 'before') attach('todo_reminder', 400);
    env({ type: 'user', message: { role: 'user', content: s } });
    add('prompts', 0.25 * s.length + 8);
    if (order === 'after') attach('date', 120);
  };
  const tool = (st) => {
    const tid = `toolu_01R5${n + 1}x`;
    call([{ type: 'thinking', thinking: words(300, 'th'), signature: 'sig' }, { type: 'tool_use', id: tid, name: st.name, input: st.input }]);
    const body = words(st.chars, st.label);
    env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: body }] }, toolUseResult: { stdout: 'x', stderr: '' } });
    add(st.label, (st.dens ?? 0.27) * body.length + 8);
  };
  const snapshot = () => ({ ctx, carry: [...carry], parent, line: lines.length });
  for (const st of steps) {
    if (st.k === 'prompt') prompt(st.chars);
    else if (st.k === 'tool') tool(st);
    else if (st.k === 'mark') marks[st.name] = snapshot();
    else if (st.k === 'rewind') {
      // /rewind "Restore conversation" to the prompt written right after the mark
      const m = marks[st.name];
      if (st.persist !== false) L.push({ type: 'last-prompt', leafUuid: st.bogus ? 'unknown-leaf' : m.parent, explicit: true, rewound: true, cutUuid: st.bogus ? 'unknown-cut' : st.noCut ? undefined : lines[m.line], sessionId: sid });
      if (st.inKept) {
        // (builder) the rewound-to message is in a tail a later compaction kept: the context is cut
        // at that message (summary and the kept messages before it stay)
        const at = carry.findIndex((c) => c.line >= m.line && c.label !== 'summary');
        carry.length = at;
        ctx = fixedTrue + carry.reduce((a, c) => a + c.tok, 0);
      } else {
        ctx = m.ctx;
        carry.length = 0;
        carry.push(...m.carry);
      }
      parent = m.parent;
      if (st.aboveCompaction) {
        // the abandoned part held a compaction: 2.1.335 writes a new compact_boundary (trigger manual,
        // preTokens 0) that preserves the kept messages by uuid (Tq / fT in the bundle)
        const kept = lines.slice(0, m.line);
        const tail = parent;
        parent = null;
        const b = env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', logicalParentUuid: tail, compactMetadata: { trigger: 'manual', preTokens: 0, durationMs: 0 } });
        b.compactMetadata.preservedSegment = { headUuid: kept[0], anchorUuid: b.uuid, tailUuid: kept[kept.length - 1] };
        b.compactMetadata.preservedMessages = { anchorUuid: b.uuid, uuids: kept, allUuids: kept };
        parent = tail;
      }
      // Claude Code can append attachments to the kept conversation at the rewind (thinking
      // stripped, prompt files, agent notices ...); they are written before the next prompt
      if (st.appendAttachment) attach('thinking_stripped', 200);
    } else if (st.k === 'ghost') add('ghost', st.tok);
    else if (st.k === 'slash') {
      // a local command (/context, /cost ...): caveat (isMeta), command, stdout
      env({ type: 'user', isMeta: true, message: { role: 'user', content: 'Caveat: The messages below were generated by the user while running local commands.' } });
      env({ type: 'user', message: { role: 'user', content: `<command-name>/${st.name}</command-name>\n<command-message>${st.name}</command-message>\n<command-args></command-args>` } });
      env({ type: 'user', message: { role: 'user', content: `<local-command-stdout>${words(st.out || 300, 'out')}</local-command-stdout>` } });
      add('reminders', 0.26 * (st.out || 300) + 60);
    } else if (st.k === 'syscmd') {
      // 2.1.33x records a local command as one system line in the chain
      env({ type: 'system', subtype: 'local_command', content: `<command-name>/${st.name}</command-name>\n<command-message>${st.name}</command-message>\n<command-args></command-args>`, level: 'info', isMeta: false });
    } else if (st.k === 'par') {
      // two parallel tool calls: one response, two tool_use lines, results chained through a
      // progress line (newer builds), then the two results
      const t1 = `toolu_01R5${n + 1}p`, t2 = `toolu_01R5${n + 1}q`;
      call([{ type: 'tool_use', id: t1, name: 'Bash', input: { command: 'npm test 2>&1' } }, { type: 'tool_use', id: t2, name: 'Bash', input: { command: 'npm run lint' } }]);
      const a2 = parent;
      const a1 = lines[lines.length - 2];
      env({ type: 'progress', data: { type: 'hook_progress' } }, { parentUuid: a2 });
      parent = a1;
      const b1 = words(9500, 'npm test');
      env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: t1, content: b1 }] } });
      add('npm test', 0.28 * b1.length + 8);
      const b2 = words(4000, 'lint');
      env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: t2, content: b2 }] } });
      add('lint', 0.27 * b2.length + 8);
    } else if (st.k === 'side') {
      // an old-style in-file sidechain (subagent lines in the main file, isSidechain: true), with
      // its own root prompt; its usage is a separate request outside the main context
      const keep = parent;
      parent = null;
      env({ type: 'user', isSidechain: true, agentId: 'side1', message: { role: 'user', content: words(800, 'task') } });
      const sidUsage = { input_tokens: 5000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 };
      env({ type: 'assistant', isSidechain: true, agentId: 'side1', message: { id: `msg_side${n}`, role: 'assistant', model, content: [{ type: 'text', text: 'side done' }], usage: sidUsage } });
      sideTotal += 5100;
      env({ type: 'user', isSidechain: true, agentId: 'side1', message: { role: 'user', content: words(300, 'more') } });
      parent = keep;
    } else if (st.k === 'interrupt') {
      env({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
      add('prompts', 10);
    } else if (st.k === 'resume') {
      // the process exits and the session is resumed later in the same file
      L.push({ type: 'last-prompt', leafUuid: parent, sessionId: sid });
      t += (st.gapSec || 3600) * 1000;
      L.push({ type: 'permission-mode', permissionMode: 'default', sessionId: sid });
      if (st.system) env({ type: 'system', subtype: 'informational', content: 'resumed', level: 'info', isMeta: false });
    } else if (st.k === 'compact' && st.from) {
      // (builder) "Summarize from here": the messages before the mark are kept and the rest is
      // summarized; the context is boundary, kept messages, summary (Toa in the 2.1.335 bundle), so
      // the kept messages hang off the boundary itself (anchorUuid = the boundary's uuid)
      const m = marks[st.from];
      const kept = lines.slice(0, m.line);
      const keptCarry = carry.filter((c) => c.line < m.line);
      const tail = parent;
      parent = null;
      const b = env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', logicalParentUuid: tail, compactMetadata: { trigger: 'manual', preTokens: Math.round(ctx) } });
      b.compactMetadata.preservedMessages = { anchorUuid: b.uuid, uuids: kept, allUuids: kept };
      if (st.segmentOnly) {
        b.compactMetadata.preservedSegment = { headUuid: kept[0], anchorUuid: b.uuid, tailUuid: kept[kept.length - 1] };
        delete b.compactMetadata.preservedMessages;
      }
      parent = kept[kept.length - 1];
      const sum = words(st.summary || 9000, 'summary');
      env({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: sum } });
      ctx = fixedTrue + 0.26 * sum.length + 8 + keptCarry.reduce((a, c) => a + c.tok, 0);
      carry.length = 0;
      carry.push(...keptCarry, { label: 'summary', tok: 0.26 * sum.length + 8, line: lines.length - 1 });
    } else if (st.k === 'queued') {
      // (builder) a message typed while Claude works, delivered mid-turn as a queued_command attachment
      const q = words(st.chars || 300, 'queued');
      env({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: q } });
      add('prompts', 0.25 * q.length + 8);
    } else if (st.k === 'compact') {
      // auto compaction; with keep (a mark name) the messages since that mark are preserved by uuid
      const keepFrom = st.keep ? marks[st.keep] : null;
      const kept = keepFrom ? lines.slice(keepFrom.line) : [];
      const keptCarry = keepFrom ? carry.filter((c) => c.line >= keepFrom.line) : [];
      const tail = parent;
      parent = null;
      const b = env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', logicalParentUuid: tail, compactMetadata: { trigger: st.trigger || 'auto', preTokens: Math.round(ctx) } });
      const sum = words(st.summary || 9000, 'summary');
      const s = env({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: sum } });
      if (kept.length) {
        b.compactMetadata.preservedSegment = { headUuid: kept[0], anchorUuid: s.uuid, tailUuid: kept[kept.length - 1] };
        b.compactMetadata.preservedMessages = { anchorUuid: s.uuid, uuids: kept, allUuids: kept };
        if (st.segmentOnly) delete b.compactMetadata.preservedMessages; // (builder) older shape
        parent = kept[kept.length - 1];
      }
      ctx = fixedTrue + 0.26 * sum.length + 8 + keptCarry.reduce((a, c) => a + c.tok, 0);
      carry.length = 0;
      carry.push({ label: 'summary', tok: 0.26 * sum.length + 8, line: lines.length - 1 }, ...keptCarry);
    } else if (st.k === 'end') {
      call([{ type: 'text', text: words(400, 'done') }]);
      endTurn();
    } else if (st.k === 'turnEnd') endTurn();
  }
  writeJsonl(file, L);
  return { file, truth, calls, total: calls.reduce((a, c) => a + c.T + c.out, 0) + sideTotal, lines: L };
}

/**
 * 40 tool calls in turns of 4 (a prompt every 4 calls). turn[j] steps go between turn j-1's end and
 * turn j's prompt (where a mark for a later /rewind to turn j's prompt belongs); at[i] steps go
 * right before tool call i.
 */
export function steps5({ n = 40, at = {}, turn = {} } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    if (i % 4 === 0) {
      if (i > 0) out.push({ k: 'end' });
      for (const s of turn[i / 4] || []) out.push(s);
      out.push({ k: 'prompt', chars: 600 });
    }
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
