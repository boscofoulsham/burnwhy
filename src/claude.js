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
import { join, basename, dirname } from 'node:path';
import { homedir } from 'node:os';
import { readJsonl } from './jsonl.js';
import { mediaOf, addMedia } from './images.js';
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
      // agent-*.jsonl at the top level is the older subagent layout; those belong to a session
      if (!e.isFile() || !e.name.endsWith('.jsonl') || /^agent-/.test(e.name)) continue;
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

/** The first value of a top-level string field in the first lines of a transcript, or null. */
export async function peekField(path, field, maxLines = 60) {
  const { createReadStream } = await import('node:fs');
  const { createInterface } = await import('node:readline');
  const stream = createReadStream(path, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of rl) {
      if (++n > maxLines) break;
      if (!line.includes(`"${field}"`)) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o[field] === 'string') return o[field];
      } catch {
        /* partial line */
      }
    }
  } catch {
    /* unreadable */
  } finally {
    rl.close();
    stream.destroy();
  }
  return null;
}

/** The cwd recorded in the first lines of a transcript (most lines carry it), or null. */
export function peekClaudeCwd(path) {
  return peekField(path, 'cwd');
}

// ---------- content sizing ----------

// An image or document block's cost depends on its pixel size or page count, not its characters.
// Such blocks are counted in tokens (src/images.js), outside the characters measured here: from the
// image's pixel size when its base64 data gives one, else as a typical screenshot; a PDF as one page
// image, with the rest of it found as a jump in reported input. Claude Code keeps the image data in
// the transcript (https://claudeissues.com/issue/67313: tool-result images are even written twice).

// Sizes are computed with an explicit stack, not recursion: a hostile or corrupt transcript can
// nest tool results thousands of levels deep, which would overflow the call stack.
const MAX_DEPTH = 64;

export function contentChars(content) {
  return measureContent(content).chars;
}

/**
 * Characters of a content value, plus how many of them are image/document placeholders and which
 * tools it loads by tool search (tool_reference blocks).
 */
export function measureContent(content) {
  let total = 0, media = null;
  const toolRefs = [];
  const stack = [content, 0];
  while (stack.length) {
    const depth = stack.pop();
    const v = stack.pop();
    if (v == null) continue;
    if (typeof v === 'string') {
      total += v.length;
      continue;
    }
    if (typeof v !== 'object' || depth > MAX_DEPTH) continue;
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push(v[i], depth + 1);
      continue;
    }
    switch (v.type) {
      case 'text':
        total += typeof v.text === 'string' ? v.text.length : 0;
        break;
      case 'image':
      case 'document':
        media = addMedia(media, mediaOf(v, v.type));
        break;
      case 'thinking':
        total += typeof v.thinking === 'string' ? v.thinking.length : 0;
        break;
      case 'redacted_thinking':
        total += typeof v.data === 'string' ? v.data.length : 0;
        break;
      case 'tool_reference': {
        const name = String(v.tool_name || v.name || '');
        total += name.length;
        if (name) toolRefs.push(name);
        break;
      }
      case 'tool_use':
      case 'server_tool_use':
        total += safeLen(v.input) + String(v.name || '').length;
        break;
      case 'tool_result':
        stack.push(v.content, depth + 1);
        break;
      default:
        total += safeLen(v);
    }
  }
  return { chars: total, media, toolRefs };
}

export function blockChars(b) {
  return contentChars(b);
}

function safeLen(v) {
  if (v == null) return 0;
  if (typeof v === 'string') return v.length;
  try {
    return JSON.stringify(v).length;
  } catch {
    return 0; // circular or too deep to serialise
  }
}

function oneUsage(u) {
  const write = nn(u.cache_creation_input_tokens);
  const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
  const w1h = cc ? nn(cc.ephemeral_1h_input_tokens) : 0;
  let w5m = cc ? nn(cc.ephemeral_5m_input_tokens) : 0;
  // Older builds reported only the total; some reported only the nested split (CHANGELOG 2.1.152).
  const totalWrite = Math.max(write, w1h + w5m);
  if (w1h + w5m < totalWrite) w5m += totalWrite - (w1h + w5m);
  return { fresh: nn(u.input_tokens), write5m: w5m, write1h: w1h, read: nn(u.cache_read_input_tokens), output: nn(u.output_tokens) };
}

