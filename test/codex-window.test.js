// Codex context-window resets (review round 4, R4-L4). On ContextWindowExceeded Codex overwrites the
// cumulative totals with {total_tokens: <window>, everything else 0}
// (codex-rs/protocol/src/protocol.rs, TokenUsageInfo::fill_to_context_window). That snapshot is not
// a response, and a sub-agent replaying such a parent must not take it as the end of the replay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseCodexSession } from '../src/codex.js';
import { attribute } from '../src/attribute.js';
import { writeJsonl, tmp } from './review/helpers.js';

const BASE = Date.parse('2026-12-01T09:00:00Z');
const iso = (sec) => new Date(BASE + sec * 1000).toISOString();
const cx = (type, payload, sec) => ({ timestamp: iso(sec), type, payload });
const zero = () => ({ input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 });

test('codex: a thread that hits its own context window: the reset is not a request, totals stay exact', async () => {
  const id = '019ae003-0000-7000-8000-00000000000a';
  const L = [cx('session_meta', { id, timestamp: iso(0), cwd: '/w/app', cli_version: '0.131.0' }, 0), cx('turn_context', { cwd: '/w/app', model: 'gpt-5.1-codex' }, 1)];
  const tot = zero();
  let sum = 0, sec = 2;
  const respond = (input, cached, output) => {
    sec += 3;
    const u = { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output };
    for (const k of Object.keys(tot)) tot[k] += u[k];
    L.push(cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(400) }] }, sec));
    L.push(cx('event_msg', { type: 'token_count', info: { total_token_usage: { ...tot }, last_token_usage: u, model_context_window: 272000 } }, sec));
    sum += input + output;
  };
  respond(100000, 0, 300);
  respond(150000, 100000, 300);
  // the window reset: totals filled to the window, last usage {total_tokens: delta}
  for (const k of Object.keys(tot)) tot[k] = 0;
  tot.total_tokens = 272000;
  L.push(cx('event_msg', { type: 'token_count', info: { total_token_usage: { ...tot }, last_token_usage: { ...zero(), total_tokens: 21400 }, model_context_window: 272000 } }, sec + 1));
  respond(40000, 30000, 200);
  const f = writeJsonl(join(tmp('bw-cxw-'), `rollout-2026-12-01T09-00-00-${id}.jsonl`), L);
  const s = await parseCodexSession(f);
  assert.equal(s.calls.length, 3);
  const A = attribute(s);
  assert.equal(A.totals.all, sum);
  assert.equal(A.causes.reduce((a, c) => a + c.tokens, 0), sum);
});
