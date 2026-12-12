// Text and JSON output.
import { basename } from 'node:path';
import { catName, RATE_SHIFT_NOTE, IMAGE_NOTE } from './attribute.js';
import { DEFAULT_SIZE, MAX_IMAGE_TOKENS } from './images.js';
import { fmtTokens, fmtDuration, pct, plural, findMisses, maxOf } from './patterns.js';
import { clean } from './session.js';

const SPARK = '▁▂▃▄▅▆▇█';
// footer notes: input spread over visible causes because it could not be told apart (share of
// input). The rate note's and the image note's bars are decided in src/attribute.js
// (confidence.rateNote, confidence.imageNote).
export const SPREAD_NOTE = 0.05;
export { RATE_SHIFT_NOTE, IMAGE_NOTE };

export function makeStyle(color) {
  const w = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return { bold: w('1'), dim: w('2'), red: w('31'), yellow: w('33'), cyan: w('36') };
}

export function sparkline(values, width = 60) {
  if (!values.length) return { line: '', buckets: [] };
  const buckets = [];
  const n = values.length;
  const w = Math.min(width, n);
  for (let b = 0; b < w; b++) {
    const from = Math.floor((b * n) / w), to = Math.max(from + 1, Math.floor(((b + 1) * n) / w));
    let m = 0;
    for (let i = from; i < to; i++) m = Math.max(m, values[i]);
    buckets.push({ from, to, v: m });
  }
  const max = maxOf(buckets.map((x) => x.v)) || 1;
  const line = buckets.map((x) => SPARK[Math.min(7, Math.floor((x.v / max) * 7.999))]).join('');
  return { line, buckets };
}