/**
 * Splits one response's usage into the model requests it stands for.
 * With the advisor tool, "Top-level usage fields reflect executor tokens only. Advisor tokens are
 * not rolled into the top-level totals"; each sub-inference is listed in usage.iterations, advisor
 * ones as {type:"advisor_message", model, ...} (https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool).
 * Executor iterations ({type:"message"}) add up to the top-level numbers, so when they do we keep
 * them as separate requests (each saw its own context size); advisor and compaction iterations
 * are added on top.
 */
// Server-side compaction iterations are not in the top-level usage either: "The top-level
// input_tokens and output_tokens do not include compaction iteration usage"; to get the total,
// "sum across all entries in the usage.iterations array"
// (https://platform.claude.com/docs/en/build-with-claude/compaction-threshold).
const SIDE_ITERATIONS = { advisor_message: 'advisor', compaction: 'compaction' };

export function usageParts(u, model) {
  const top = { ...oneUsage(u), model };
  const its = Array.isArray(u.iterations) ? u.iterations.filter((x) => x && typeof x === 'object') : [];
  if (!its.length) return [top];
  const extras = its.filter((x) => SIDE_ITERATIONS[x.type]).map((x) => ({ ...oneUsage(x), model: x.model || model, side: SIDE_ITERATIONS[x.type], advisor: x.type === 'advisor_message' }));
  const execs = its.filter((x) => !SIDE_ITERATIONS[x.type]).map((x) => ({ ...oneUsage(x), model }));
  const sum = (arr, k) => arr.reduce((a, p) => a + p[k], 0);
  const matches = execs.length > 0 && ['fresh', 'read', 'output'].every((k) => sum(execs, k) === top[k]) && sum(execs, 'write5m') + sum(execs, 'write1h') === top.write5m + top.write1h;
  return [...(matches ? execs : [top]), ...extras];
}

/** A prompt the user typed (or pasted, or attached a file to): not a tool result, reminder or summary. */
function isTypedPrompt(o) {
  if (o.type !== 'user' || o.isMeta || o.isCompactSummary || o.isVisibleInTranscriptOnly) return false;
  const c = o.message && o.message.content;
  const typed = (t) => {
    const x = String(t || '').trimStart();
    return x.length > 0 && !x.startsWith('<system-reminder>') && !x.startsWith('<local-command-') && !x.startsWith('Caveat:');
  };
  if (typeof c === 'string') return typed(c);
  if (!Array.isArray(c) || !c.length) return false;
  if (c.some((b) => b && b.type === 'tool_result')) return false;
  return c.some((b) => b && (b.type === 'image' || b.type === 'document' || (b.type === 'text' && typed(b.text))));
}

const LISTING_ATTACHMENTS = new Set(['skill_listing', 'agent_listing_delta', 'mcp_instructions_delta', 'deferred_tools_delta']);

// ---------- parser ----------

class ClaudeParser {
  constructor(file, { routeSidechains, seenMsgIds }) {
    this.s = newSession('claude', file);
    this.routeSidechains = routeSidechains;
    this.seenMsgIds = seenMsgIds || new Set();
    this.anon = null;
    this.errors = 0;
    this.msgCalls = new Map(); // message id -> call index
    this.blockSeen = new Set();
    this.toolUses = new Map(); // tool_use id -> {name, input}
    this.sidechains = new Map(); // agentId -> ClaudeParser (old-style in-file sidechains)
    this.agentLinks = new Map(); // agentId -> {description, toolUseId}
    this.currentShape = null;
    this.toolDefs = new Map(); // tool name -> full definition size, for tools loaded by tool search
    // the message tree, for /rewind and for messages a compaction keeps (see track)
    this.lineNo = 0;
    this.tree = new Map(); // uuid -> line record
    this.ctx = []; // line records whose messages are in the context now, in context order
    this.keep = null; // messages the last compaction keeps, waiting for its anchor line
    this.rewindBoundary = false; // a rewind marker to before the last compaction was just read
    this.boundaryOfRewind = false;
    this.before = []; // the context as it was before each compaction (for a rewind to before one)
    this.restore = null; // that context, cut at the rewind, waiting to see if a boundary follows
  }

