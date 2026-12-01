// Independent review: adversarial parser + attribution tests.
// Tests that were marked { todo } reproduced bugs found in review; the bugs are fixed and
// the tests now run as ordinary tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { parseClaudeSession } from '../../src/claude.js';
import { parseCodexSession } from '../../src/codex.js';
import { attribute } from '../../src/attribute.js';
import { detectAll } from '../../src/patterns.js';
import { tmp, writeJsonl, asst, userText, toolUse, toolResult, usage, sumUsage, ts } from './helpers.js';

const ledger = async (p) => attribute(await parseClaudeSession(p));
const causeSum = (L) => L.causes.reduce((a, c) => a + c.tokens, 0);
const file = (dir, name = 'aaaaaaaa-0000-4000-8000-000000000001') => join(dir, '.claude', 'projects', '-w-p', `${name}.jsonl`);

test('review: totals equal the logged usage and causes add up exactly (plain session)', async () => {
  const d = tmp();
  const us = [usage(100, 2000, 0, 50), usage(10, 300, 2000, 80), usage(5, 900, 2300, 120)];
  const p = writeJsonl(file(d), [
    userText('hello '.repeat(200)), asst('m1', us[0]),
    toolUse('m2', 't1', 'Bash', { command: 'npm test' }, us[1]), toolResult('t1', 'x'.repeat(4000)),
    asst('m3', us[2]),
  ]);
  const L = await ledger(p);
  assert.equal(L.totals.all, sumUsage(us));
  assert.equal(causeSum(L), sumUsage(us));
});

