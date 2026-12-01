// burnwhy command line. Reads local session files only; makes no network calls.
import { parseArgs } from 'node:util';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { resolve, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listClaudeSessions, sessionsForCwd, parseClaudeSession, claudeConfigDir, encodeProjectDir, peekClaudeCwd } from './claude.js';
import { listCodexSessions, parseCodexSession, codexSessionCwd, codexSessionMeta, codexSubagents, codexHome } from './codex.js';
import { readFirstObject } from './jsonl.js';
import { attribute, mergeLedgers } from './attribute.js';
import { detectAll, DEFAULTS } from './patterns.js';
import { loadPrices } from './prices.js';
import { renderSession, renderDays, sessionJson, daysJson, makeStyle } from './render.js';

const HELP = `burnwhy: why did my coding agent burn so many tokens?

Usage
  npx burnwhy                    latest session in this project (Claude Code or Codex)
  npx burnwhy --session <id>     one session, by id, id prefix or path to a .jsonl file
  npx burnwhy --days 7           every session in the last 7 days, all projects
  npx burnwhy --demo             run on the example session that ships with burnwhy

Options
  --project <dir>   project to look in (default: current directory); with --days, only that project
  --agent <name>    claude or codex (default: whichever has the newest session)
  --top <n>         causes to list (default 5)
  --fixes <n>       fixes to list (default 6)
  --big <tokens>    flag tool outputs at least this big (default ${DEFAULTS.bigTokens})
  --reread <n>      flag files read at least this many times (default ${DEFAULTS.rereadMin})
  --cost            add dollar estimates from the price table
  --prices <file>   use your own price table (implies --cost); see prices.json for the format
  --json            machine-readable output
  --no-color        plain output (also: NO_COLOR=1)
  -h, --help        this help
  -v, --version     version

Everything is read from local files (~/.claude/projects, ~/.codex/sessions). Nothing is sent anywhere.
Docs: https://github.com/boscofoulsham/burnwhy`;

function version() {
  const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
  return pkg.version;
}

class UsageError extends Error {}

// A made-up but realistic session (see test/fixtures/make-fixtures.js) shipped in the package.
const DEMO_SESSION = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'claude', 'projects', '-home-dev-shop-api', '4f1c2d9e-8b7a-4c3e-9d21-6a5b0c7e3f10.jsonl');