  handle(o) {
    // messages a compaction keeps go back in right after its anchor (the summary); if the anchor
    // never comes, before the next line that is not it
    if (this.keep && o && typeof o === 'object' && typeof o.uuid === 'string' && o.uuid !== this.keep.anchor && !o.isCompactSummary) this.flushKeep();
    // a rewind to before a compaction with no compact_boundary after it: the context it went back
    // to is restored here
    if (this.restore && o && typeof o === 'object' && typeof o.uuid === 'string') {
      if (o.type === 'system' && o.subtype === 'compact_boundary') this.restore = null;
      else this.applyRestore(o.timestamp ?? null);
    }
    const tl = this.s.timeline.length;
    let rec = null;
    try {
      if (!(this.routeSidechains && o && o.isSidechain === true)) rec = this.track(o);
      this.dispatch(o);
    } catch {
      this.errors++; // a line we cannot make sense of is skipped, never fatal
    }
    if (rec) {
      // the history items this line added (Claude lines only ever append to the timeline)
      for (let j = tl; j < this.s.timeline.length; j++) if (this.s.timeline[j].t === 'item') rec.items.push(this.s.timeline[j].i);
    }
    if (this.keep && rec && rec.uuid === this.keep.anchor) this.flushKeep();
  }

  // ---------- compactions that keep messages ----------
  //
  // Compaction can keep the newest messages in context (auto compaction keeps the newest round(s);
  // "Summarize up to here" / "Summarize from here" and a /rewind to before a compaction do the same).
  // The compact_boundary lists them by uuid in compactMetadata.preservedMessages {anchorUuid, uuids}
  // or, without that, as preservedSegment {headUuid, anchorUuid, tailUuid}, a parent chain walked
  // from tail to head. They are not written again after the boundary: Claude Code's transcript
  // loader reads them back from before it (uuids first, else the segment walk), and the context is
  // boundary, summary (the anchor), then the kept messages. Checked in the shipped Claude Code
  // 2.1.335 bundle (the loader that gives up with "preserved_uuid_missing" / "preserved_walk_broken").

  /** The kept messages' line records, in order, from a compact_boundary's metadata. */
  keptRecords(m) {
    const out = [];
    const pm = m.preservedMessages, ps = m.preservedSegment;
    if (pm && typeof pm === 'object' && Array.isArray(pm.uuids)) {
      const seen = new Set();
      for (const u of pm.uuids) {
        const r = typeof u === 'string' ? this.tree.get(u) : null;
        if (r && !seen.has(r)) {
          seen.add(r);
          out.push(r);
        }
      }
      return { recs: out, anchor: typeof pm.anchorUuid === 'string' ? pm.anchorUuid : null };
    }
    if (ps && typeof ps === 'object' && typeof ps.tailUuid === 'string') {
      const seen = new Set();
      let cur = ps.tailUuid;
      while (cur && !seen.has(cur) && seen.size < 1e6) {
        seen.add(cur);
        const r = this.tree.get(cur);
        if (!r) break;
        out.push(r);
        if (cur === ps.headUuid) break;
        cur = r.parent;
      }
      return { recs: out.reverse(), anchor: typeof ps.anchorUuid === 'string' ? ps.anchorUuid : null };
    }
    return { recs: out, anchor: null };
  }

  flushKeep() {
    const k = this.keep;
    this.keep = null;
    // Kept messages keep their original parentUuid in the file; Claude Code's loader relinks the
    // first one to the anchor (in memory only), so a later prompt that hangs off the anchor is a
    // sibling of the first kept message. The tree here does the same, so a rewind to that message
    // is recognised without the marker.
    if (k.anchor && k.recs.length && this.tree.has(k.anchor)) k.recs[0].parent = k.anchor;
    for (const r of k.recs) {
      if (r.dead) r.dead = false; // listed as kept: it is in the context again
      this.ctx.push(r);
      // marked as kept: at the first request after the compaction they are not new content
      for (const i of r.items) this.s.timeline.push({ t: 'item', i, kept: true });
    }
  }

  // ---------- /rewind ----------
  //
  // Claude Code transcripts are a tree: every line has a uuid and a parentUuid. /rewind ("Restore
  // conversation", also Esc Esc) puts you back at an earlier prompt; "Claude Code saves the rewound
  // conversation together with" your next prompt (https://code.claude.com/docs/en/checkpointing),
  // whose parentUuid points back to the message before the prompt you rewound to. The abandoned
  // messages stay in the file but are no longer sent.
  //
  // Claude Code 2.1.335 also writes an explicit marker at every rewind:
  // {type:"last-prompt", leafUuid, explicit:true, rewound:true, cutUuid}, where cutUuid is the first
  // message cut and leafUuid the last one kept (checked in the shipped bundle). When it is there,
  // everything from cutUuid on leaves the context, whatever is written before the next prompt.
  //
  // Older builds write no marker, so the rewind is recognised from the tree. Other branches in the
  // tree are not rewinds: parallel tool calls can record a tool_result and the next tool_use as
  // siblings, and compaction replays messages with new uuids but the same parent and timestamp; "a
  // real rewind means the user typed a new message at a different time" (claude-code-log's DAG
  // notes, https://daaain.github.io/claude-code-log/development/dag/). So without the marker a
  // rewind is recognised only by that signal: a typed prompt whose parent already has another typed
  // prompt below it (through structural lines only), sent at a different time. What leaves the
  // context is everything that descends from a typed prompt written after the fork point.