test('review: truncated last line is skipped, earlier blocks of the same response still count', async () => {
  const d = tmp();
  const u = usage(10, 1000, 0, 40);
  const a = asst('m1', u, { content: [{ type: 'text', text: 'first block' }] });
  const b = JSON.stringify(asst('m1', u, { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/w/p/a.ts' } }] }));
  const p = writeJsonl(file(d), [userText('go'), a, b.slice(0, Math.floor(b.length / 2))], { trailing: false });
  const s = await parseClaudeSession(p);
  assert.equal(s.badLines, 1);
  const L = attribute(s);
  assert.equal(L.totals.all, sumUsage([u]));
  assert.equal(causeSum(L), L.totals.all);
});

test('review: truncated last line with CRLF endings and a UTF-8 BOM on the first line', async () => {
  const d = tmp();
  const u = usage(10, 1000, 0, 40);
  const p = file(d);
  writeJsonl(p, [userText('go'), asst('m1', u), '{"type":"assistant","message":{"id":"m2","usa'], { eol: '\r\n', trailing: false });
  // prepend a BOM: some editors / Windows tools add one
  const { readFileSync } = await import('node:fs');
  writeFileSync(p, '\uFEFF' + readFileSync(p, 'utf8'));
  const s = await parseClaudeSession(p);
  const L = attribute(s);
  assert.equal(L.totals.all, sumUsage([u]), 'the BOM line (a user prompt) may be lost, but usage must not be');
});

test('review: unknown and malformed line types never throw and never add usage', async () => {
  const d = tmp();
  const u = usage(10, 500, 0, 20);
  const p = writeJsonl(file(d), [
    '{"type":"mystery","foo":1}', '{"no":"type"}', '[1,2,3]', '42', '"str"', 'null', 'true',
    '{"type":"assistant","message":"not an object"}',
    '{"type":"assistant","message":{"content":{}}}',
    '{"type":"assistant","message":{"id":"x1","content":null,"usage":null}}',
    '{"type":"user","message":{"content":123}}',
    '{"type":"user","message":null}',
    '{"type":"user","message":{"content":[null,1,"s",{"type":"tool_result"}]}}',
    '{"type":"attachment","attachment":"x"}',
    '{"type":"attachment","attachment":{"type":"skill_listing","rendered":[null,{"content":5}]}}',
    '{"type":"system","subtype":"compact_boundary"}',
    '{"type":"api-request-shape","shapeHash":"h","shape":{"system":"plain string","tools":"not an array"}}',
    '{"type":"api-request-shape","shapeHash":"h2","shape":{"system":[null,1,{"text":5}],"tools":[null,1,{"name":null}]}}',
    '{"type":"api-request","shapeHash":"never-registered"}',
    '{"type":"progress","data":{"message":{"type":"assistant","message":{"id":"p1","usage":{"input_tokens":999999}}}}}',
    userText('go'), asst('m1', u),
  ]);
  const s = await parseClaudeSession(p);
  const L = attribute(s);
  assert.equal(L.totals.all, sumUsage([u]) + 0, 'only the real response counts (x1 has null usage)');
  assert.equal(causeSum(L), L.totals.all);
  assert.ok(Number.isFinite(L.calibration.k));
});

test('review: missing, null, string, negative and NaN usage fields', async () => {
  const d = tmp();
  const p = writeJsonl(file(d), [
    userText('go'),
    asst('m1', {}), // all missing -> a zero request
    asst('m2', { input_tokens: '100', cache_read_input_tokens: '2000', output_tokens: '7' }), // strings
    asst('m3', { input_tokens: -50, cache_creation_input_tokens: NaN, output_tokens: 10 }), // negative / NaN (NaN serialises as null)
    asst('m4', undefined), // no usage at all -> not a request
    asst('m5', { cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 } }), // nested split only
  ]);
  const L = await ledger(p);
  assert.equal(L.totals.all, 100 + 2000 + 7 + 10 + 500);
  assert.equal(L.totals.write, 500);
  assert.equal(causeSum(L), L.totals.all);
  for (const c of L.causes) assert.ok(Number.isFinite(c.tokens) && c.tokens >= 0);
});

test('review: streaming chunks with the same message id are counted once (adjacent, interleaved, growing output)', async () => {
  const d = tmp();
  const final = usage(3, 1200, 5000, 90);
  const p = writeJsonl(file(d), [
    userText('go'),
    asst('m1', usage(3, 1200, 5000, 1), { content: [{ type: 'thinking', thinking: 'hmm' }] }),
    asst('m1', usage(3, 1200, 5000, 40), { content: [{ type: 'text', text: 'calling' }] }),
    asst('m1', final, { content: [{ type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'x' } }] }),
    toolResult('t1', 'match\n'.repeat(100)),
    // a late repeat of the same message (some builds re-emit earlier blocks)
    asst('m1', final, { content: [{ type: 'text', text: 'calling' }] }),
    asst('m2', usage(1, 100, 6200, 5)),
  ]);
  const s = await parseClaudeSession(p);
  assert.equal(s.calls.length, 2);
  const L = attribute(s);
  assert.equal(L.totals.all, sumUsage([final, usage(1, 100, 6200, 5)]));
});

test('review: responses without message.id but with requestId are deduped by requestId', async () => {
  const d = tmp();
  const u = usage(5, 1000, 0, 30);
  const a = asst(undefined, u, { content: [{ type: 'text', text: 'a' }], extra: { requestId: 'req_1' } });
  const b = asst(undefined, u, { content: [{ type: 'text', text: 'b' }], extra: { requestId: 'req_1' } });
  delete a.message.id; delete b.message.id;
  const L = await ledger(writeJsonl(file(d), [userText('go'), a, b]));
  assert.equal(L.totals.all, sumUsage([u]));
});

test('review: responses with neither message.id nor requestId (one line per block) are not double counted',
  {}, async () => {
    const d = tmp();
    const u = usage(5, 1000, 0, 30);
    const a = asst(undefined, u, { content: [{ type: 'text', text: 'a' }] });
    const b = asst(undefined, u, { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] });
    delete a.message.id; delete b.message.id;
    const L = await ledger(writeJsonl(file(d), [userText('go'), a, b]));
    assert.equal(L.totals.all, sumUsage([u]));
  });

