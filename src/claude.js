// Claude Code session reader.
//
// WHERE (official docs, https://code.claude.com/docs/en/claude-directory, "Application data"):
//   ~/.claude/projects/<project>/<session>.jsonl            the transcript
//   ~/.claude/projects/<project>/<session>/subagents/       subagent transcripts, same format
//   ~/.claude/projects/<project>/<session>/tool-results/    large tool outputs spilled to files
// <project> is the working directory with every character other than letters and digits
// replaced by "-" (same page, "Session scratchpad directory"). CLAUDE_CONFIG_DIR moves ~/.claude.
//
// LINE SHAPE. Anthropic does not publish a schema; these fields are the ones observed in real
// files and described by third parties:
//   - envelope {type, sessionId, uuid, parentUuid, timestamp, cwd, version, isSidechain}, and
//     message.usage on assistant lines holds input_tokens / cache_creation_input_tokens /
//     cache_read_input_tokens / output_tokens:
//     https://frederick-douglas-pearce.github.io/blog/2026/reading-a-claude-code-session-line-by-line/
//   - usage fields mean exactly what the Messages API says; total input =
//     input_tokens + cache_creation_input_tokens + cache_read_input_tokens, and the 5m/1h split
//     lives in usage.cache_creation.ephemeral_5m_input_tokens / ephemeral_1h_input_tokens:
//     https://platform.claude.com/docs/en/build-with-claude/prompt-caching
//   - one line per content block, all lines of a response share message.id and (since v2.1.97/98,
//     CHANGELOG "per-block entries now carry the final token usage") carry the same final usage,
//     so usage is counted once per message.id: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
//     (codeburn and ccusage dedupe the same way).
//   - compaction writes {type:"system", subtype:"compact_boundary", compactMetadata:{trigger, preTokens}}
//     followed by a user line with isCompactSummary:true:
//     https://dev.to/rigby_/what-actually-happens-when-you-run-compact-in-claude-code-3kl9
//   - v2.1.300+ also records each request's system prompt and tools (CHANGELOG 2.1.300) as
//     deduplicated {type:"api-request-shape", shapeHash, shape:{system:[{type,text}], tools:[...]}}
//     lines referenced by per-call {type:"api-request", shapeHash, ...} lines. Shape confirmed against
//     v2.1.316 by https://github.com/delexw/claude-code-trace (src-tauri/src/parser/entry.rs, issue #360).
//     Also checked in the shipped Claude Code 2.1.333 bundle: the writer emits
//     {type:"api-request-shape", sessionId, agentId?, shapeHash, timestamp, version, shape} with
//     shape = {system, tools} minus cache_control, skips the shape when system+tools exceed a size
//     cap ("shape_too_large"), and writes compact_boundary with compactMetadata {trigger, preTokens}.
//     Older builds (2.1.266+) write an attachment {type:"prompt_snapshot", systemPrompt:[...], tools:[...]}
//     and injected context as attachments with rendered:[{content}]:
//     https://github.com/flolefebvre/claude-convo-analyzer/issues/213
//   - Claude Code before 2.1.307 wrote placeholder usage on streamed subagent messages
//     (CHANGELOG 2.1.307), so subagent output tokens from older versions are understated.

import { readdirSync, statSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { readJsonl } from './jsonl.js';
import {
  newSession, touchTime, pushItem, makeItem, pushCall, nn, shortPath,
  commandLabel, shellReadPath, mcpServerOf, clean,
} from './session.js';

export function claudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || env.USERPROFILE || homedir(), '.claude');
}