function posInt(v, name) {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--${name} needs a positive whole number, got "${v}"`);
  return n;
}

async function detectAgent(path) {
  const first = await readFirstObject(path);
  return first && first.type === 'session_meta' ? 'codex' : 'claude';
}

async function parseAny(ref, opts) {
  return ref.agent === 'codex' ? parseCodexSession(ref.path, opts) : parseClaudeSession(ref.path, opts);
}

/** One session for the single-session report: Codex sub-agent rollouts are folded in as subagents. */
async function parseOne(ref, env) {
  const seenMsgIds = new Set();
  const s = await parseAny(ref, { seenMsgIds });
  if (ref.agent === 'codex') s.subagents = await codexSubagents(s, env, { seenMsgIds });
  return s;
}

function samePlace(a, b) {
  const x = resolve(a), y = resolve(b);
  return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function within(child, parent) {
  const c = resolve(child), p = resolve(parent);
  return samePlace(c, p) || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * Claude Code keys sessions by the directory it was started in (docs: every non-alphanumeric
 * character becomes "-"). Try this folder, then its parents. If the folder naming differs on this
 * platform, fall back to reading the cwd recorded inside recent transcripts.
 */
async function claudeLatestFor(dir, env) {
  let d = resolve(dir);
  const home = resolve(env.HOME || env.USERPROFILE || '/');
  for (let i = 0; i < 40; i++) {
    // parents, but not your home folder or the filesystem root: a session started there is
    // probably not about this project
    if (i > 0 && (samePlace(d, home) || dirname(d) === d)) break;
    const ref = await newestRecordedIn(sessionsForCwd(d, env), d);
    if (ref) return ref;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  for (const ref of listClaudeSessions(env).slice(0, 300)) {
    const c = await peekClaudeCwd(ref.path);
    if (c && samePlace(dir, c)) return ref;
  }
  return null;
}

/**
 * Different folders can encode to the same name (my-app, my_app and my.app all become -…-my-app),
 * so check the cwd recorded inside each transcript, newest first. A transcript with no recorded
 * cwd is used only if nothing in the folder records one that matches.
 */
async function newestRecordedIn(list, dir) {
  let fallback = null;
  for (const ref of list.slice(0, 200)) {
    const c = await peekClaudeCwd(ref.path);
    if (c && samePlace(c, dir)) return ref;
    if (!c && !fallback) fallback = ref;
  }
  return fallback;
}

async function codexLatestFor(dir, env, limit = 300) {
  const list = listCodexSessions(env).slice(0, limit);
  const want = resolve(dir);
  const home = resolve(env.HOME || env.USERPROFILE || '/');
  for (const ref of list) {
    const meta = await codexSessionMeta(ref.path);
    // a sub-agent's rollout is part of its parent's session, never "the session" on its own
    if (meta.kind === 'subagent') continue;
    const cwd = meta.cwd;
    if (!cwd) continue;
    // this folder, or a parent of it, but not your home folder or the filesystem root
    if (samePlace(want, cwd) || (within(want, cwd) && !samePlace(cwd, home) && dirname(resolve(cwd)) !== resolve(cwd))) return ref;
  }
  return null;
}

async function findSessionRef(id, env) {
  if (existsSync(id) && statSync(id).isFile()) return { path: resolve(id), agent: await detectAgent(id) };
  const all = [...listClaudeSessions(env), ...listCodexSessions(env)];
  const exact = all.filter((r) => r.id === id);
  if (exact.length) return exact[0];
  const pre = all.filter((r) => r.id.startsWith(id));
  if (pre.length === 1) return pre[0];
  if (pre.length > 1) throw new UsageError(`"${id}" matches ${pre.length} sessions; give more of the id:\n  ${pre.slice(0, 8).map((r) => r.id).join('\n  ')}`);
  throw new UsageError(`no session "${id}" under ${join(claudeConfigDir(env), 'projects')} or ${join(codexHome(env), 'sessions')}`);
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        session: { type: 'string', short: 's' },
        demo: { type: 'boolean' },
        days: { type: 'string', short: 'd' },
        project: { type: 'string', short: 'p' },
        agent: { type: 'string' },
        top: { type: 'string' },
        fixes: { type: 'string' },
        big: { type: 'string' },
        reread: { type: 'string' },
        cost: { type: 'boolean' },
        prices: { type: 'string' },
        json: { type: 'boolean' },
        'no-color': { type: 'boolean' },
        color: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
      allowPositionals: false,
      strict: true,
    }).values;
  } catch (e) {
    err.write(`burnwhy: ${e.message}\n\n${HELP}\n`);
    return 2;
  }
  if (a.help) {
    out.write(HELP + '\n');
    return 0;
  }
  if (a.version) {
    out.write(version() + '\n');
    return 0;
  }
  try {
    const opts = {
      top: posInt(a.top, 'top') ?? 5,
      fixes: posInt(a.fixes, 'fixes') ?? 6,
      bigTokens: posInt(a.big, 'big') ?? DEFAULTS.bigTokens,
      rereadMin: posInt(a.reread, 'reread') ?? DEFAULTS.rereadMin,
      days: posInt(a.days, 'days'),
      cost: !!(a.cost || a.prices),
    };
    if (a.agent && !['claude', 'codex'].includes(a.agent)) throw new UsageError('--agent must be claude or codex');
    if ([a.session, a.days, a.demo].filter(Boolean).length > 1) throw new UsageError('use only one of --session, --days and --demo');
    const prices = opts.cost ? loadPrices(a.prices ? resolve(cwd, a.prices) : undefined) : null;
    const color = a.color || (!a['no-color'] && !env.NO_COLOR && !a.json && !!out.isTTY);
    const st = makeStyle(color);
    const project = resolve(cwd, a.project || '.');

    if (opts.days) {
      const since = Date.now() - opts.days * 86400000;
      let refs = [];
      if (a.agent !== 'codex') {
        const list = (a.project ? sessionsForCwd(project, env) : listClaudeSessions(env)).filter((r) => r.mtimeMs >= since);
        for (const r of list) {
          if (a.project) {
            const c = await peekClaudeCwd(r.path);
            if (c && !samePlace(c, project)) continue; // a different folder with the same encoded name
          }
          refs.push(r);
        }
      }
      if (a.agent !== 'claude') {
        for (const r of listCodexSessions(env).filter((x) => x.mtimeMs >= since)) {
          if (a.project) {
            const c = await codexSessionCwd(r.path);
            if (!c || !samePlace(c, project)) continue;
          }
          refs.push(r);
        }
      }
      refs.sort((x, y) => x.mtimeMs - y.mtimeMs);
      const seen = new Set();
      const ledgers = [];
      for (const r of refs) {
        const s = await parseAny(r, { seenMsgIds: seen });
        const L = attribute(s, { prices });
        if (L.totals.all > 0) ledgers.push(L);
      }
      const merged = mergeLedgers(ledgers);
      const findings = mergeFindings(ledgers.map((L) => detectAll(L, opts)));
      const pricing = { enabled: !!prices, path: prices && prices.path, asOf: prices && prices.asOf, unpricedModels: [...new Set(ledgers.flatMap((L) => L.pricing.unpricedModels))], unpriced: ledgers.reduce((n, L) => n + L.pricing.unpriced, 0) };
      const R = { ...merged, ledgers, findings, pricing, projects: new Set(ledgers.map((L) => L.session.cwd || L.session.file)).size };
      out.write(a.json ? JSON.stringify(daysJson(R, opts), null, 2) + '\n' : renderDays(R, opts, st));
      return 0;
    }

    let ref;
    if (a.demo) ref = { agent: 'claude', path: DEMO_SESSION };
    else if (a.session) ref = await findSessionRef(a.session, env);
    else {
      const c = a.agent === 'codex' ? null : await claudeLatestFor(project, env);
      const x = a.agent === 'claude' ? null : await codexLatestFor(project, env);
      ref = c && x ? (c.mtimeMs >= x.mtimeMs ? c : x) : c || x;
      if (!ref) {
        const where = [];
        if (a.agent !== 'codex') where.push(`${join(claudeConfigDir(env), 'projects', encodeProjectDir(project))} (and parent folders)`);
        if (a.agent !== 'claude') where.push(join(codexHome(env), 'sessions'));
        err.write(
          `burnwhy: no ${a.agent === 'codex' ? 'Codex' : a.agent === 'claude' ? 'Claude Code' : 'Claude Code or Codex'} session found for ${project}\n` +
            `  looked in ${where.join(' and ')}\n` +
            `  try: npx burnwhy --days 7   or   npx burnwhy --session <id>\n` +
            `  or see what the report looks like: npx burnwhy --demo\n`,
        );
        return 1;
      }
    }
    const s = await parseOne(ref, env);
    const L = attribute(s, { prices });
    const findings = detectAll(L, opts);
    out.write(a.json ? JSON.stringify(sessionJson(L, findings), null, 2) + '\n' : renderSession(L, findings, opts, st));
    return 0;
  } catch (e) {
    if (e instanceof UsageError || /price table/.test(e.message)) {
      err.write(`burnwhy: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
}

/** Combines per-session findings by id: tokens add up, the title of the largest instance is kept. */
export function mergeFindings(lists) {
  const map = new Map();
  for (const list of lists) {
    for (const f of list) {
      const x = map.get(f.id);
      if (!x) map.set(f.id, { ...f, sessions: 1, best: f.tokens });
      else {
        x.tokens += f.tokens;
        x.sessions++;
        if (f.tokens > x.best) Object.assign(x, { title: f.title, lines: f.lines, fix: f.fix, best: f.tokens });
      }
    }
  }
  return [...map.values()]
    .map((f) => (f.sessions > 1 ? { ...f, title: `${f.title} [worst of ${f.sessions} sessions; ${Math.round(f.tokens).toLocaleString('en-US')} tokens across all]` } : f))
    .sort((a, b) => b.tokens - a.tokens);
}