  /** Records the line in the message tree and, for a typed prompt, checks for a rewind first. */
  track(o) {
    if (!o || typeof o !== 'object') return null;
    const no = ++this.lineNo;
    if (o.type === 'last-prompt' && o.rewound === true) {
      this.rewindMarker(o);
      return null;
    }
    const boundary = o.type === 'system' && o.subtype === 'compact_boundary';
    this.boundaryOfRewind = boundary && this.rewindBoundary === true;
    if (typeof o.uuid === 'string') this.rewindBoundary = false;
    if (boundary) {
      if (this.ctx.length) this.before.push(this.ctx);
      this.ctx = [];
      this.keep = null;
      const m = o.compactMetadata && typeof o.compactMetadata === 'object' ? o.compactMetadata : {};
      const k = this.keptRecords(m);
      if (k.recs.length) this.keep = { recs: k.recs, anchor: k.anchor };
    }
    const prompt = isTypedPrompt(o);
    if (prompt && typeof o.parentUuid === 'string') this.checkRewind(o);
    const uuid = typeof o.uuid === 'string' && o.uuid ? o.uuid : null;
    if (!uuid || this.tree.has(uuid)) {
      // no uuid (or a repeated one): its items go with the line before it
      return this.ctx.length ? this.ctx[this.ctx.length - 1] : null;
    }
    const conv = (o.type === 'user' || o.type === 'assistant') && !o.isMeta;
    const rec = { uuid, parent: typeof o.parentUuid === 'string' ? o.parentUuid : null, no, prompt, conv, ts: o.timestamp ?? null, items: [], dead: false };
    this.tree.set(uuid, rec);
    this.ctx.push(rec);
    // a boundary whose kept messages hang off the boundary itself (a /rewind to before a compaction)
    if (boundary && this.keep && (this.keep.anchor === uuid || !this.keep.anchor)) this.keep.anchor = uuid;
    return rec;
  }

  /** Takes ctx[from..] out of the context (a rewind). */
  cut(from) {
    const drop = [];
    for (const L of this.ctx.slice(from)) {
      if (L.dead) continue;
      L.dead = true;
      for (const i of L.items) drop.push(i);
    }
    this.ctx.length = from;
    if (!drop.length) return;
    this.s.rewinds++;
    this.s.timeline.push({ t: 'rewind', drop });
  }

  rewindMarker(o) {
    if (this.keep) this.flushKeep();
    this.restore = null;
    const cut = typeof o.cutUuid === 'string' ? this.tree.get(o.cutUuid) || null : null;
    const leaf = typeof o.leafUuid === 'string' ? this.tree.get(o.leafUuid) || null : null;
    let at = cut ? this.ctx.indexOf(cut) : -1;
    const j = leaf ? this.ctx.indexOf(leaf) : -1;
    if (at < 0 && j >= 0) {
      // no cut message in the context: cut after the last message kept. When the marker names the
      // cut message and it is already out of the context (Claude Code writes the same marker again
      // after the boundary of a rewind to before a compaction), only what was written after it goes.
      at = cut ? this.ctx.findIndex((L, x) => x > j && L.no >= cut.no) : j + 1;
      if (at >= 0 && at < this.ctx.length) this.cut(at);
      return;
    }
    if (at >= 0) {
      if (at < this.ctx.length) this.cut(at);
      return;
    }
    if (!cut && !leaf) return;
    // A rewind to before the last compaction. It is this rewind, not another compaction. In cloud
    // sessions (CLAUDE_CODE_REMOTE) Claude Code writes a new compact_boundary next that keeps the
    // rest of the conversation (handled as kept messages), then the same marker again; elsewhere
    // nothing follows, and the context is the one before the compaction, up to the rewind.
    this.s.rewinds++;
    this.rewindBoundary = true;
    for (let b = this.before.length - 1; b >= 0; b--) {
      const prev = this.before[b];
      const c = cut ? prev.indexOf(cut) : -1;
      const l = leaf ? prev.indexOf(leaf) : -1;
      if (c < 0 && l < 0) continue;
      this.restore = prev.slice(0, c >= 0 ? c : l + 1);
      break;
    }
  }