function fmtTime(ms) {
  if (!ms) return '?';
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtUsd(x) {
  if (!Number.isFinite(x)) return '-';
  return x >= 100 ? `$${x.toFixed(0)}` : x >= 1 ? `$${x.toFixed(2)}` : `$${x.toFixed(3)}`;
}

function pad(s, n, right = false) {
  s = String(s);
  const len = [...s].length;
  if (len > n) return [...s].slice(0, n - 1).join('') + '…';
  return right ? ' '.repeat(n - len) + s : s + ' '.repeat(n - len);
}

function agentName(a) {
  return a === 'codex' ? 'Codex' : 'Claude Code';
}

function causeLabel(c) {
  if (c.cat === 'read' || c.cat === 'shell' || c.cat === 'mcp_out' || c.cat === 'subagent' || c.cat === 'mcp_tools' || c.cat === 'search' || c.cat === 'web' || c.cat === 'other_tool' || c.cat === 'tool_input') {
    const times = c.cat === 'subagent' ? `${plural(c.count, 'request')}` : c.cat === 'mcp_tools' || c.cat === 'tool_input' ? null : c.count > 1 ? `${c.count}x` : null;
    return times ? `${c.label} (${times})` : c.label;
  }
  return c.label;
}

function causeTable(lines, causes, total, opts, st) {
  const legend = 'uncached = cache writes + uncached input + output: the tokens billed at full price or more';
  const top = causes.filter((c) => c.tokens > 0).slice(0, opts.top);
  const rest = causes.filter((c) => c.tokens > 0).slice(opts.top);
  const showCost = opts.cost;
  lines.push(st.bold(`Where the tokens went`) + st.dim(`   (top ${top.length} of ${causes.filter((c) => c.tokens > 0).length} causes)`));
  lines.push(st.dim(`     ${pad('cause', 50)} ${pad('tokens', 7, true)} ${pad('share', 6, true)} ${pad('uncached', 10, true)}${showCost ? ' ' + pad('est. $', 8, true) : ''}`));
  top.forEach((c, i) => {
    const nc = c.write + c.fresh + c.output;
    lines.push(`  ${pad(i + 1, 2, true)} ${pad(causeLabel(c), 50)} ${pad(fmtTokens(c.tokens), 7, true)} ${pad(pct(c.tokens, total), 6, true)} ${pad(fmtTokens(nc), 10, true)}${showCost ? ' ' + pad(fmtUsd(c.cost), 8, true) : ''}`);
  });
  if (rest.length) {
    const t = rest.reduce((a, c) => a + c.tokens, 0);
    const nc = rest.reduce((a, c) => a + c.write + c.fresh + c.output, 0);
    const cost = rest.reduce((a, c) => a + c.cost, 0);
    lines.push(st.dim(`     ${pad(`everything else (${plural(rest.length, 'cause')})`, 50)} ${pad(fmtTokens(t), 7, true)} ${pad(pct(t, total), 6, true)} ${pad(fmtTokens(nc), 10, true)}${showCost ? ' ' + pad(fmtUsd(cost), 8, true) : ''}`));
  }
  lines.push(st.dim(`     ${legend}`));
}

function categoryLine(causes, total, agent = null) {
  const byCat = new Map();
  for (const c of causes) byCat.set(c.cat, (byCat.get(c.cat) || 0) + c.tokens);
  const arr = [...byCat.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 6);
  // Codex writes a rollout, not a transcript
  const name = (k) => (agent === 'codex' ? catName(k).replace('transcript', 'rollout') : catName(k));
  return arr.map(([k, v]) => `${name(k)} ${pct(v, total)}`).join(' · ');
}

export function renderSession(L, findings, opts, st) {
  const s = L.session;
  const t = L.totals;
  const lines = [];
  const proj = s.cwd ? clean(basename(s.cwd)) : '';
  const dur = s.start && s.end ? fmtDuration(s.end - s.start) : '';
  lines.push(st.bold(`burnwhy`) + `  ${agentName(s.agent)} session ${clean(String(s.id).slice(0, 8))}${proj ? `  ${proj}` : ''}  ${fmtTime(s.start)}${dur ? ` (${dur})` : ''}`);
  const models = [...s.models].filter((m) => m !== 'unknown');
  const meta = [models.join(', ') || 'model unknown', plural(L.calls.length, 'request')];
  if (L.subagents.length) meta.push(plural(L.subagents.length, 'subagent'));
  if (s.compactions.length) meta.push(plural(s.compactions.length, 'compaction'));
  lines.push(st.dim(meta.join(' · ')));
  lines.push('');
  if (!t.all) {
    lines.push('This session has no recorded model usage yet.');
    return lines.join('\n') + '\n';
  }
  lines.push(`${st.bold(fmtTokens(t.all) + ' tokens')}: ${fmtTokens(t.read)} cache read · ${fmtTokens(t.write)} cache write · ${fmtTokens(t.fresh)} uncached input · ${fmtTokens(t.output)} output`);
  if (opts.cost) lines.push(costLine(L.pricing, t.cost, st));
  lines.push(st.dim(`by kind: ${categoryLine(L.causes, t.all, L.session.agent)}`));
  lines.push('');
  causeTable(lines, L.causes, t.all, opts, st);
  lines.push('');

  const values = L.calls.map((c) => c.T + c.output);
  const sp = sparkline(values, 60);
  const misses = new Set(findMisses(L.calls).map((m) => m.index));
  const marks = sp.buckets.map((b) => {
    for (let i = b.from; i < b.to; i++) if (misses.has(i)) return '!';
    for (let i = Math.max(1, b.from); i < b.to; i++) if (L.calls[i].compacted) return 'c';
    if (b.from > 0 && L.calls[b.from].compacted) return 'c';
    return ' ';
  }).join('');
  lines.push(st.bold('Tokens per request') + st.dim(`   (${L.calls.length} requests, peak ${fmtTokens(maxOf(values))}${L.calls.length > 60 ? `, ${Math.ceil(L.calls.length / 60)} per column` : ''})`));
  lines.push(`  ${st.cyan(sp.line)}`);
  if (marks.trim()) lines.push(`  ${st.yellow(marks)}  ${st.dim('! cache expired or invalidated   c compacted')}`);
  lines.push('');

  renderFindings(lines, findings, opts, st);
  renderFooter(lines, L, opts, st);
  return lines.join('\n') + '\n';
}

function renderFindings(lines, findings, opts, st) {
  if (!findings.length) {
    lines.push(st.bold('What to change'));
    lines.push('  Nothing stands out: no big outputs, repeated reads, cache expiries or runaway subagents.');
    lines.push('');
    return;
  }
  lines.push(st.bold('What to change') + st.dim('   (largest first)'));
  findings.slice(0, opts.fixes).forEach((f, i) => {
    lines.push(`  ${pad(i + 1, 2, true)}. ${f.title}`);
    for (const l of f.lines) lines.push(st.dim(`      ${l}`));
    lines.push(`      ${st.yellow('fix:')} ${f.fix}`);
  });
  if (findings.length > opts.fixes) lines.push(st.dim(`      … ${findings.length - opts.fixes} more (--fixes ${findings.length})`));
  lines.push('');
}

function costLine(p, cost, st) {
  if (!p.enabled) return '';
  const where = p.path ? basename(p.path) : 'price table';
  let l = `${st.bold('Estimated cost: ' + fmtUsd(cost))} ${st.dim(`at API list prices from ${where}${p.asOf ? ` (as of ${p.asOf})` : ''}; not your bill, and not a share of any subscription limit`)}`;
  if (p.unpricedModels.length) l += '\n' + st.dim(`  no price for ${p.unpricedModels.join(', ')} (${p.unpriced} requests counted as $0): add ${p.unpricedModels.length === 1 ? 'it' : 'them'} with --prices <file>`);
  return l;
}

// Why the switches were not measured, and where a difference between the real ratio and the
// published one goes (src/attribute.js, tokenizerScales). For a switch blocked by content arriving
// with it, or by images of unknown size in context with nothing hidden carried, that depends on
// the way the switch went: a real ratio above the published one after a switch to the newer
// tokenizer (below it after a switch to the older one) makes the input jump by more than the content
// explains, which is mostly found as content the transcript does not show; the other way, the jump
// is smaller, which comes out of such content already found, and the rest is spread over the other
// causes. For a switch with hidden content already in context, the difference mixes with that
// content's own error and can go either way (burnwhy.review11.md, R11-L1). The note only says a
// size is not shown for documents and images of unknown size, and names them only when every
// switch came with or while one was in context.
function skippedSwitches(c) {
  const n = c.tokenizerSwitchesSkipped, arrive = c.tokenizerSwitchesSkippedArrive || 0, image = c.tokenizerSwitchesSkippedImage || 0;
  const unknown = c.tokenizerSwitchesSkippedArriveUnknown || 0, up = c.tokenizerSwitchesSkippedUp || 0;
  const hidden = n - arrive - image; // with hidden content carried into the switch
  const one = n === 1;
  let why;
  if (image === n) why = 'came while images whose size the transcript does not show were in context';
  else if (arrive === n) why = unknown === n ? 'came with a PDF or an image whose real size the transcript does not show' : unknown === 0 ? 'came with an image' : 'came with an image or a PDF';
  else if (!arrive) why = c.tokenizerSwitchesSkippedDoc === n ? 'came while a PDF or an image whose real size the transcript does not show was in context' : 'came while content the transcript does not show was in context';
  else why = 'came with an image or PDF, or while content the transcript does not show was in context';
  const reason = `${one ? 'the one switch' : 'every switch'} ${why}, so ${one ? 'it' : 'they'} could not be measured`;
  const found = 'the difference is mostly found as content the transcript does not show';
  const spread = 'it comes out of that content first and the rest is spread over the other causes';
  const mixes = 'the difference mixes with that content\'s own error, so it can raise or lower that content\'s share and the other causes\' either way';
  let where;
  if (hidden === n) where = `With that content already in context, ${mixes}.`;
  else if (hidden > 0) where = `Where a switch came with an image or PDF, or while only images of unknown size were in context: after a switch to the newer tokenizer, if the real ratio is higher, ${found}, and if it is lower, ${spread}; after a switch to the older one, the other way round. Where other content the transcript does not show was already in context, ${mixes}.`;
  else if (up === n || up === 0) {
    const [hi, lo] = up ? ['higher', 'lower'] : ['lower', 'higher'];
    where = `${one ? 'The switch was' : 'Every switch was'} to the ${up ? 'newer' : 'older'} tokenizer: if the real ratio is ${hi}, ${found}; if it is ${lo}, ${spread}.`;
  } else {
    where = `After a switch to the newer tokenizer, if the real ratio is higher, ${found}, and if it is lower, ${spread}; after a switch to the older one, the other way round.`;
  }
  return { reason, where };
}

function renderFooter(lines, L, opts, st) {
  const c = L.calibration;
  const notes = [];
  const cf = L.confidence;
  if (cf && cf.hiddenShare >= 0.05) {
    notes.push(`Low confidence: ${pct(cf.hidden, L.totals.input)} of input (${fmtTokens(cf.hidden)} tokens) could not be matched to anything in the ${L.session.agent === 'codex' ? 'rollout' : 'transcript'}, such as PDFs, large images or server-side tool expansions. It is listed as its own cause rather than blamed on visible content.${L.calibration.hasShape ? '' : ' The inferred system prompt line may include some of it too.'}${cf.worst ? ` Worst request: #${cf.worst.request}, ${pct(cf.worst.share, 1)} of its input unexplained.` : ''}`);
  } else if (cf && cf.worst && cf.worst.share >= 0.3) {
    notes.push(`Request #${cf.worst.request}: ${pct(cf.worst.share, 1)} of its input could not be matched to transcript content.`);
  }
  // input that jumped in like hidden content but could not be told apart from what arrived with it
  if (cf && cf.spreadShare >= SPREAD_NOTE) {
    notes.push(`${cf.hiddenShare >= 0.05 ? 'Also' : 'Low confidence'}: ${pct(cf.spread, L.totals.input)} of input (${fmtTokens(cf.spread)} tokens) looks like content the ${L.session.agent === 'codex' ? 'rollout' : 'transcript'} does not show (input jumped by more than the content that arrived with it explains), but it was too close to that content's size to tell the two apart. It is spread over the visible causes, so they are over-charged by up to that much.${cf.worstSpread ? ` Worst request: #${cf.worstSpread.request}, ${pct(cf.worstSpread.share, 1)} of its input.` : ''}`);
  }
  const where = L.session.agent === 'codex' ? 'rollout' : 'transcript';
  if (cf && cf.rateNote && cf.cleanK) {
    notes.push(`Low confidence in the fitted rate: ${(1 / c.k).toFixed(1)} chars/token, against ${(1 / cf.cleanK).toFixed(1)} on the requests before any PDF or image was in context, a bigger gap than the mix of content there explains. The content after that point may be ${c.k > cf.cleanK ? 'denser' : 'less dense'} than the content before it (code, logs, JSON and prose differ), or something the ${where} does not show may have moved the rate; either way, the shares of content on either side of that point are less certain.`);
  }
  if (cf && cf.imageNote) {
    const n = cf.guessedImageCount;
    const caps = [...new Set((cf.guessedImageSchemes.length ? cf.guessedImageSchemes : [c.imageScheme]).map((sc) => MAX_IMAGE_TOKENS[sc]))].sort((a, b) => a - b).map(fmtTokens);
    notes.push(`Low confidence: ${n} ${n === 1 ? 'image has' : 'images have'} no size in the ${where} (the image data is missing or unreadable). Each was counted as a ${DEFAULT_SIZE.join('x')} screenshot (~${fmtTokens(c.imageGuess[c.imageScheme])} tokens), ${pct(cf.guessedImages, L.totals.input)} of input; at the most one image can cost ${caps.length > 1 ? `on each request's model (~${caps.join(' or ~')} tokens)` : `on the model that carried ${n === 1 ? 'it' : 'them'} (~${caps[0]} tokens)`} ${n === 1 ? 'it' : 'they'} would be ${pct(cf.guessedImagesMax, L.totals.input)}. So the share charged to images is uncertain, and so are the shares of the causes they came with.`);
  }
  notes.push(`Token counts are what the API reported. The split by cause is an estimate: content sizes are measured from the ${where} at ${(1 / c.k).toFixed(1)} chars/token (${c.method === 'fit' ? 'fitted to this session' : 'default'}${cf && cf.media > 0 ? '; images and PDFs are counted in tokens' : ''}) and scaled so each request adds up to its reported total.`);
  if (c.tokenizerRatio) {
    const sk = !c.tokenizerSwitches && c.tokenizerSwitchesSkipped ? skippedSwitches(c) : null;
    notes.push(`This session used both Claude tokenizers (Claude 4.7 and later, and Sonnet 4.6 and earlier). Requests on the newer one were taken to use ${c.tokenizerRatio.toFixed(2)}x the tokens for the same content (${c.tokenizerSwitches ? `measured at ${c.tokenizerSwitches} ${c.tokenizerSwitches === 1 ? 'switch' : 'switches'}` : sk ? `the published ratio; ${sk.reason}` : 'the published ratio; no switch to measure'}).${sk ? ` ${sk.where}` : ''}`);
  }
  if (L.session.badLines) {
    notes.push(L.session.badLast
      ? 'The last line could not be parsed and was skipped (a session still being written ends with a partial line).'
      : `${plural(L.session.badLines, 'line')} could not be parsed and ${L.session.badLines === 1 ? 'was' : 'were'} skipped (damaged lines, for example after a crash; complete entries glued onto them were recovered).`);
  }
  if (Math.abs(L.drift || 0) > 0.5) notes.push(`Internal check: the attribution is off from the reported total by ${Math.round(L.drift)} tokens. Please report this.`);
  if (L.session.rewinds) notes.push(`${plural(L.session.rewinds, 'rewind')} (/rewind or Esc Esc) took messages out of the context; they are charged only up to the rewind.`);
  if (L.session.duplicateCalls) notes.push(`${plural(L.session.duplicateCalls, 'response')} copied from another session file were not counted twice.`);
  if (L.session.replayedCalls) notes.push(`This ${L.session.childKind === 'fork' ? 'fork' : 'sub-agent'} starts with a replay of its parent session (${String(L.session.parentId).slice(0, 8)}); the ${plural(L.session.replayedCalls, 'response')} replayed from it are counted there, not here.`);
  for (const n of notes) lines.push(st.dim(n));
}

export function renderDays(R, opts, st) {
  const lines = [];
  const t = R.totals;
  lines.push(st.bold('burnwhy') + `  last ${plural(opts.days, 'day')}: ${plural(R.ledgers.length, 'session')} across ${plural(R.projects, 'project')}`);
  lines.push('');
  if (!t.all) {
    lines.push('No recorded model usage in that window.');
    return lines.join('\n') + '\n';
  }
  lines.push(`${st.bold(fmtTokens(t.all) + ' tokens')}: ${fmtTokens(t.read)} cache read · ${fmtTokens(t.write)} cache write · ${fmtTokens(t.fresh)} uncached input · ${fmtTokens(t.output)} output`);
  if (opts.cost) lines.push(costLine(R.pricing, t.cost, st));
  lines.push(st.dim(`by kind: ${categoryLine(R.causes, t.all)}`));
  lines.push('');
  causeTable(lines, R.causes, t.all, opts, st);
  lines.push('');
  lines.push(st.bold('Biggest sessions'));
  for (const L of [...R.ledgers].sort((a, b) => b.totals.all - a.totals.all).slice(0, 5)) {
    const s = L.session;
    const top = L.causes.find((c) => c.tokens > 0);
    lines.push(`  ${fmtTime(s.start)}  ${pad(s.cwd ? clean(basename(s.cwd)) : '?', 18)} ${pad(fmtTokens(L.totals.all), 7, true)}  ${st.dim(`${agentName(s.agent)} ${clean(String(s.id).slice(0, 8))}  top: ${top ? top.label : '-'}`)}`);
  }
  lines.push(st.dim(`  see one: npx burnwhy --session <id>`));
  lines.push('');
  renderFindings(lines, R.findings, opts, st);
  lines.push(st.dim('Token counts are what the API reported; the split by cause is an estimate from transcript content sizes, scaled to match each request.'));
  return lines.join('\n') + '\n';
}

// ---------- JSON ----------

function causeJson(c, total) {
  return {
    cat: c.cat,
    label: c.label,
    tokens: c.tokens,
    share: total ? +(c.tokens / total).toFixed(4) : 0,
    cacheRead: Math.round(c.read),
    cacheWrite: Math.round(c.write),
    uncachedInput: Math.round(c.fresh),
    output: Math.round(c.output),
    count: c.count,
    ...(c.sessions ? { sessions: c.sessions } : {}),
    ...(Number.isFinite(c.cost) && c.cost ? { estCostUsd: +c.cost.toFixed(6) } : {}),
  };
}

export function sessionJson(L, findings) {
  const s = L.session;
  return {
    agent: s.agent,
    id: s.id,
    file: s.file,
    cwd: s.cwd,
    version: s.version,
    start: s.start ? new Date(s.start).toISOString() : null,
    end: s.end ? new Date(s.end).toISOString() : null,
    models: [...s.models],
    ...(s.parentId ? { parent: { id: s.parentId, kind: s.childKind, replayedResponsesSkipped: s.replayedCalls } } : {}),
    requests: L.calls.length,
    compactions: s.compactions.length,
    totals: { ...L.totals, cost: undefined, ...(L.pricing.enabled ? { estCostUsd: +L.totals.cost.toFixed(6) } : {}) },
    calibration: { tokensPerChar: +L.calibration.k.toFixed(4), fixedBaseline: Math.round(L.calibration.B), method: L.calibration.method, systemPromptInTranscript: L.calibration.hasShape, newTokenizerRatio: L.calibration.tokenizerRatio ? +L.calibration.tokenizerRatio.toFixed(4) : null, rewinds: L.session.rewinds || 0 },
    confidence: {
      unexplainedInput: Math.round(L.confidence.hidden), unexplainedShare: +L.confidence.hiddenShare.toFixed(4), worstRequest: L.confidence.worst ? { request: L.confidence.worst.request, unexplainedShare: +L.confidence.worst.share.toFixed(4) } : null,
      spreadInput: Math.round(L.confidence.spread || 0), spreadShare: +(L.confidence.spreadShare || 0).toFixed(4),
      tokensPerCharWithoutDocuments: L.confidence.cleanK ? +L.confidence.cleanK.toFixed(4) : null,
      rateShift: +(L.confidence.rateShift || 0).toFixed(4), rateShiftStdError: +(L.confidence.rateShiftSE || 0).toFixed(4), rateLowConfidence: !!L.confidence.rateNote,
      imageInput: Math.round(L.confidence.media || 0), imageShare: +(L.confidence.mediaShare || 0).toFixed(4),
      imagesOfUnknownSize: L.confidence.guessedImageCount || 0,
      imagesOfUnknownSizeInput: Math.round(L.confidence.guessedImages || 0), imagesOfUnknownSizeShare: +(L.confidence.guessedImageShare || 0).toFixed(4),
      imagesOfUnknownSizeMaxShare: +(L.confidence.guessedImageMaxShare || 0).toFixed(4), imageLowConfidence: !!L.confidence.imageNote,
      lowConfidence: L.confidence.hiddenShare >= 0.05 || (L.confidence.spreadShare || 0) >= SPREAD_NOTE || !!L.confidence.rateNote || !!L.confidence.imageNote,
    },
    causes: L.causes.filter((c) => c.tokens > 0).map((c) => causeJson(c, L.totals.all)),
    findings: findings.map(({ id, kind, tokens, title, lines, fix }) => ({ id, kind, tokens: Math.round(tokens), title, details: lines, fix })),
    perRequest: L.calls.map((c) => ({ ts: c.ts ? new Date(c.ts).toISOString() : null, model: c.model, input: c.T, cacheRead: c.read, cacheWrite: c.write, uncachedInput: c.fresh, output: c.output })),
    subagents: L.subagents.map((x) => ({ agentId: x.session.agentId, description: x.session.description, requests: x.calls.length, tokens: x.totals.all })),
    pricing: L.pricing.enabled ? { file: L.pricing.path, asOf: L.pricing.asOf, unpricedModels: L.pricing.unpricedModels } : null,
  };
}

export function daysJson(R, opts) {
  return {
    days: opts.days,
    sessions: R.ledgers.map((L) => ({ agent: L.session.agent, id: L.session.id, cwd: L.session.cwd, start: L.session.start ? new Date(L.session.start).toISOString() : null, tokens: L.totals.all })),
    totals: { ...R.totals, cost: undefined, ...(R.pricing.enabled ? { estCostUsd: +R.totals.cost.toFixed(6) } : {}) },
    causes: R.causes.filter((c) => c.tokens > 0).map((c) => causeJson(c, R.totals.all)),
    findings: R.findings.map(({ id, kind, tokens, title, lines, fix, sessions }) => ({ id, kind, tokens: Math.round(tokens), sessions, title, details: lines, fix })),
  };
}