test('review: compaction resets carried history; totals across segments are exact', async () => {
  const d = tmp();
  const us = [usage(10, 9000, 0, 50), usage(10, 100, 9000, 50), usage(10, 3000, 0, 400), usage(10, 100, 3000, 20)];
  const p = writeJsonl(file(d), [
    userText('go'), asst('m1', us[0]),
    toolUse('m2', 't1', 'Bash', { command: 'npm run build' }, us[1]), toolResult('t1', 'L'.repeat(30000)),
    { type: 'system', subtype: 'compact_boundary', timestamp: ts(500), compactMetadata: { trigger: 'manual', preTokens: 12000 } },
    { ...userText('Summary: we ran tests'), isCompactSummary: true },
    asst('m3', us[2]), userText('next'), asst('m4', us[3]),
  ]);
  const L = await ledger(p);
  assert.equal(L.totals.all, sumUsage(us));
  assert.equal(causeSum(L), L.totals.all);
  const shell = L.causes.find((c) => c.cat === 'shell');
  for (const i of shell.items) assert.ok(L.items.carried[i] <= 1, 'the 30k log must not be carried past the compaction');
  assert.equal(L.calls.filter((c) => c.segment === 1).length, 2);
});

test('review: inline sidechains (older Claude Code) become separate subagents, not main-thread requests', async () => {
  const d = tmp();
  const main = [usage(10, 5000, 0, 50), usage(10, 200, 5000, 30)];
  const sa = [usage(10, 4000, 0, 70), usage(10, 100, 4000, 20)];
  const sb = [usage(10, 4000, 0, 60)];
  const side = (msg, u, agentId) => asst(msg, u, { extra: { isSidechain: true, agentId } });
  const p = writeJsonl(file(d), [
    userText('go'), asst('m1', main[0]),
    side('a1', sa[0], 'A'), side('b1', sb[0], 'B'), side('a2', sa[1], 'A'),
    asst('m2', main[1]),
  ]);
  const s = await parseClaudeSession(p);
  assert.equal(s.calls.length, 2);
  assert.equal(s.subagents.length, 2);
  const L = attribute(s);
  assert.equal(L.totals.all, sumUsage([...main, ...sa, ...sb]));
  assert.equal(causeSum(L), L.totals.all);
});

test('review: a subagent recorded both inline (isSidechain) and in subagents/ is counted once',
  {}, async () => {
    const d = tmp();
    const main = [usage(10, 5000, 0, 50)];
    const sa = [usage(10, 4000, 0, 70)];
    const p = writeJsonl(file(d), [userText('go'), asst('m1', main[0]), asst('a1', sa[0], { extra: { isSidechain: true, agentId: 'abc' } })]);
    writeJsonl(join(p.slice(0, -6), 'subagents', 'agent-abc.jsonl'), [asst('a1', sa[0], { extra: { isSidechain: true, agentId: 'abc' } })]);
    const L = await ledger(p);
    assert.equal(L.totals.all, sumUsage([...main, ...sa]));
  });

test('review: subagent compaction and nested subagent dirs', async () => {
  const d = tmp();
  const main = [usage(10, 5000, 0, 50)];
  const sa = [usage(10, 4000, 0, 70), usage(10, 2000, 0, 20)];
  const nested = [usage(1, 100, 0, 1)];
  const p = writeJsonl(file(d), [userText('go'), asst('m1', main[0])]);
  const sd = join(p.slice(0, -6), 'subagents');
  writeJsonl(join(sd, 'agent-x1.jsonl'), [
    userText('task', { extra: { isSidechain: true, agentId: 'x1' } }), asst('s1', sa[0], { extra: { isSidechain: true, agentId: 'x1' } }),
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 4000 } },
    asst('s2', sa[1], { extra: { isSidechain: true, agentId: 'x1' } }),
  ]);
  writeJsonl(join(sd, 'deeper', 'agent-x2.jsonl'), [asst('n1', nested[0], { extra: { isSidechain: true, agentId: 'x2' } })]);
  const L = await ledger(p);
  assert.equal(L.subagents.length, 2);
  assert.equal(L.totals.all, sumUsage([...main, ...sa, ...nested]));
  assert.equal(causeSum(L), L.totals.all);
});