  /** Puts back the context a rewind to before a compaction went back to (no boundary followed). */
  applyRestore(ts) {
    const recs = this.restore;
    this.restore = null;
    this.rewindBoundary = false;
    this.before.push(this.ctx);
    this.ctx = [];
    const ev = { t: 'compact', ts, preTokens: 0, trigger: null, rewind: true };
    this.s.timeline.push(ev);
    for (const r of recs) {
      r.dead = false;
      this.ctx.push(r);
      for (const i of r.items) this.s.timeline.push({ t: 'item', i, kept: true });
    }
  }

  checkRewind(o) {
    const P = this.tree.get(o.parentUuid);
    // the fork point must be in the context now, and not the line just before
    const at = P ? this.ctx.lastIndexOf(P) : -1;
    if (at < 0 || at === this.ctx.length - 1) return;
    const after = this.ctx.slice(at + 1);
    // is there an earlier typed prompt hanging off P (through structural lines only), typed at a
    // different time? That prompt is the one the user rewound to.
    const reachesP = (L) => {
      let cur = L.parent;
      for (let guard = 0; cur && guard < 10000; guard++) {
        if (cur === P.uuid) return true;
        const r = this.tree.get(cur);
        if (!r || r.no <= P.no || r.conv) return false;
        cur = r.parent;
      }
      return false;
    };
    const t = o.timestamp ?? null;
    if (!after.some((L) => L.prompt && !L.dead && (t === null || L.ts !== t) && reachesP(L))) return;
    // everything below a typed prompt written after P leaves the context
    const gone = new Set();
    const drop = [];
    for (const L of after) {
      const par = L.parent ? this.tree.get(L.parent) : null;
      // (by context position, not file order: messages a compaction kept were written before it)
      if (L.dead || L.prompt || (par && gone.has(par.uuid))) {
        gone.add(L.uuid);
        if (!L.dead) {
          L.dead = true;
          for (const i of L.items) drop.push(i);
        }
      }
    }
    this.ctx = this.ctx.filter((L) => !L.dead);
    if (!drop.length) return;
    this.s.rewinds++;
    this.s.timeline.push({ t: 'rewind', drop });
  }