export function encodeProjectDir(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** All top-level session files: [{path, id, project, mtimeMs, size}] */
export function listClaudeSessions(env = process.env, { projectDir } = {}) {
  const base = join(claudeConfigDir(env), 'projects');
  const dirs = projectDir ? [join(base, projectDir)] : safeReaddir(base).filter((d) => d.isDirectory()).map((d) => join(base, d.name));
  const out = [];
  for (const dir of dirs) {
    for (const e of safeReaddir(dir)) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      const p = join(dir, e.name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      out.push({ agent: 'claude', path: p, id: e.name.slice(0, -'.jsonl'.length), project: basename(dir), mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function sessionsForCwd(cwd, env = process.env) {
  return listClaudeSessions(env, { projectDir: encodeProjectDir(cwd) });
}

function subagentFiles(sessionPath) {
  const dir = join(sessionPath.slice(0, -'.jsonl'.length), 'subagents');
  const out = [];
  const walk = (d, depth) => {
    if (depth > 4) return;
    for (const e of safeReaddir(d)) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  if (existsSync(dir)) walk(dir, 0);
  return out.sort();
}

/** The cwd recorded in the first lines of a transcript (most lines carry it), or null. */
export async function peekClaudeCwd(path, maxLines = 30) {
  const { createReadStream } = await import('node:fs');
  const { createInterface } = await import('node:readline');
  const stream = createReadStream(path, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of rl) {
      if (++n > maxLines) break;
      if (!line.includes('"cwd"')) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o.cwd === 'string') return o.cwd;
      } catch {
        /* partial line */
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return null;
}

// ---------- content sizing ----------

// An image block's token cost depends on its pixel size, which the transcript does not give
// us directly. Anthropic's vision docs put a ~1.15 megapixel image at ~1,600 tokens; we count
// every image as that, expressed in characters at the default 4 chars/token.
export const IMAGE_CHARS = 6400;

export function blockChars(b) {
  if (b == null) return 0;
  if (typeof b === 'string') return b.length;
  switch (b.type) {
    case 'text':
      return (b.text || '').length;
    case 'image':
    case 'document':
      return IMAGE_CHARS;
    case 'thinking':
      return (b.thinking || '').length;
    case 'redacted_thinking':
      return (b.data || '').length;
    case 'tool_reference':
      return (b.tool_name || b.name || '').length;
    case 'tool_use':
    case 'server_tool_use':
      return safeLen(b.input) + (b.name || '').length;
    case 'tool_result':
      return contentChars(b.content);
    default:
      return safeLen(b);
  }
}

export function contentChars(content) {
  if (content == null) return 0;
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) return content.reduce((n, b) => n + blockChars(b), 0);
  return blockChars(content);
}

function safeLen(v) {
  if (v == null) return 0;
  if (typeof v === 'string') return v.length;
  try {
    return JSON.stringify(v).length;
  } catch {
    return 0;
  }
}

const LISTING_ATTACHMENTS = new Set(['skill_listing', 'agent_listing_delta', 'mcp_instructions_delta', 'deferred_tools_delta']);

// ---------- parser ----------

class ClaudeParser {
  constructor(file, { routeSidechains, seenMsgIds }) {
    this.s = newSession('claude', file);
    this.routeSidechains = routeSidechains;
    this.seenMsgIds = seenMsgIds || null;
    this.msgCalls = new Map(); // message id -> call index
    this.blockSeen = new Set();
    this.toolUses = new Map(); // tool_use id -> {name, input}
    this.sidechains = new Map(); // agentId -> ClaudeParser (old-style in-file sidechains)
    this.agentLinks = new Map(); // agentId -> {description, toolUseId}
    this.currentShape = null;
  }

  handle(o) {
    if (this.routeSidechains && o.isSidechain === true) {
      const key = o.agentId || 'sidechain';
      let p = this.sidechains.get(key);
      if (!p) {
        p = new ClaudeParser(this.s.file, { routeSidechains: false, seenMsgIds: this.seenMsgIds });
        p.s.agentId = key;
        this.sidechains.set(key, p);
      }
      p.handle(o);
      return;
    }
    const s = this.s;
    if (o.sessionId && !s.id) s.id = o.sessionId;
    if (o.cwd && !s.cwd) s.cwd = o.cwd;
    if (o.version) s.version = o.version;
    if (o.agentId && !s.agentId && !this.routeSidechains) s.agentId = o.agentId;
    const ts = o.timestamp ?? null;
    if (ts) touchTime(s, ts);

    switch (o.type) {
      case 'assistant':
        return this.assistant(o, ts);
      case 'user':
        return this.user(o, ts);
      case 'system':
        if (o.subtype === 'compact_boundary') {
          const m = o.compactMetadata || {};
          const ev = { t: 'compact', ts, preTokens: nn(m.preTokens), trigger: m.trigger || null };
          s.timeline.push(ev);
          s.compactions.push(ev);
        }
        return;
      case 'attachment':
        return this.attachment(o, ts);
      case 'api-request-shape':
        if (o.shapeHash && o.shape) this.registerShape(o.shapeHash, o.shape.system, o.shape.tools, ts);
        return;
      case 'api-request':
        if (o.shapeHash && s.shapes.has(o.shapeHash) && this.currentShape !== o.shapeHash) {
          this.currentShape = o.shapeHash;
          s.timeline.push({ t: 'shape', hash: o.shapeHash });
        }
        return;
      default:
        return; // file-history-snapshot, permission-mode, progress, summary, api-request-blob, ...
    }
  }

  registerShape(hash, system, tools, ts) {
    const s = this.s;
    if (!s.shapes.has(hash)) {
      const idx = [];
      const sysChars = Array.isArray(system)
        ? system.reduce((n, b) => n + (typeof b === 'string' ? b.length : (b && b.text ? b.text.length : 0)), 0)
        : typeof system === 'string' ? system.length : 0;
      if (sysChars) idx.push(makeItem(s, { cat: 'system', group: 'system prompt', label: 'System prompt', chars: sysChars, ts }));
      for (const t of Array.isArray(tools) ? tools : []) {
        if (!t || typeof t !== 'object') continue;
        const name = t.name || '(tool)';
        const mcp = mcpServerOf(name);
        // Deferred tools (MCP tool search) are sent as names only until Claude loads them:
        // https://code.claude.com/docs/en/mcp ("Scale with MCP tool search").
        const deferred = t.defer_loading === true;
        const chars = deferred ? name.length + 16 : safeLen(t);
        if (mcp) idx.push(makeItem(s, { cat: 'mcp_tools', group: mcp.server, label: `MCP tool definitions: ${mcp.server}`, chars, ts, server: mcp.server, tool: name, deferred }));
        else idx.push(makeItem(s, { cat: 'tools', group: 'built-in', label: 'Built-in tool definitions', chars, ts, tool: name, deferred }));
      }
      s.shapes.set(hash, idx);
    }
    if (this.currentShape !== hash) {
      this.currentShape = hash;
      s.timeline.push({ t: 'shape', hash });
    }
  }

  assistant(o, ts) {
    const s = this.s;
    const msg = o.message;
    if (!msg || typeof msg !== 'object') return;
    if (msg.model === '<synthetic>' || o.isApiErrorMessage) return; // local error stubs, never billed
    const id = msg.id || o.requestId || o.uuid || null;
    const u = msg.usage;
    if (u && typeof u === 'object' && id) {
      const write = nn(u.cache_creation_input_tokens);
      const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
      let w1h = cc ? nn(cc.ephemeral_1h_input_tokens) : 0;
      let w5m = cc ? nn(cc.ephemeral_5m_input_tokens) : 0;
      // Older builds reported only the total; some reported only the nested split (CHANGELOG 2.1.152).
      const totalWrite = Math.max(write, w1h + w5m);
      if (w1h + w5m < totalWrite) w5m += totalWrite - (w1h + w5m);
      const usage = { fresh: nn(u.input_tokens), write5m: w5m, write1h: w1h, read: nn(u.cache_read_input_tokens), output: nn(u.output_tokens) };
      if (this.msgCalls.has(id)) {
        // later block of the same response: keep the latest (final) usage
        const c = s.calls[this.msgCalls.get(id)];
        if (c) Object.assign(c, usage);
      } else if (this.seenMsgIds && this.seenMsgIds.has(id)) {
        s.duplicateCalls++; // copied into this file from another session (fork/resume): counted there
        this.msgCalls.set(id, -1);
      } else {
        if (this.seenMsgIds) this.seenMsgIds.add(id);
        const c = pushCall(s, { ts, model: msg.model, id, ...usage });
        s.calls[c].shape = this.currentShape;
        this.msgCalls.set(id, c);
      }
    }
    const content = Array.isArray(msg.content) ? msg.content : typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : [];
    content.forEach((b) => {
      if (!b || typeof b !== 'object') return;
      // each block normally has its own line; skip a block we have already seen for this
      // message (some builds repeat earlier blocks on later lines)
      const body = b.text ?? b.thinking ?? b.data ?? '';
      const key = `${id}:${b.type}:${b.id || `${blockChars(b)}:${String(body).slice(0, 120)}:${String(body).slice(-40)}`}`;
      if (this.blockSeen.has(key)) return;
      this.blockSeen.add(key);
      if (b.type === 'tool_use' || b.type === 'server_tool_use') {
        const name = b.name || '(tool)';
        const input = b.input && typeof b.input === 'object' ? b.input : {};
        if (b.id) this.toolUses.set(b.id, { name, input });
        const mcp = mcpServerOf(name);
        const path = input.file_path || input.notebook_path || input.path || ((name === 'Bash' || name === 'PowerShell') ? shellReadPath(input.command) : null) || null;
        s.toolCalls.push({ name, ts, path: path ? shortPath(path, s.cwd) : null, command: typeof input.command === 'string' ? input.command : null, server: mcp ? mcp.server : null });
        let label = `Tool calls: ${name}`;
        if ((name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') && path) label = `${name} ${shortPath(path, s.cwd)}`;
        pushItem(s, { cat: 'tool_input', group: label, label, chars: blockChars(b), ts, tool: name, path: path ? shortPath(path, s.cwd) : null });
      } else if (b.type === 'text' || b.type === 'thinking' || b.type === 'redacted_thinking') {
        pushItem(s, { cat: 'reply', group: 'replies', label: 'Model replies and thinking kept in context', chars: blockChars(b), ts });
      } else {
        pushItem(s, { cat: 'reply', group: 'replies', label: 'Model replies and thinking kept in context', chars: blockChars(b), ts });
      }
    });
  }

  user(o, ts) {
    const s = this.s;
    const msg = o.message;
    if (!msg) return;
    const content = msg.content;
    if (o.isCompactSummary) {
      pushItem(s, { cat: 'compact_summary', group: 'summary', label: 'Compaction summaries', chars: contentChars(content), ts });
      return;
    }
    if (typeof content === 'string') {
      this.userText(content, o, ts);
      return;
    }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_result') this.toolResult(b, o, ts);
      else if (b.type === 'text') this.userText(b.text || '', o, ts);
      else pushItem(s, { cat: 'prompt', group: 'prompts', label: 'Your messages (text, images, pastes)', chars: blockChars(b), ts });
    }
  }

  userText(text, o, ts) {
    const s = this.s;
    const t = text.trimStart();
    if (o.isMeta || t.startsWith('<system-reminder>') || t.startsWith('<local-command-') || t.startsWith('Caveat:')) {
      const claudeMd = /Contents of [^\n]*CLAUDE(\.local)?\.md/.test(t);
      pushItem(s, { cat: 'instructions', group: claudeMd ? 'CLAUDE.md' : 'reminders', label: claudeMd ? 'CLAUDE.md (injected into the conversation)' : 'System reminders and injected context', chars: text.length, ts });
      return;
    }
    s.timeline.push({ t: 'prompt', ts });
    pushItem(s, { cat: 'prompt', group: 'prompts', label: 'Your messages (text, images, pastes)', chars: text.length, ts });
  }

  toolResult(b, o, ts) {
    const s = this.s;
    const use = this.toolUses.get(b.tool_use_id) || { name: '(unknown tool)', input: {} };
    const name = use.name;
    const input = use.input || {};
    const chars = contentChars(b.content);
    const mcp = mcpServerOf(name);
    const base = { chars, ts, tool: name };
    if (name === 'Read' || name === 'NotebookRead') {
      const p = shortPath(input.file_path || input.notebook_path || '(file)', s.cwd);
      pushItem(s, { ...base, cat: 'read', group: p, label: `Read ${p}`, path: p });
    } else if ((name === 'Bash' || name === 'PowerShell') && shellReadPath(input.command)) {
      const p = shortPath(shellReadPath(input.command), s.cwd);
      pushItem(s, { ...base, cat: 'read', group: p, label: `Read ${p}`, path: p, command: input.command });
    } else if (name === 'Bash' || name === 'BashOutput' || name === 'PowerShell') {
      const cmd = input.command || '';
      const lbl = name === 'BashOutput' ? 'background shell output' : commandLabel(cmd);
      pushItem(s, { ...base, cat: 'shell', group: lbl, label: `Shell: ${lbl}`, command: typeof cmd === 'string' ? cmd : null });
    } else if (name === 'Grep' || name === 'Glob' || name === 'LS') {
      pushItem(s, { ...base, cat: 'search', group: name, label: `Search results: ${name}` });
    } else if (name === 'WebFetch' || name === 'WebSearch') {
      pushItem(s, { ...base, cat: 'web', group: name, label: `Web: ${name}` });
    } else if (name === 'Task' || name === 'Agent') {
      const tur = o.toolUseResult && typeof o.toolUseResult === 'object' ? o.toolUseResult : {};
      const desc = input.description || input.subagent_type || 'subagent';
      if (tur.agentId) this.agentLinks.set(String(tur.agentId), { description: desc, type: input.subagent_type || tur.agentType || null });
      pushItem(s, { ...base, cat: 'subagent_result', group: 'reports', label: 'Subagent reports returned to the main thread' });
    } else if (mcp) {
      pushItem(s, { ...base, cat: 'mcp_out', group: `${mcp.server}:${mcp.tool}`, label: `MCP output: ${mcp.server} ${mcp.tool}`, server: mcp.server });
    } else {
      pushItem(s, { ...base, cat: 'other_tool', group: name, label: `Tool output: ${name}` });
    }
  }

  attachment(o, ts) {
    const s = this.s;
    const a = o.attachment;
    if (!a || typeof a !== 'object') return;
    const type = String(a.type || 'attachment');
    if (type === 'prompt_snapshot') {
      const hash = `snapshot:${safeLen(a.systemPrompt)}:${safeLen(a.tools)}`;
      const tools = Array.isArray(a.tools) ? a.tools.map((t) => (t && t.schema && !t.input_schema ? { ...t, input_schema: t.schema, schema: undefined } : t)) : [];
      this.registerShape(hash, Array.isArray(a.systemPrompt) ? a.systemPrompt.filter((x) => x !== '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__') : a.systemPrompt, tools, ts);
      return;
    }
    if (type === 'queued_command' && a.commandMode === 'prompt' && typeof a.prompt === 'string') {
      s.timeline.push({ t: 'prompt', ts });
      pushItem(s, { cat: 'prompt', group: 'prompts', label: 'Your messages (text, images, pastes)', chars: a.prompt.length, ts });
      return;
    }
    let chars = 0;
    if (Array.isArray(a.rendered)) chars = a.rendered.reduce((n, r) => n + (r && typeof r.content === 'string' ? r.content.length : contentChars(r && r.content)), 0);
    else if (type === 'deferred_tools_delta' && Array.isArray(a.addedNames)) chars = a.addedNames.join('\n').length;
    else if (typeof a.content === 'string') chars = a.content.length;
    if (!chars) return;
    if (LISTING_ATTACHMENTS.has(type)) {
      const lbl = type === 'skill_listing' ? 'Skills listing' : type === 'agent_listing_delta' ? 'Subagent listing' : 'MCP server instructions and tool names';
      pushItem(s, { cat: 'listings', group: type, label: lbl, chars, ts });
    } else if (type === 'instructions' || type === 'nested_memory' || type === 'memory') {
      pushItem(s, { cat: 'instructions', group: 'CLAUDE.md', label: 'CLAUDE.md and other instruction files', chars, ts });
    } else {
      pushItem(s, { cat: 'instructions', group: 'reminders', label: 'System reminders and injected context', chars, ts });
    }
  }

  finish() {
    const s = this.s;
    for (const [key, p] of this.sidechains) {
      const sub = p.finish();
      sub.agentId = key;
      s.subagents.push(sub);
    }
    return s;
  }
}

/**
 * Parses one Claude Code session (plus its subagent transcripts) into the neutral model.
 * @param {string} path main transcript .jsonl
 * @param {{seenMsgIds?: Set<string>}} opts pass a shared set when reading many sessions so
 *        responses copied between files (forks/resumes) are counted once.
 */
export async function parseClaudeSession(path, opts = {}) {
  const main = new ClaudeParser(path, { routeSidechains: true, seenMsgIds: opts.seenMsgIds });
  const r = await readJsonl(path, (o) => main.handle(o));
  const s = main.finish();
  s.badLines = r.bad;
  if (!s.id) s.id = basename(path).replace(/\.jsonl$/, '');
  const links = new Map(main.agentLinks);
  for (const f of subagentFiles(path)) {
    const p = new ClaudeParser(f, { routeSidechains: false, seenMsgIds: opts.seenMsgIds });
    const rr = await readJsonl(f, (o) => p.handle(o));
    const sub = p.finish();
    sub.badLines = rr.bad;
    const fromName = /agent-([^/\\]+)\.jsonl$/.exec(f);
    if (!sub.agentId && fromName) sub.agentId = fromName[1];
    if (fromName && !links.has(sub.agentId) && links.has(fromName[1])) sub.agentId = fromName[1];
    for (const ss of sub.subagents) s.subagents.push(ss);
    sub.subagents = [];
    s.subagents.push(sub);
  }
  for (const sub of s.subagents) {
    const l = links.get(String(sub.agentId));
    const aid = String(sub.agentId);
    sub.description = clean(l ? l.description : sub.description || `subagent ${aid.length > 20 ? aid.slice(0, 8) : aid}`);
    if (!sub.cwd) sub.cwd = s.cwd;
  }
  return s;
}
