// Builds the fixture sessions used by the tests, and the answers the tests expect.
//
// The files follow the documented/observed line shapes cited in src/claude.js and src/codex.js.
// Usage numbers are generated from the content with a known rule, so the right answer is known:
//   reported input of a request = HIDDEN + 0.25 * (characters of everything in its context)
//   cache_read = the previous request's input (prefix cache hit), except after an idle gap or
//   compaction; cache_creation = the rest minus 3 uncached tokens.
// Run: node test/fixtures/make-fixtures.js   (writes test/fixtures/{claude,codex,claude-old}/ and expected.json)

import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const K = 0.25;
const CWD = '/home/dev/shop-api';

// deterministic filler text
function filler(n, seed = 'x') {
  const words = ['order', 'invoice', 'cart', 'expect', 'received', 'at', 'src/routes/orders.ts', 'PASS', 'FAIL', 'const', 'return', 'await', 'function', '{', '}', seed];
  let s = '';
  let i = 0;
  while (s.length < n) s += words[(i++ * 7 + seed.length) % words.length] + (i % 11 === 0 ? '\n' : ' ');
  return s.slice(0, n);
}

function tsAt(base, sec) {
  return new Date(Date.parse(base) + sec * 1000).toISOString();
}

// ---------------------------------------------------------------- Claude Code (v2.1.316 shape)