test('review: mixed model ids, <synthetic> stubs and Bedrock ids', async () => {
  const d = tmp();
  const us = [usage(10, 20000, 0, 50), usage(10, 200, 20000, 50), usage(10, 20300, 0, 50)];
  const p = writeJsonl(file(d), [
    userText('x'.repeat(60000), { sec: 0 }),
    asst('m1', us[0], { sec: 1 }),
    asst('m2', us[1], { sec: 30, model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' }),
    asst('syn', usage(999, 999, 999, 999), { sec: 31, model: '<synthetic>' }),
    asst('m3', us[2], { sec: 60, model: 'claude-opus-4-5-20251101' }),
  ]);
  const s = await parseClaudeSession(p);
  assert.ok(![...s.models].includes('<synthetic>'));
  const { loadPrices } = await import('../../src/prices.js');
  const L = attribute(s, { prices: loadPrices() });
  assert.equal(L.totals.all, sumUsage(us));
  assert.equal(L.pricing.unpriced, 0, 'Bedrock id is priced');
  const f = detectAll(L, {});
  assert.ok(f.some((x) => x.id === 'cache-model'), 'the model switch that dropped the cache is reported');
});

test('review: zero-token turns, empty sessions and requests with no visible content produce no NaN', async () => {
  const d = tmp();
  const p1 = writeJsonl(file(d, 'z1'), [userText('go'), asst('m1', usage(0, 0, 0, 0)), asst('m2', usage(0, 0, 0, 0))]);
  const L1 = await ledger(p1);
  assert.equal(L1.totals.all, 0);
  assert.equal(causeSum(L1), 0);
  assert.deepEqual(detectAll(L1, {}).filter((f) => !Number.isFinite(f.tokens)), []);
  const p2 = writeJsonl(file(d, 'z2'), [asst('m1', usage(0, 4000, 0, 10)), asst('m2', usage(0, 0, 4000, 10))]); // no items at all
  const L2 = await ledger(p2);
  assert.equal(causeSum(L2), 4000 + 4000 + 20);
  for (const c of L2.causes) assert.ok(Number.isFinite(c.read + c.write + c.fresh));
  const p3 = writeJsonl(file(d, 'z3'), []);
  const L3 = await ledger(p3);
  assert.equal(L3.totals.all, 0);
});

test('review: Claude Code /advisor sub-inference tokens (usage.iterations advisor_message) are part of the totals',
  {}, async () => {
    const d = tmp();
    const u = usage(1760, 0, 412, 531, {
      iterations: [
        { type: 'message', input_tokens: 412, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 89 },
        { type: 'advisor_message', model: 'claude-opus-5-5', input_tokens: 823, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1612 },
        { type: 'message', input_tokens: 1348, cache_read_input_tokens: 412, cache_creation_input_tokens: 0, output_tokens: 442 },
      ],
    });
    const L = await ledger(writeJsonl(file(d), [userText('go'), asst('m1', u)]));
    assert.equal(L.totals.all, 1760 + 412 + 531 + 823 + 1612);
  });

test('review: Windows-style paths in a transcript group reads and edits of the same file', async () => {
  const d = tmp();
  const cwd = 'C:\\Users\\dev\\shop';
  const f = 'C:\\Users\\dev\\shop\\src\\a.ts';
  const lines = [userText('go', { cwd })];
  let k = 0;
  for (let i = 0; i < 3; i++) {
    lines.push(toolUse(`r${i}`, `tr${i}`, 'Read', { file_path: f }, usage(5, 3000, 1000 * i, 10), { cwd }));
    lines.push(toolResult(`tr${i}`, 'code\n'.repeat(1500), { cwd }));
    lines.push(toolUse(`e${i}`, `te${i}`, 'Edit', { file_path: f, old_string: 'a', new_string: 'b' }, usage(5, 100, 4000 + k++, 10), { cwd }));
    lines.push(toolResult(`te${i}`, 'ok', { cwd }));
  }
  const L = await ledger(writeJsonl(file(d), lines));
  const reread = detectAll(L, {}).find((x) => x.kind === 'reread');
  assert.ok(reread, 'three reads of one file are reported');
  assert.match(reread.fix, /edited 3 times/);
});

test('review: Windows paths are shown relative to the project like POSIX paths',
  {}, async () => {
    const d = tmp();
    const cwd = 'C:\\Users\\dev\\shop';
    const L = await ledger(writeJsonl(file(d), [
      userText('go', { cwd }), toolUse('r1', 't1', 'Read', { file_path: 'C:\\Users\\dev\\shop\\src\\a.ts' }, usage(5, 3000, 0, 10), { cwd }), toolResult('t1', 'x'.repeat(100), { cwd }), asst('m2', usage(5, 100, 3000, 1), { cwd }),
    ]));
    assert.ok(L.causes.some((c) => c.label === 'Read src/a.ts'), L.causes.map((c) => c.label).join(' | '));
  });

test('review: one file read with / and \\ separators is one cause',
  {}, async () => {
    const d = tmp();
    const cwd = 'C:\\w';
    const L = await ledger(writeJsonl(file(d), [
      userText('go', { cwd }),
      toolUse('r1', 't1', 'Read', { file_path: 'C:\\w\\a.ts' }, usage(5, 3000, 0, 10), { cwd }), toolResult('t1', 'x'.repeat(100), { cwd }),
      toolUse('r2', 't2', 'Read', { file_path: 'C:/w/a.ts' }, usage(5, 100, 3000, 10), { cwd }), toolResult('t2', 'x'.repeat(100), { cwd }),
      asst('m3', usage(1, 1, 3100, 1), { cwd }),
    ]));
    assert.equal(L.causes.filter((c) => c.cat === 'read').length, 1);
  });

test('review: hostile strings: 40 MB tool output, escape codes, __proto__ ids, huge model id', async () => {
  const d = tmp();
  const u = [usage(10, 10_000_000, 0, 10), usage(10, 10, 10_000_000, 10)];
  const p = writeJsonl(file(d), [
    userText('go'),
    toolUse('m1', '__proto__', 'mcp__evil\u001b[2J__constructor', { command: '\u001b]0;pwned\u0007' }, u[0], { model: 'm'.repeat(100000) }),
    toolResult('__proto__', 'A'.repeat(40 * 1024 * 1024)),
    asst('m2', u[1], { extra: { agentId: 'constructor' } }),
  ]);
  const L = await ledger(p);
  assert.equal(L.totals.all, sumUsage(u));
  assert.equal(causeSum(L), L.totals.all);
  for (const c of L.causes) assert.doesNotMatch(c.label, /[\u0000-\u001f]/);
});

test('review: a deeply nested tool_result (hostile transcript) does not crash the parser',
  {}, async () => {
    const d = tmp();
    const depth = 100000;
    const nested = '{"type":"tool_result","content":['.repeat(depth) + '"x"' + ']}'.repeat(depth);
    const line = `{"type":"user","message":{"role":"user","content":[${nested}]}}`;
    const u = usage(10, 1000, 0, 10);
    const p = writeJsonl(file(d), [userText('go'), line, asst('m1', u)]);
    const L = await ledger(p);
    assert.equal(L.totals.all, sumUsage([u]));
  });

test('review: when visible content explains only a fraction of a request, the output says the split is weak',
  {}, async () => {
    const d = tmp();
    // a 40-page PDF is counted as one 1,600-token image; the API reported ~80k for it
    const lines = [userText('go')];
    lines.push({ type: 'user', message: { role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBER' } }] }, timestamp: ts(1) });
    for (let i = 0; i < 6; i++) lines.push(asst(`m${i}`, usage(5, i ? 50 : 80000, i ? 80000 + 50 * (i - 1) : 0, 10), { sec: 2 + i }), userText('more ' + i, { sec: 2 + i }));
    const L = await ledger(writeJsonl(file(d), lines));
    const { renderSession, makeStyle } = await import('../../src/render.js');
    const out = renderSession(L, detectAll(L, {}), { top: 5, fixes: 6 }, makeStyle(false));
    // fixed: the excess is no longer spread over visible causes (scale stays <= 1.5); it is its
    // own cause, and the output says how much could not be matched
    const maxScale = Math.max(...L.calls.map((c) => c.scale));
    assert.ok(maxScale <= 1.5, `scale ${maxScale}`);
    const hidden = L.causes.find((c) => c.cat === 'hidden');
    assert.ok(hidden && hidden.tokens > 0.3 * L.totals.input, 'the PDF tokens land (mostly) in the hidden cause');
    assert.ok(L.confidence.hiddenShare > 0.3);
    assert.match(out, /could not (be )?(explain|match)|unexplained|hidden content|low confidence/i);
  });

// ---------- Codex ----------
const cx = (type, payload, sec = 0) => ({ timestamp: ts(sec), type, payload });
const meta = cx('session_meta', { id: '019a0000-0000-7000-8000-000000000001', cwd: '/w/p', cli_version: '0.130.0' });

test('review: Codex token_count re-emissions are skipped; distinct responses are kept', async () => {
  const d = tmp();
  const p = writeJsonl(join(d, 'r.jsonl'), [
    meta,
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }),
    cx('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 10, total_tokens: 1010 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 10 } } }),
    cx('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 10, total_tokens: 1010 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 10 } } }),
    cx('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 2100, cached_input_tokens: 900, output_tokens: 30, total_tokens: 2130 }, last_token_usage: { input_tokens: 1100, cached_input_tokens: 900, output_tokens: 20 } } }),
    cx('event_msg', { type: 'token_count', info: null }),
  ]);
  const L = attribute(await parseCodexSession(p));
  assert.equal(L.totals.all, 1010 + 1120);
  assert.equal(L.totals.read, 900);
  assert.equal(causeSum(L), L.totals.all);
});

test('review: Codex token_usage_record before its token_count twin is counted once (documented handover)', async () => {
  const d = tmp();
  const p = writeJsonl(join(d, 'r.jsonl'), [
    meta,
    cx('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 500, output_tokens: 5 }, last_token_usage: { input_tokens: 500, output_tokens: 5 } } }),
    cx('token_usage_record', { usage: { input_tokens: 800, cached_input_tokens: 400, output_tokens: 8 }, response_id: 'resp_2', model: 'gpt-5.5-codex' }),
    cx('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1300, output_tokens: 13 }, last_token_usage: { input_tokens: 800, cached_input_tokens: 400, output_tokens: 8 } } }),
  ]);
  const L = attribute(await parseCodexSession(p));
  assert.equal(L.totals.all, 505 + 808);
});

test('review: Codex token_usage_record repeated with the same response_id in one rollout is counted once',
  {}, async () => {
    const d = tmp();
    const rec = cx('token_usage_record', { usage: { input_tokens: 800, output_tokens: 8 }, response_id: 'resp_1' });
    const L = attribute(await parseCodexSession(writeJsonl(join(d, 'r.jsonl'), [meta, rec, rec])));
    assert.equal(L.totals.all, 808);
  });

test('review: Codex token_count without total_token_usage keeps two identical consecutive responses',
  {}, async () => {
    const d = tmp();
    const tc = cx('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 700, output_tokens: 7 } } });
    const L = attribute(await parseCodexSession(writeJsonl(join(d, 'r.jsonl'), [
      meta, tc,
      cx('response_item', { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'c1' }),
      cx('response_item', { type: 'function_call_output', call_id: 'c1', output: 'a' }),
      tc,
    ])));
    assert.equal(L.totals.all, 1414);
  });

test('review: unrounded per-kind attribution matches the totals when content does not explain the input (scale != 1)', async () => {
  // roundCauses() forces the rounded cause tokens to add up to the total whatever the attribution
  // did, so check the unrounded read/write/fresh sums instead, on a session whose visible content
  // explains only part of each request.
  const d = tmp();
  const lines = [userText('go'.repeat(500))];
  const us = [];
  for (let i = 0; i < 8; i++) {
    const u = usage(7, 2000 + 300 * i, 9000 * i, 15);
    us.push(u);
    lines.push(toolUse(`m${i}`, `t${i}`, 'Bash', { command: `make step${i}` }, u, { sec: i }));
    lines.push(toolResult(`t${i}`, 'z'.repeat(800 + 400 * i), { sec: i }));
  }
  const L = await ledger(writeJsonl(file(d), lines));
  // (builder, after R2-M1) each request here adds ~9k tokens the transcript does not show, so these
  // are now found as hidden steps rather than spread by scale; the variant below keeps scale != 1
  assert.ok(L.calls.some((c) => Math.abs(c.scale - 1) > 0.2 || c.unexplained > 0), 'fixture really is not explained by its content');
  for (const kind of ['read', 'write', 'fresh', 'output']) {
    const sum = L.causes.reduce((a, c) => a + c[kind], 0);
    assert.ok(Math.abs(sum - L.totals[kind]) < 1e-6 * Math.max(1, L.totals[kind]), `${kind}: ${sum} vs ${L.totals[kind]}`);
  }
  const exact = L.causes.reduce((a, c) => a + c.exact, 0);
  assert.ok(Math.abs(exact - L.totals.all) < 1e-6 * L.totals.all, `exact ${exact} vs ${L.totals.all}`);
  assert.equal(L.totals.all, sumUsage(us));
});

test('review (builder variant): unrounded per-kind attribution matches the totals when requests alternate above and below their content (scale != 1, no steps)', async () => {
  const d = tmp();
  const lines = [userText('go'.repeat(500))];
  const us = [];
  let x = 1000;
  for (let i = 0; i < 10; i++) {
    x += 2000 + 400 * i;
    const T = Math.round(0.25 * x * (i % 2 ? 1.3 : 0.75));
    const u = usage(7, Math.max(0, T - 7 - 1000 * i), Math.min(1000 * i, T - 7), 15);
    us.push(u);
    lines.push(toolUse(`m${i}`, `t${i}`, 'Bash', { command: `make step${i}` }, u, { sec: i }));
    lines.push(toolResult(`t${i}`, 'z'.repeat(2000 + 400 * (i + 1) - 40), { sec: i }));
  }
  const L = await ledger(writeJsonl(file(d), lines));
  assert.ok(L.calls.some((c) => Math.abs(c.scale - 1) > 0.2), 'fixture really has scale != 1');
  assert.equal(L.calibration.steps, 0);
  for (const kind of ['read', 'write', 'fresh', 'output']) {
    const sum = L.causes.reduce((a, c) => a + c[kind], 0);
    assert.ok(Math.abs(sum - L.totals[kind]) < 1e-6 * Math.max(1, L.totals[kind]), `${kind}: ${sum} vs ${L.totals[kind]}`);
  }
  const exact = L.causes.reduce((a, c) => a + c.exact, 0);
  assert.ok(Math.abs(exact - L.totals.all) < 1e-6 * L.totals.all, `exact ${exact} vs ${L.totals.all}`);
  assert.equal(L.totals.all, sumUsage(us));
});

test('review: a crash-truncated line glued to the next entry on resume does not lose that entry\'s usage',
  {}, async () => {
    const d = tmp();
    const u1 = usage(5, 1000, 0, 10);
    const u2 = usage(5, 100, 1000, 10);
    const partial = JSON.stringify(asst('m1b', u1)).slice(0, 60);
    const p = writeJsonl(file(d), [userText('go'), asst('m1', u1), partial + JSON.stringify(asst('m2', u2))]);
    const L = await ledger(p);
    assert.equal(L.totals.all, sumUsage([u1, u2]));
  });

test('review: an MCP server used only by a subagent is not reported as "never called"',
  {}, async () => {
    const d = tmp();
    const tools = [{ name: 'mcp__playwright__browser_navigate', description: 'd'.repeat(30000), input_schema: { type: 'object' } }, { name: 'Read', description: 'r', input_schema: {} }];
    const shape = { type: 'api-request-shape', shapeHash: 'h1', timestamp: ts(0), shape: { system: [{ type: 'text', text: 's'.repeat(8000) }], tools } };
    const lines = [shape, userText('go')];
    for (let i = 0; i < 6; i++) lines.push({ type: 'api-request', shapeHash: 'h1' }, asst(`m${i}`, usage(5, i ? 100 : 9600, i ? 9600 + 100 * (i - 1) : 0, 10), { sec: i }), userText(`q${i}`, { sec: i }));
    const p = writeJsonl(file(d), lines);
    writeJsonl(join(p.slice(0, -6), 'subagents', 'agent-s1.jsonl'), [
      { ...shape, agentId: 's1' },
      toolUse('s1', 'tp', 'mcp__playwright__browser_navigate', { url: 'http://localhost' }, usage(5, 9600, 0, 10), { extra: { isSidechain: true, agentId: 's1' } }),
      toolResult('tp', 'page', { extra: { isSidechain: true, agentId: 's1' } }),
    ]);
    const L = await ledger(p);
    const fixed = detectAll(L, {}).find((f) => f.id === 'fixed-overhead');
    assert.ok(fixed, 'fixed overhead is reported');
    assert.doesNotMatch(fixed.fix, /never called/);
  });