  dispatch(o) {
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
          if (this.boundaryOfRewind) ev.rewind = true; // already counted as a rewind
          else s.compactions.push(ev);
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
        if (deferred) {
          const { defer_loading: _, ...def } = t;
          this.toolDefs.set(name, safeLen(def));
        }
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
    // Without message.id or requestId, consecutive lines of one response share identical usage;
    // never key on the per-line uuid (each block line has its own).
    let id = msg.id || o.requestId || null;
    const u = msg.usage;
    if (!id && u && typeof u === 'object') {
      const k = JSON.stringify(u) + '|' + (msg.model || '');
      if (this.anon && this.anon.key === k) id = this.anon.id;
      else {
        id = `anon:${o.uuid || s.calls.length}:${k.length}`;
        this.anon = { key: k, id };
      }
    }
    if (u && typeof u === 'object' && id) {
      const parts = usageParts(u, msg.model);
      if (this.msgCalls.has(id)) {
        // later block of the same response: keep the latest (final) usage
        const idxs = this.msgCalls.get(id);
        if (idxs) {
          if (idxs.length === parts.length) idxs.forEach((ci, k) => Object.assign(s.calls[ci], parts[k]));
          else {
            // structure changed between lines (rare): put the combined usage on the first call
            const sum = parts.reduce((a, p) => ({ fresh: a.fresh + p.fresh, write5m: a.write5m + p.write5m, write1h: a.write1h + p.write1h, read: a.read + p.read, output: a.output + p.output }), { fresh: 0, write5m: 0, write1h: 0, read: 0, output: 0 });
            idxs.forEach((ci, k) => Object.assign(s.calls[ci], k === 0 ? sum : { fresh: 0, write5m: 0, write1h: 0, read: 0, output: 0 }));
          }
        }
      } else if (this.seenMsgIds.has(id)) {
        s.duplicateCalls++; // already counted (another file of this session, a fork, or a resume)
        this.msgCalls.set(id, null);
      } else {
        this.seenMsgIds.add(id);
        const idxs = [];
        for (const p of parts) {
          const c = pushCall(s, { ts, id, ...p });
          s.calls[c].shape = this.currentShape;
          s.calls[c].advisor = !!p.advisor;
          s.calls[c].side = p.side || null;
          idxs.push(c);
        }
        this.msgCalls.set(id, idxs);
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
    this.anon = null;
    const msg = o.message;
    if (!msg) return;
    const content = msg.content;
    if (o.isCompactSummary) {
      const m = measureContent(content);
      pushItem(s, { cat: 'compact_summary', group: 'summary', label: 'Compaction summaries', chars: m.chars, media: m.media, ts });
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
      else {
        const m = measureContent(b);
        pushItem(s, { cat: 'prompt', group: 'prompts', label: 'Your messages (text, images, pastes)', chars: m.chars, media: m.media, ts });
      }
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
    const m = measureContent(b.content);
    const chars = m.chars;
    const mcp = mcpServerOf(name);
    const base = { chars, media: m.media, ts, tool: name };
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
    // Tool search returns tool_reference blocks, which the API expands inline into each tool's full
    // definition, and loaded definitions "count as input tokens like any other tool definition"
    // (https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool). The full
    // definition is in the recorded request shape (deferred tools are recorded in full), so it is
    // charged here, to its MCP server, at the point it entered the conversation.
    for (const ref of m.toolRefs) {
      const size = this.toolDefs.get(ref);
      if (!size) continue; // no recorded shape: the definition stays unseen
      const srv = mcpServerOf(ref);
      if (srv) pushItem(s, { cat: 'mcp_tools', group: srv.server, label: `MCP tool definitions: ${srv.server}`, chars: size, ts, server: srv.server, tool: ref, deferred: true });
      else pushItem(s, { cat: 'tools', group: 'built-in', label: 'Built-in tool definitions', chars: size, ts, tool: ref, deferred: true });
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
  // Always dedupe by response id, even for one session: the same response can appear inline
  // (isSidechain) and in subagents/, or be copied in by a resume.
  const seen = opts.seenMsgIds || new Set();
  const main = new ClaudeParser(path, { routeSidechains: true, seenMsgIds: seen });
  const r = await readJsonl(path, (o) => main.handle(o));
  const s = main.finish();
  s.badLines = r.bad + main.errors;
  s.badLast = r.badLast;
  // the file name is the session id users see and pass to --session (it equals sessionId in real files)
  const recordedId = s.id;
  s.id = basename(path).replace(/\.jsonl$/, '');
  const links = new Map(main.agentLinks);
  const files = subagentFiles(path);
  // older layout: agent-*.jsonl next to the session file, tied to it by sessionId
  for (const e of safeReaddir(dirname(path))) {
    if (!e.isFile() || !/^agent-.*\.jsonl$/.test(e.name)) continue;
    const f = join(dirname(path), e.name);
    const sid = await peekField(f, 'sessionId');
    if (sid && (sid === s.id || sid === recordedId)) files.push(f);
  }
  for (const f of files) {
    const p = new ClaudeParser(f, { routeSidechains: false, seenMsgIds: seen });
    const rr = await readJsonl(f, (o) => p.handle(o));
    const sub = p.finish();
    sub.badLines = rr.bad + p.errors;
    const fromName = /agent-([^/\\]+)\.jsonl$/.exec(f);
    if (!sub.agentId && fromName) sub.agentId = fromName[1];
    if (fromName && !links.has(sub.agentId) && links.has(fromName[1])) sub.agentId = fromName[1];
    for (const ss of sub.subagents) s.subagents.push(ss);
    sub.subagents = [];
    s.subagents.push(sub);
  }
  // a subagent file that only repeats responses already counted elsewhere adds nothing
  s.subagents = s.subagents.filter((x) => x.calls.length > 0 || x.duplicateCalls === 0);
  for (const sub of s.subagents) {
    const l = links.get(String(sub.agentId));
    const aid = String(sub.agentId);
    sub.description = clean(l ? l.description : sub.description || `subagent ${aid.length > 20 ? aid.slice(0, 8) : aid}`);
    if (!sub.cwd) sub.cwd = s.cwd;
  }
  return s;
}