function buildClaude({ sessionId, agentId = null, base, hidden, shape, script, isSub = false, version = '2.1.316', withShape = true }) {
  const lines = [];
  const env = (extra) => ({
    parentUuid: null,
    isSidechain: isSub,
    userType: 'external',
    cwd: CWD,
    sessionId,
    version,
    gitBranch: 'fix/orders-500',
    ...(agentId ? { agentId } : {}),
    ...extra,
  });
  let uuidN = 0;
  const uuid = () => `${isSub ? 'b' : 'a'}${String(++uuidN).padStart(7, '0')}-1111-4222-8333-${sessionId.slice(-12)}`;
  // context model (mirrors what the API saw)
  const fixedChars = withShape ? shape.system.length + shape.tools.reduce((n, t) => n + (t.defer_loading ? t.name.length + 16 : JSON.stringify(t).length), 0) : 0;
  let history = 0;
  let prevT = 0;
  let calls = [];
  let t = 0;
  let msgN = 0;
  const carry = []; // {tag, chars, sinceCall}
  const tagged = {};
  let lastCallSec = 0;

  const add = (chars, tag) => {
    history += chars;
    if (tag) carry.push({ tag, chars, firstCall: calls.length });
  };

  if (withShape) {
    const shapeHash = `${isSub ? 'b' : 'a'}`.repeat(8) + '0f784270e2be312d184c92ae7cbf107936a3ccdfd47ded0bc2886b4fa12bc5d'.slice(0, 56);
    lines.push({ type: 'api-request-shape', sessionId, shapeHash, timestamp: tsAt(base, 0), version, shape: { system: [{ type: 'text', text: shape.system }], tools: shape.tools } });
    shape.hash = shapeHash;
  }

  for (const step of script) {
    t += step.wait ?? 3;
    const ts = tsAt(base, t);
    switch (step.k) {
      case 'noise':
        lines.push(step.line(ts));
        break;
      case 'attach': {
        const content = step.text;
        lines.push(env({ type: 'attachment', attachment: { type: step.type, rendered: [{ content }], renderedRole: 'user' }, uuid: uuid(), timestamp: ts }));
        add(content.length, step.tag);
        break;
      }
      case 'prompt':
        lines.push(env({ type: 'user', message: { role: 'user', content: step.text }, uuid: uuid(), timestamp: ts }));
        add(step.text.length, step.tag);
        break;
      case 'call': {
        // the request: context so far
        const x = fixedChars + history;
        const T = Math.round(hidden + K * x);
        let read;
        if (step.cold) read = step.coldRead === 'fixed' ? Math.round(hidden + K * fixedChars) : 0;
        else read = prevT;
        const fresh = 3;
        const write = T - read - fresh;
        if (write < 0) throw new Error('fixture: negative cache write');
        const out = step.out ?? 400;
        const id = `msg_01${isSub ? 'S' : 'M'}${sessionId.slice(0, 4)}${String(++msgN).padStart(4, '0')}fixture`;
        const usage = { input_tokens: fresh, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: out, cache_creation: { ephemeral_5m_input_tokens: write, ephemeral_1h_input_tokens: 0 }, service_tier: 'standard' };
        if (withShape) lines.push({ type: 'api-request', sessionId, id: `req-${id}`, timestamp: ts, version, querySource: 'repl_main_thread', shapeHash: shape.hash, params: { model: step.model || 'claude-sonnet-4-5-20250929', max_tokens: 32000 }, keep: 0, tail: [] });
        // one line per content block, same message id and final usage on each (CHANGELOG 2.1.97/98)
        const blocks = step.blocks;
        let outChars = 0;
        blocks.forEach((b) => {
          lines.push(env({
            message: { id, type: 'message', role: 'assistant', model: step.model || 'claude-sonnet-4-5-20250929', content: [b], stop_reason: b.type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null, usage },
            requestId: `req_011CV${id.slice(6)}`,
            type: 'assistant',
            uuid: uuid(),
            timestamp: ts,
          }));
          outChars += b.type === 'text' ? b.text.length : b.type === 'thinking' ? b.thinking.length : JSON.stringify(b.input).length + b.name.length;
        });
        calls.push({ T, read, write, fresh, out, ts, sec: t });
        lastCallSec = t;
        prevT = T;
        history += outChars;
        for (const b of blocks) if (b.type === 'tool_use' && step.tagUse) carry.push({ tag: step.tagUse, chars: JSON.stringify(b.input).length + b.name.length, firstCall: calls.length });
        break;
      }
      case 'result': {
        const content = step.text;
        lines.push(env({
          type: 'user',
          message: { role: 'user', content: [{ tool_use_id: step.id, type: 'tool_result', content, ...(step.isError ? { is_error: true } : {}) }] },
          uuid: uuid(),
          timestamp: ts,
          toolUseResult: step.toolUseResult || { stdout: content.slice(0, 64), stderr: '', interrupted: false },
        }));
        add(content.length, step.tag);
        break;
      }
      case 'compact': {
        lines.push(env({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', isMeta: false, timestamp: ts, uuid: uuid(), level: 'info', compactMetadata: { trigger: 'auto', preTokens: prevT } }));
        history = 0;
        for (const c of carry) c.endCall = c.endCall ?? calls.length;
        lines.push(env({ type: 'user', message: { role: 'user', content: step.summary }, isCompactSummary: true, isVisibleInTranscriptOnly: true, uuid: uuid(), timestamp: ts }));
        add(step.summary.length, 'summary');
        break;
      }
      case 'synthetic':
        lines.push(env({ type: 'assistant', uuid: uuid(), timestamp: ts, isApiErrorMessage: true, message: { id: `synthetic-${t}`, model: '<synthetic>', role: 'assistant', type: 'message', content: [{ type: 'text', text: 'API Error: Request timed out.' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }));
        break;
      default:
        throw new Error('unknown step ' + step.k);
    }
  }
  // expected carried tokens per tag: chars * K * (number of calls it was in context for)
  for (const c of carry) {
    const end = c.endCall ?? calls.length;
    const n = Math.max(0, end - c.firstCall);
    tagged[c.tag] = (tagged[c.tag] || 0) + c.chars * K * n;
  }
  return { lines, calls, tagged, fixedChars, lastCallSec };
}

function tool(name, n) {
  return { name, description: filler(Math.max(40, n - 120), name), input_schema: { type: 'object', properties: { q: { type: 'string' } } } };
}

function writeJsonl(path, lines, { tail = '' } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n' + tail);
}

const MAIN_ID = '4f1c2d9e-8b7a-4c3e-9d21-6a5b0c7e3f10';
const SUB_AGENT = 'a7c41e2b9d03f5e1';

function mainClaude() {
  const builtins = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Task', 'WebFetch', 'WebSearch', 'TodoWrite', 'NotebookEdit', 'BashOutput', 'KillShell', 'ToolSearch'].map((n) => tool(n, 1600));
  const playwright = Array.from({ length: 20 }, (_, i) => tool(`mcp__playwright__browser_${['click', 'navigate', 'snapshot', 'type', 'hover', 'drag', 'select', 'press', 'wait', 'close'][i % 10]}_${i}`, 1500));
  const linear = Array.from({ length: 30 }, (_, i) => ({ name: `mcp__linear__tool_${i}`, description: filler(300, 'linear'), input_schema: { type: 'object' }, defer_loading: true }));
  const shape = { system: filler(12000, 'You are Claude Code'), tools: [...builtins, ...playwright, ...linear] };

  const readOrders = filler(24000, 'orders.ts');
  const testLog = filler(30000, 'npm test');
  const S = [];
  const noise = (fn) => S.push({ k: 'noise', wait: 0, line: fn });
  noise((ts) => ({ type: 'permission-mode', permissionMode: 'default', sessionId: MAIN_ID }));
  noise((ts) => ({ type: 'file-history-snapshot', messageId: 'a0000000-1111-4222-8333-000000000000', snapshot: { messageId: 'a0000000-1111-4222-8333-000000000000', trackedFileBackups: {}, timestamp: ts }, isSnapshotUpdate: false }));
  S.push({ k: 'attach', type: 'skill_listing', text: '<system-reminder>The following skills are available:\n' + filler(3200, 'skill') + '</system-reminder>', tag: 'skills' });
  S.push({ k: 'attach', type: 'instructions', text: '<system-reminder>Contents of /home/dev/shop-api/CLAUDE.md (project instructions):\n' + filler(9000, 'CLAUDE.md') + '</system-reminder>', tag: 'claudemd' });
  S.push({ k: 'attach', type: 'deferred_tools_delta', text: Array.from({ length: 30 }, (_, i) => `mcp__linear__tool_${i}`).join('\n'), tag: 'deferred' });
  S.push({ k: 'prompt', text: 'GET /orders/:id returns a 500 when the order has no invoice yet. Find out why, fix it, and make sure npm test passes.', tag: 'prompt' });
  noise((ts) => ({ type: 'ai-title', aiTitle: 'Fix 500 on orders without invoice', sessionId: MAIN_ID }));

  let n = 0;
  const id = () => `toolu_01Fx${String(++n).padStart(6, '0')}`;
  const readStep = (label) => {
    const tid = id();
    S.push({ k: 'call', blocks: [{ type: 'text', text: `Let me look at the orders route (${label}).` }, { type: 'tool_use', id: tid, name: 'Read', input: { file_path: `${CWD}/src/routes/orders.ts` } }], out: 220 });
    S.push({ k: 'result', id: tid, text: readOrders, tag: 'orders.ts', toolUseResult: { type: 'text', file: { filePath: `${CWD}/src/routes/orders.ts`, numLines: 640 } } });
  };
  const testStep = () => {
    const tid = id();
    S.push({ k: 'call', blocks: [{ type: 'tool_use', id: tid, name: 'Bash', input: { command: 'npm test', description: 'Run the test suite' } }], out: 90 });
    S.push({ k: 'result', id: tid, text: testLog, tag: 'npm test', wait: 40 });
  };
  const editStep = () => {
    const tid = id();
    S.push({ k: 'call', blocks: [{ type: 'thinking', thinking: filler(600, 'think'), signature: 'EqQBCkYIBxgCKkCfixture' }, { type: 'tool_use', id: tid, name: 'Edit', input: { file_path: `${CWD}/src/routes/orders.ts`, old_string: filler(300, 'old'), new_string: filler(380, 'new') } }], out: 700 });
    S.push({ k: 'result', id: tid, text: `The file ${CWD}/src/routes/orders.ts has been updated. Here's the result of running \`cat -n\` on a snippet of the edited file:\n` + filler(900, 'snippet') });
  };

  readStep('first read');
  testStep();
  editStep();
  readStep('re-read');
  testStep();
  // subagent
  const tid = id();
  S.push({ k: 'call', blocks: [{ type: 'tool_use', id: tid, name: 'Task', input: { description: 'Find callers of getOrder', prompt: 'Find every caller of getOrder and say which ones assume an invoice exists.', subagent_type: 'Explore' } }], out: 160 });
  S.push({ k: 'result', id: tid, text: filler(4000, 'report'), wait: 210, toolUseResult: { status: 'completed', agentId: SUB_AGENT, agentType: 'Explore', totalDurationMs: 205000, totalTokens: 61234, totalToolUseCount: 44 } });
  S.push({ k: 'synthetic' });
  editStep();
  readStep('third read');
  testStep();
  S.push({ k: 'call', blocks: [{ type: 'text', text: 'Fixed: getOrder now treats a missing invoice as pending. All tests pass.' }], out: 300 });
  // user comes back 9 minutes later: prompt cache (5 min TTL) has expired
  S.push({ k: 'prompt', text: 'Nice. Now add cursor pagination to GET /orders, like the Stripe API does it.', wait: 540, tag: 'prompt' });
  const wf = id();
  S.push({ k: 'call', cold: true, blocks: [{ type: 'tool_use', id: wf, name: 'WebFetch', input: { url: 'https://docs.stripe.com/api/pagination', prompt: 'How does cursor pagination work?' } }], out: 120 });
  S.push({ k: 'result', id: wf, text: filler(12000, 'stripe'), tag: 'webfetch' });
  readStep('fourth read');
  editStep();
  testStep();
  // auto-compaction
  S.push({ k: 'compact', summary: 'This session is being continued from a previous conversation that ran out of context. Summary:\n' + filler(6000, 'summary'), wait: 30 });
  S.push({ k: 'attach', type: 'instructions', text: '<system-reminder>Contents of /home/dev/shop-api/CLAUDE.md (project instructions):\n' + filler(9000, 'CLAUDE.md') + '</system-reminder>', tag: 'claudemd2' });
  S.push({ k: 'call', cold: true, coldRead: 'fixed', blocks: [{ type: 'text', text: 'Continuing: pagination is wired up; adding a test for the cursor.' }, { type: 'tool_use', id: 'toolu_01FxW000001', name: 'Write', input: { file_path: `${CWD}/test/orders.pagination.test.ts`, content: filler(2500, 'test') } }], out: 900 });
  S.push({ k: 'result', id: 'toolu_01FxW000001', text: `File created successfully at: ${CWD}/test/orders.pagination.test.ts` });
  S.push({ k: 'call', blocks: [{ type: 'text', text: 'Done. Pagination added with a cursor test.' }], out: 250 });

  return buildClaude({ sessionId: MAIN_ID, base: '2026-11-30T14:02:11.000Z', hidden: 1500, shape, script: S });
}

function subClaude() {
  const shape = { system: filler(6000, 'You are a file search specialist'), tools: ['Bash', 'Read', 'Glob', 'Grep'].map((n) => tool(n, 1600)) };
  const S = [{ k: 'prompt', text: 'Find every caller of getOrder and say which ones assume an invoice exists.' }];
  let n = 0;
  for (let i = 0; i < 44; i++) {
    const tid = `toolu_01Sb${String(++n).padStart(6, '0')}`;
    const isGrep = i % 2 === 0;
    S.push({ k: 'call', blocks: [{ type: 'tool_use', id: tid, name: isGrep ? 'Grep' : 'Read', input: isGrep ? { pattern: `getOrder${i}`, path: 'src' } : { file_path: `${CWD}/src/services/file${i}.ts` } }], out: 80 });
    S.push({ k: 'result', id: tid, text: filler(isGrep ? 600 : 3000, `f${i}`) });
  }
  S.push({ k: 'call', blocks: [{ type: 'text', text: filler(4000, 'report') }], out: 1100 });
  return buildClaude({ sessionId: MAIN_ID, agentId: SUB_AGENT, base: '2026-11-30T14:03:30.000Z', hidden: 900, shape, script: S, isSub: true });
}

// Claude Code before v2.1.300: no system prompt/tools in the transcript, sidechain lines inline.
const OLD_ID = '0b8e7f6a-5d4c-4b3a-8291-0f1e2d3c4b5a';
function oldClaude() {
  const S = [{ k: 'prompt', text: 'Why is the build slow?' }];
  let n = 0;
  for (let i = 0; i < 8; i++) {
    const tid = `toolu_01Old${String(++n).padStart(5, '0')}`;
    S.push({ k: 'call', blocks: [{ type: 'tool_use', id: tid, name: 'Bash', input: { command: i % 2 ? 'git log --oneline -20' : 'cat package.json' } }], out: 120 });
    S.push({ k: 'result', id: tid, text: filler(1500 + i * 300, `old${i}`) });
  }
  S.push({ k: 'call', blocks: [{ type: 'text', text: 'The build runs tsc twice.' }], out: 200 });
  const main = buildClaude({ sessionId: OLD_ID, base: '2026-11-29T09:00:00.000Z', hidden: 14000, shape: null, script: S, version: '2.1.98', withShape: false });
  // older builds wrote subagent (sidechain) lines into the main file, marked isSidechain:true
  const SS = [{ k: 'prompt', text: 'List the tsc invocations in package.json scripts.' }];
  for (let i = 0; i < 3; i++) {
    const tid = `toolu_01Side${String(i).padStart(4, '0')}`;
    SS.push({ k: 'call', blocks: [{ type: 'tool_use', id: tid, name: 'Grep', input: { pattern: 'tsc', path: '.' } }], out: 60 });
    SS.push({ k: 'result', id: tid, text: filler(800, `side${i}`) });
  }
  SS.push({ k: 'call', blocks: [{ type: 'text', text: 'tsc runs in build and in prebuild.' }], out: 90 });
  const side = buildClaude({ sessionId: OLD_ID, agentId: 'sidechain-7f3a', base: '2026-11-29T09:00:20.000Z', hidden: 9000, shape: null, script: SS, version: '2.1.98', withShape: false, isSub: true });
  main.lines.splice(6, 0, ...side.lines);
  main.side = side;
  return main;
}

// ---------------------------------------------------------------- Codex (rollout, CLI 0.130 shape)
const CODEX_ID = '019ad5e2-7c41-7b90-a3f2-5d18c0e4b6a1';
function codex() {
  const HIDDEN = 3000; // tool definitions are not in the rollout
  const base = '2026-11-30T15:10:02.000Z';
  const lines = [];
  let t = 0;
  const ts = () => tsAt(base, (t += 2));
  const instr = filler(14000, 'You are Codex');
  lines.push({ timestamp: ts(), type: 'session_meta', payload: { id: CODEX_ID, timestamp: tsAt(base, 0), cwd: CWD, originator: 'codex_cli_rs', cli_version: '0.130.0', base_instructions: { text: instr }, git: { branch: 'fix/orders-500' } } });
  lines.push({ timestamp: ts(), type: 'turn_context', payload: { cwd: CWD, approval_policy: 'on-request', sandbox_policy: { mode: 'workspace-write' }, model: 'gpt-5-codex', summary: 'auto' } });
  let ctx = instr.length;
  let prevIn = 0;
  let total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
  const calls = [];
  const carry = [];
  const add = (chars, tag) => {
    ctx += chars;
    if (tag) carry.push({ tag, chars, firstCall: calls.length });
  };
  const msg = (role, text, tag) => {
    lines.push({ timestamp: ts(), type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] } });
    if (role === 'user') lines.push({ timestamp: ts(), type: 'event_msg', payload: { type: 'user_message', message: text, images: [] } });
    add(text.length, tag);
  };
  const call = (outputs, out) => {
    const input = Math.round(HIDDEN + K * ctx);
    const cached = prevIn;
    for (const o of outputs) {
      lines.push({ timestamp: ts(), type: 'response_item', payload: o });
      ctx += o.type === 'function_call' ? o.arguments.length : o.type === 'message' ? o.content[0].text.length : o.type === 'custom_tool_call' ? o.input.length : 0;
    }
    const last = { input_tokens: input, cached_input_tokens: cached, output_tokens: out, reasoning_output_tokens: Math.floor(out / 3), total_tokens: input + out };
    total = { input_tokens: total.input_tokens + input, cached_input_tokens: total.cached_input_tokens + cached, output_tokens: total.output_tokens + out, reasoning_output_tokens: total.reasoning_output_tokens + last.reasoning_output_tokens, total_tokens: total.total_tokens + input + out };
    const ev = { timestamp: ts(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last, model_context_window: 272000 }, rate_limits: null } };
    lines.push(ev);
    lines.push({ ...ev, timestamp: ts() }); // Codex re-emits the same count
    calls.push({ input, cached, out });
    prevIn = input;
  };
  msg('user', '<environment_context>\n  <cwd>/home/dev/shop-api</cwd>\n  <approval_policy>on-request</approval_policy>\n</environment_context>');
  msg('user', 'cargo test is failing on the invoice module, fix it', 'prompt');
  lines.push({ timestamp: ts(), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 4.0 } } } });
  let n = 0;
  const exec = (cmd, outChars, tag, out = 150) => {
    const id = `call_${String(++n).padStart(4, '0')}`;
    call([{ type: 'reasoning', summary: [], encrypted_content: 'gAAAAfixture' }, { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd, workdir: CWD }), call_id: id }], out);
    lines.push({ timestamp: ts(), type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: filler(outChars, cmd) } });
    add(outChars, tag);
  };
  exec('cargo test', 40000, 'cargo test');
  exec('sed -n 1,400p src/invoice.rs', 16000, 'invoice.rs');
  exec('sed -n 1,400p src/invoice.rs', 16000, 'invoice.rs');
  const pid = 'call_patch1';
  call([{ type: 'custom_tool_call', status: 'completed', call_id: pid, name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/invoice.rs\n@@\n-    let due = inv.due.unwrap();\n+    let due = inv.due.unwrap_or_default();\n*** End Patch' }], 600);
  const patchOut = '{"output":"Success. Updated the following files:\\nM src/invoice.rs\\n","metadata":{"exit_code":0}}';
  lines.push({ timestamp: ts(), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: pid, output: patchOut } });
  add(patchOut.length, null);
  exec('sed -n 1,400p src/invoice.rs', 16000, 'invoice.rs');
  exec('cargo test', 40000, 'cargo test');
  call([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed: due date now defaults instead of panicking. cargo test passes.' }] }], 200);
  const tagged = {};
  for (const c of carry) tagged[c.tag] = (tagged[c.tag] || 0) + c.chars * K * (calls.length - c.firstCall);
  return { lines, calls, tagged };
}

// ---------------------------------------------------------------- write
function main() {
  for (const d of ['codex', 'claude-old']) rmSync(join(HERE, d), { recursive: true, force: true });
  rmSync(join(HERE, '..', '..', 'examples', 'claude'), { recursive: true, force: true });
  const m = mainClaude();
  const sub = subClaude();
  // the main example ships in the npm package (npx burnwhy --demo), so it lives in examples/
  const projDir = join(HERE, '..', '..', 'examples', 'claude', 'projects', '-home-dev-shop-api');
  // the last line is a half-written record, as when the agent is still running
  writeJsonl(join(projDir, `${MAIN_ID}.jsonl`), m.lines, { tail: '{"parentUuid":"a0000099-1111-4222-8333-6a5b0c7e3f10","isSidechain":false,"type":"user","mess' });
  writeJsonl(join(projDir, MAIN_ID, 'subagents', `agent-${SUB_AGENT}.jsonl`), sub.lines);
  const old = oldClaude();
  writeJsonl(join(HERE, 'claude-old', 'projects', '-home-dev-shop-api', `${OLD_ID}.jsonl`), old.lines);
  const cx = codex();
  writeJsonl(join(HERE, 'codex', 'sessions', '2026', '11', '30', `rollout-2026-11-30T15-10-02-${CODEX_ID}.jsonl`), cx.lines);

  const sum = (calls) => calls.reduce((a, c) => ({ read: a.read + c.read, write: a.write + c.write, fresh: a.fresh + c.fresh, output: a.output + c.out }), { read: 0, write: 0, fresh: 0, output: 0 });
  const mt = sum(m.calls), st = sum(sub.calls), ot = sum(old.calls);
  const expected = {
    cwd: CWD,
    claude: {
      id: MAIN_ID,
      subagentId: SUB_AGENT,
      mainCalls: m.calls.length,
      subCalls: sub.calls.length,
      main: mt,
      sub: st,
      all: mt.read + mt.write + mt.fresh + mt.output + st.read + st.write + st.fresh + st.output,
      carried: m.tagged,
      idleMissCallIndex: m.calls.findIndex((c, i) => i > 0 && c.read === 0),
      hidden: 1500,
    },
    old: { id: OLD_ID, calls: old.calls.length, sideCalls: old.side.calls.length, mainAll: ot.read + ot.write + ot.fresh + ot.output, all: ot.read + ot.write + ot.fresh + ot.output + ((x) => x.read + x.write + x.fresh + x.output)(sum(old.side.calls)), hidden: 14000 },
    codex: {
      id: CODEX_ID,
      calls: cx.calls.length,
      input: cx.calls.reduce((a, c) => a + c.input, 0),
      cached: cx.calls.reduce((a, c) => a + c.cached, 0),
      output: cx.calls.reduce((a, c) => a + c.out, 0),
      carried: cx.tagged,
      hidden: 3000,
    },
  };
  writeFileSync(join(HERE, 'expected.json'), JSON.stringify(expected, null, 2) + '\n');
  console.log(JSON.stringify(expected, null, 2));
}

main();
