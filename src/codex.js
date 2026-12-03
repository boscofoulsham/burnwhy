// Codex CLI rollout reader. BEST EFFORT: OpenAI does not document the rollout file as a stable
// format, and says transcripts may change over time (https://developers.openai.com/codex/hooks).
//
// WHERE: ~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl, plus
// ~/.codex/archived_sessions/; $CODEX_HOME moves ~/.codex.
//   https://lin-guanguo.github.io/llm-memory-research/agent-cli/codex-session-files/
//
// LINE SHAPE: {timestamp, type, payload}, type in session_meta | turn_context | response_item |
// event_msg | compacted. Field names below are checked against the Rust source of the format,
// openai/codex codex-rs/protocol/src/protocol.rs and models.rs (main branch, fetched 2026-12-01):
//   - event_msg payload {type:"token_count", info:{total_token_usage, last_token_usage,
//     model_context_window}, rate_limits}; TokenUsage = {input_tokens, cached_input_tokens,
//     cache_write_input_tokens (newer), output_tokens, reasoning_output_tokens, total_tokens}.
//     cached_input_tokens is a subset of input_tokens (TokenUsage::non_cached_input = input - cached).
//   - newer builds also write {type:"token_usage_record", payload:{usage, response_id, model}}
//     once per response; when present we use those and ignore token_count (same rule as codeburn's
//     docs/providers/codex.md "Usage-source handover").
//   - response_item payloads: message{role, content:[{type:input_text|output_text, text}]},
//     reasoning{summary:[{text}], encrypted_content}, function_call{name, arguments, call_id},
//     function_call_output{call_id, output: string | [content items]}, custom_tool_call{name, input,
//     call_id}, custom_tool_call_output, local_shell_call{action:{command:[...]}}, web_search_call.
//   - token_count re-emits identical info several times per response; identical totals are skipped.
//
// SUB-AGENTS AND FORKS: a spawned sub-agent or a fork gets its own rollout that starts by replaying
// the parent's history, token_count events included. SessionMeta names the parent: forked_from_id,
// parent_thread_id, or source.subagent.thread_spawn.parent_thread_id, with agent_role and
// agent_nickname for sub-agents (protocol.rs, SessionMeta and SubAgentSource::ThreadSpawn). The
// replayed items are real context for the child, but their usage belongs to the parent, so usage
// events are skipped while the replay lasts. The replay rule is codeburn's
// (docs/providers/codex.md, "Forks and replayed history"; CHANGELOG 0.9.25): events stamped before
// the child's session_meta are replay, and so is a re-stamped burst right after it, each event
// within one second of the previous one. A cumulative snapshot lower than the highest replayed one
// also ends the replay (the parent's totals only grow, so it is the child's own), unless it is the
// reset Codex writes when a thread hits its context window (see the token_count case). Cumulative
// token_count snapshots are also keyed by <parent or own id>:<totals>, so an exact replay that
// escapes the burst rule is still counted once when several rollouts are read together (--days).

import { readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { readJsonl, readFirstObject } from './jsonl.js';
import { mediaOf, addMedia } from './images.js';
import { newSession, touchTime, pushItem, makeItem, nn, shortPath, commandLabel, shellReadPath, mcpServerOf, clean } from './session.js';

export function codexHome(env = process.env) {
  return env.CODEX_HOME || join(env.HOME || env.USERPROFILE || homedir(), '.codex');
}

function dirents(d) {
  try {
    return readdirSync(d, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function listCodexSessions(env = process.env) {
  const home = codexHome(env);
  const out = [];
  const add = (p, name) => {
    try {
      const st = statSync(p);
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name);
      out.push({ agent: 'codex', path: p, id: m ? m[1] : name.replace(/\.jsonl$/, ''), project: null, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      /* vanished */
    }
  };
  const sessions = join(home, 'sessions');
  for (const y of dirents(sessions)) {
    if (!y.isDirectory() || !/^\d{4}$/.test(y.name)) continue;
    for (const m of dirents(join(sessions, y.name))) {
      if (!m.isDirectory() || !/^\d{2}$/.test(m.name)) continue;
      for (const d of dirents(join(sessions, y.name, m.name))) {
        if (!d.isDirectory() || !/^\d{2}$/.test(d.name)) continue;
        const dir = join(sessions, y.name, m.name, d.name);
        for (const f of dirents(dir)) if (f.isFile() && /^rollout-.*\.jsonl$/.test(f.name)) add(join(dir, f.name), f.name);
      }
    }
  }
  const arch = join(home, 'archived_sessions');
  for (const f of dirents(arch)) if (f.isFile() && /^rollout-.*\.jsonl$/.test(f.name)) add(join(arch, f.name), f.name);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** The cwd recorded in the rollout's session_meta line, or null. */
export async function codexSessionCwd(path) {
  return (await codexSessionMeta(path)).cwd;
}

/** Who a rollout belongs to: its parent thread when it is a sub-agent or a fork. */
export function metaInfo(p) {
  if (!p || typeof p !== 'object') return { id: null, cwd: null, parentId: null, kind: null, role: null };
  const spawn = p.source && typeof p.source === 'object' && p.source.subagent && typeof p.source.subagent === 'object' ? p.source.subagent.thread_spawn : null;
  const spawnParent = spawn && typeof spawn === 'object' ? spawn.parent_thread_id : null;
  const parent = p.parent_thread_id || spawnParent || null;
  const kind = parent ? 'subagent' : p.forked_from_id ? 'fork' : null;
  const role = p.agent_role || p.agent_nickname || (spawn && (spawn.agent_role || spawn.agent_type || spawn.agent_nickname)) || null;
  return {
    id: p.id ? String(p.id) : null,
    cwd: typeof p.cwd === 'string' ? p.cwd : null,
    parentId: parent ? String(parent) : p.forked_from_id ? String(p.forked_from_id) : null,
    kind,
    role: role ? clean(role) : null,
  };
}

export async function codexSessionMeta(path) {
  const first = await readFirstObject(path);
  return metaInfo(first && first.type === 'session_meta' ? first.payload : null);
}

// images are counted in tokens from their pixel size, outside the characters (src/images.js);
// Codex keeps them in the rollout as data URLs (input_image.image_url)
function mediaIn(content) {
  if (!Array.isArray(content)) return null;
  let m = null;
  for (const c of content) if (c && (c.type === 'input_image' || c.type === 'image')) m = addMedia(m, mediaOf(c));
  return m;
}

function textChars(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const c of content) {
    if (!c) continue;
    if (typeof c === 'string') n += c.length;
    else if (typeof c.text === 'string') n += c.text.length;
  }
  return n;
}

function firstText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) for (const c of content) if (c && typeof c.text === 'string') return c.text;
  return '';
}

function parseArgs(a) {
  if (a && typeof a === 'object') return a;
  try {
    return JSON.parse(a);
  } catch {
    return {};
  }
}

function usageToCall(u) {
  const input = nn(u.input_tokens);
  const cached = Math.min(nn(u.cached_input_tokens), input);
  const write = Math.min(nn(u.cache_write_input_tokens), input - cached);
  return { fresh: input - cached - write, write5m: write, write1h: 0, read: cached, output: nn(u.output_tokens) };
}

export async function parseCodexSession(path, opts = {}) {
  const s = newSession('codex', path);
  const calls = new Map(); // call_id -> {name, args}
  let model = null;
  let lastTotal = null;
  let useRecords = false;
  let outputMark = null; // timeline index of the first model-output item since the last call
  // response ids are deduped even within one rollout: forks replay their parent's records
  const seen = opts.seenMsgIds || new Set();
  let itemsSinceCount = false;
  // replay of a parent's history at the start of a sub-agent or fork rollout (see top of file)
  let replay = null; // { metaMs, lastMs } while replaying
  const inReplay = (ts) => {
    if (!replay) return false;
    const ms = ts ? Date.parse(ts) : NaN;
    if (!Number.isFinite(ms)) return true;
    if (ms < replay.metaMs) return true;
    if (ms - replay.lastMs <= 1000) {
      replay.lastMs = ms;
      return true;
    }
    replay = null;
    return false;
  };

  const markOutput = () => {
    if (outputMark === null) outputMark = s.timeline.length;
  };
  const addCall = (u, id, ts, m) => {
    if (id) {
      if (seen.has(id)) {
        s.duplicateCalls++;
        return;
      }
      seen.add(id);
    }
    const c = usageToCall(u);
    const mm = clean(m || model || 'unknown');
    s.calls.push({ ts, model: mm, ...c, id: id || null, shape: 'codex' });
    s.models.add(mm);
    const ev = { t: 'call', c: s.calls.length - 1 };
    // The usage event is written after the response's own output items; the call's input is
    // everything before those, so insert the call where the output began.
    if (outputMark !== null && outputMark <= s.timeline.length) s.timeline.splice(outputMark, 0, ev);
    else s.timeline.push(ev);
    outputMark = null;
  };

  let errors = 0;
  const r = await readJsonl(path, (o) => {
    try {
      handle(o);
    } catch {
      errors++;
    }
  });
  function handle(o) {
    const ts = o.timestamp ?? null;
    if (ts) touchTime(s, ts);
    const p = o.payload && typeof o.payload === 'object' ? o.payload : {};
    let replayed = o.type !== 'session_meta' && inReplay(ts);
    switch (o.type) {
      case 'session_meta': {
        if (!s.id && p.id) s.id = String(p.id);
        const meta = metaInfo(p);
        if (meta.kind && !s.parentId) {
          s.parentId = meta.parentId;
          s.childKind = meta.kind;
          if (meta.role) s.description = meta.role;
          const ms = Date.parse(p.timestamp || ts || '');
          if (Number.isFinite(ms)) replay = { metaMs: ms, lastMs: ms };
        }
        if (typeof p.cwd === 'string') s.cwd = p.cwd;
        if (p.cli_version) s.version = String(p.cli_version);
        const instr = typeof p.instructions === 'string' ? p.instructions : typeof p.base_instructions === 'string' ? p.base_instructions : p.base_instructions && typeof p.base_instructions.text === 'string' ? p.base_instructions.text : '';
        if (instr) {
          const i = makeItem(s, { cat: 'system', group: 'system prompt', label: 'System prompt', chars: instr.length, ts });
          s.shapes.set('codex', [i]);
          s.timeline.push({ t: 'shape', hash: 'codex' });
        }
        return;
      }
      case 'turn_context':
        if (typeof p.model === 'string') model = p.model;
        if (typeof p.cwd === 'string' && !s.cwd) s.cwd = p.cwd;
        return;
      case 'compacted': {
        const ev = { t: 'compact', ts, preTokens: 0, trigger: 'auto' };
        s.timeline.push(ev);
        s.compactions.push(ev);
        const msg = typeof p.message === 'string' ? p.message : '';
        if (msg) pushItem(s, { cat: 'compact_summary', group: 'summary', label: 'Compaction summaries', chars: msg.length, ts });
        return;
      }
      case 'token_usage_record': {
        if (p.usage && typeof p.usage === 'object' && Number.isFinite(Number(p.usage.input_tokens))) {
          useRecords = true;
          if (replayed) {
            s.replayedCalls++; // the parent's response: counted from the parent's own rollout
            return;
          }
          addCall(p.usage, p.response_id ? `codex:${p.response_id}` : null, ts, p.model);
        }
        return;
      }
      case 'event_msg': {
        if (p.type !== 'token_count' || useRecords) return;
        const info = p.info;
        if (!info || !info.last_token_usage) return;
        // Codex re-emits the same count several times. With a cumulative total that is easy to
        // spot; without one, an identical last_token_usage is only a repeat if no new items
        // arrived in between (two genuinely equal responses must both count).
        const tot = info.total_token_usage ? 'T' + JSON.stringify(info.total_token_usage) : 'L' + JSON.stringify(info.last_token_usage);
        if (tot === lastTotal && (tot[0] === 'T' || !itemsSinceCount)) return;
        lastTotal = tot;
        itemsSinceCount = false;
        // a cumulative snapshot identifies one response of one thread family across rollouts
        const key = tot[0] === 'T' ? `codex:${s.parentId || s.id || path}:${tot.slice(1)}` : null;
        // The parent's cumulative totals never go down, so a snapshot below the highest replayed one
        // is the child's own usage starting from zero, whatever its timestamp says (a clock that
        // stepped back can stamp it before session_meta). That ends the replay.
        // One exception: when a thread hits its context window, Codex overwrites the totals with
        // {total_tokens: <window>, everything else 0} and later responses add to that
        // (codex-rs/protocol/src/protocol.rs, TokenUsageInfo::fill_to_context_window, called via
        // set_total_tokens_full on ContextWindowExceeded). Such a reset is not a response, and
        // during a replay it restarts the parent's totals instead of ending the replay.
        const tu = info.total_token_usage;
        const tt = tu ? Number(tu.total_tokens) : NaN;
        const reset = !!tu && tt > 0 && ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens'].every((k) => !nn(tu[k]));
        if (replayed && replay && Number.isFinite(tt)) {
          if (reset) replay.maxTotal = tt;
          else if (replay.maxTotal != null && tt < replay.maxTotal) {
            replay = null;
            replayed = false;
          } else replay.maxTotal = Math.max(replay.maxTotal ?? 0, tt);
        }
        if (reset) return;
        if (replayed) {
          s.replayedCalls++;
          return;
        }
        addCall(info.last_token_usage, key, ts, null);
        return;
      }
      case 'response_item':
        itemsSinceCount = true;
        return responseItem(p, ts);
      default:
        return;
    }
  }

  function responseItem(p, ts) {
    switch (p.type) {
      case 'message': {
        const chars = textChars(p.content);
        const media = mediaIn(p.content);
        if (p.role === 'assistant') {
          markOutput();
          pushItem(s, { cat: 'reply', group: 'replies', label: 'Model replies and thinking kept in context', chars, ts });
        } else {
          const t = firstText(p.content).trimStart();
          if (p.role === 'developer' || p.role === 'system' || /^<(environment_context|user_instructions|permissions|collaboration_mode|INSTRUCTIONS)/.test(t) || t.startsWith('# AGENTS.md')) {
            const agentsMd = /AGENTS\.md|<user_instructions>/.test(t.slice(0, 200));
            pushItem(s, { cat: 'instructions', group: agentsMd ? 'AGENTS.md' : 'reminders', label: agentsMd ? 'AGENTS.md and other instruction files' : 'System reminders and injected context', chars, ts });
          } else {
            s.timeline.push({ t: 'prompt', ts });
            pushItem(s, { cat: 'prompt', group: 'prompts', label: 'Your messages (text, images, pastes)', chars, media, ts });
          }
        }
        return;
      }
      case 'reasoning': {
        markOutput();
        const sum = Array.isArray(p.summary) ? p.summary.reduce((n, x) => n + (x && typeof x.text === 'string' ? x.text.length : 0), 0) : 0;
        pushItem(s, { cat: 'reply', group: 'replies', label: 'Model replies and thinking kept in context', chars: sum, ts });
        return;
      }
      case 'function_call':
      case 'custom_tool_call':
      case 'local_shell_call': {
        markOutput();
        const name = p.name || (p.type === 'local_shell_call' ? 'local_shell' : '(tool)');
        const args = p.type === 'function_call' ? parseArgs(p.arguments) : p.type === 'local_shell_call' ? { command: p.action && p.action.command } : { input: p.input };
        if (p.call_id) calls.set(p.call_id, { name, args });
        const cmd = args.command ?? args.cmd ?? null;
        const mcp = mcpServerOf(name);
        const rp = cmd ? shellReadPath(cmd) : null;
        s.toolCalls.push({ name, ts, command: cmd ? (Array.isArray(cmd) ? cmd.join(' ') : String(cmd)) : null, path: rp ? shortPath(rp, s.cwd) : null, server: mcp ? mcp.server : null });
        const chars = (typeof p.arguments === 'string' ? p.arguments.length : 0) + (typeof p.input === 'string' ? p.input.length : 0) + (p.action ? JSON.stringify(p.action).length : 0);
        pushItem(s, { cat: 'tool_input', group: `Tool calls: ${name}`, label: `Tool calls: ${name}`, chars, ts, tool: name });
        return;
      }
      case 'web_search_call':
        markOutput();
        pushItem(s, { cat: 'web', group: 'web_search', label: 'Web: web_search', chars: JSON.stringify(p.action || {}).length, ts, tool: 'web_search' });
        return;
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'mcp_tool_call_output': {
        const call = calls.get(p.call_id) || { name: p.name || '(unknown tool)', args: {} };
        const out = p.output;
        let chars = typeof out === 'string' ? out.length : Array.isArray(out) ? textChars(out) : out ? JSON.stringify(out).length : 0;
        const media = mediaIn(out);
        const name = call.name;
        const cmd = call.args.command ?? call.args.cmd ?? null;
        const mcp = mcpServerOf(name) || (p.type === 'mcp_tool_call_output' ? { server: String(p.server || name).split('__')[0], tool: name } : null);
        if (cmd && /shell|exec|local_shell/.test(name)) {
          const rp = shellReadPath(cmd);
          if (rp) {
            const path = shortPath(rp, s.cwd);
            pushItem(s, { cat: 'read', group: path, label: `Read ${path}`, chars, media, ts, tool: name, path });
          } else {
            const lbl = commandLabel(cmd);
            pushItem(s, { cat: 'shell', group: lbl, label: `Shell: ${lbl}`, chars, media, ts, tool: name, command: Array.isArray(cmd) ? cmd.join(' ') : String(cmd) });
          }
        } else if (mcp) {
          pushItem(s, { cat: 'mcp_out', group: `${mcp.server}:${mcp.tool}`, label: `MCP output: ${mcp.server} ${mcp.tool}`, chars, media, ts, tool: name, server: mcp.server });
        } else {
          pushItem(s, { cat: 'other_tool', group: name, label: `Tool output: ${name}`, chars, media, ts, tool: name });
        }
        return;
      }
      default:
        return;
    }
  }

  s.badLines = r.bad + errors;
  s.badLast = r.badLast;
  if (!s.id) s.id = basename(path).replace(/\.jsonl$/, '');
  return s;
}

/**
 * Sub-agent rollouts spawned by the given thread (and by their own sub-agents), parsed with the
 * shared seen-set so their replay of the parent is skipped. Only rollouts written after the parent
 * started are opened.
 */
export async function codexSubagents(parent, env = process.env, opts = {}, depth = 0, visited = new Set()) {
  if (!parent.id || depth > 3 || visited.has(parent.id)) return [];
  visited.add(parent.id);
  const since = parent.start ? parent.start - 60000 : 0;
  const list = opts.list || listCodexSessions(env);
  const out = [];
  for (const ref of list) {
    if (ref.mtimeMs < since || ref.path === parent.file) continue;
    const meta = await codexSessionMeta(ref.path);
    if (meta.kind !== 'subagent' || meta.parentId !== parent.id) continue;
    const sub = await parseCodexSession(ref.path, { seenMsgIds: opts.seenMsgIds });
    sub.agentId = sub.id;
    sub.description = sub.description || `sub-agent ${String(sub.id).slice(0, 8)}`;
    sub.subagents = await codexSubagents(sub, env, { ...opts, list }, depth + 1, visited);
    out.push(sub);
  }
  return out;
}
