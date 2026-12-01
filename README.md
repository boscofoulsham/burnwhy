# burnwhy

Tells you why your coding agent used so many tokens: every token in a Claude Code (or Codex) session is traced to a cause, and you get a fix for each big one.

```bash
npx burnwhy
```

## The problem

People on paid plans keep hitting their limits and can't see why: [#16157 "Instantly hitting usage limits with Max subscription"](https://github.com/anthropics/claude-code/issues/16157), [#38335 "Claude Max plan session limits exhausted abnormally fast"](https://github.com/anthropics/claude-code/issues/38335), [#46917 "CC v2.1.100+ inflates cache_creation by ~20K tokens"](https://github.com/anthropics/claude-code/issues/46917), and on Hacker News, ["Claude Code sends 33k tokens before reading the prompt"](https://news.ycombinator.com/item?id=48883275).

Usage meters ([ccusage](https://github.com/ryoppippi/ccusage), [claude-hud](https://github.com/jarrodwatts/claude-hud), [CodexBar](https://github.com/steipete/CodexBar)) tell you how much you used. They don't tell you that a test log printed four times, or an MCP server you never call, was riding along on every request.

## What it looks like

This is real output, from the example session in `test/fixtures` (`CLAUDE_CONFIG_DIR=test/fixtures/claude npx burnwhy --session 4f1c2d9e --fixes 4`):

<!-- demo.gif: record with vhs demo.tape -->

```text
burnwhy  Claude Code session 4f1c2d9e  shop-api  2026-11-30 14:02 (17m)
claude-sonnet-4-5-20250929 · 16 requests · 1 subagent · 1 compaction

1.4M tokens: 1.22M cache read · 167k cache write · 183 uncached input · 9.7k output
by kind: Subagents 46% · Shell output 14% · File reads 13% · MCP tool definitions 9.1% · Built-in tool definitions 6.4% · System prompt 3.4%

Where the tokens went   (top 5 of 25 causes)
     cause                                               tokens  share   uncached
   1 Subagent: Find callers of getOrder (45 requests)      637k    46%        29k
   2 Shell: npm test (4x)                                  195k    14%        45k
   3 Read src/routes/orders.ts (4x)                        186k    13%        42k
   4 MCP tool definitions: playwright                      122k   8.7%      15.3k
   5 Built-in tool definitions                            89.8k   6.4%      11.2k
     everything else (20 causes)                           166k    12%      34.1k
     uncached = cache writes + uncached input + output: the tokens billed at full price or more

Tokens per request   (16 requests, peak 73.9k)
  ▃▃▄▄▅▆▆▆▇▇▇███▃▃
            !   c   ! cache expired or invalidated   c compacted

What to change   (largest first)
   1. Subagent "Find callers of getOrder" made 45 requests and used 637k (46% of the session)
      its biggest cause: Search results: Grep (75.9k)
      fix: Give it a narrower task and a stopping point. For a reusable agent, set model: (a cheaper one such as haiku) and maxTurns: in its .claude/agents/*.md frontmatter.
   2. Every request starts with ~21.1k of fixed context (system prompt, tools, instructions): 338k over 16 requests
      MCP tool definitions: playwright: ~7.6k per request, 122k in total
      Built-in tool definitions: ~5.6k per request, 89.8k in total
      System prompt: ~3k per request, 48k in total
      CLAUDE.md and other instruction files: ~2.3k per request, 36.4k in total
      Fixed context not visible in the transcript: ~1.5k per request, 24k in total
      Skills listing: ~716 per request, 11.4k in total
      fix: 1 MCP server (playwright) put ~7.6k of tool definitions into every request and was never called. Toggle it off for this project in /mcp. Your instruction files add ~2.3k to every request. Move sections that only matter for some files into .claude/rules/ with a paths: frontmatter, so they load only when those files are touched.
   3. `npm test` returned ~7.5k per call (4 times), and it stayed in context for up to 12 requests: 195k
      fix: Have tests print failures only: `npm test 2>&1 | tail -50`, or a quiet reporter (e.g. --silent, -q, --reporter=dot). Put that exact command in CLAUDE.md so the agent uses it. It sits right at the 30,000-character Bash output cap, so the real output was probably longer and cut off. BASH_MAX_OUTPUT_LENGTH sets that cap for every command.
   4. src/routes/orders.ts was read 4 times (~24k of file content), costing 186k
      fix: It was also edited 3 times; re-reading the whole file after each edit is usually unnecessary because the edit result already shows the change. Say so in CLAUDE.md, and read only the lines you need (Read takes offset and limit).
      … 2 more (--fixes 6)

Token counts are what the API reported. The split by cause is an estimate: content sizes are measured from the transcript at 4.0 chars/token (fitted to this session) and scaled so each request adds up to its reported total.
1 line could not be parsed and was skipped (a session still being written ends with a partial line).
```

The two fixes cut off at the bottom are the cache expiry after a 9-minute pause (64k tokens written to cache again) and the compaction.

## Quickstart

Needs Node 18 or newer. Run it inside a project you've used Claude Code or Codex in:

```bash
cd ~/code/my-project
npx burnwhy                     # the newest session in this project
npx burnwhy --session 4f1c2d9e  # one session (id, id prefix, or path to the .jsonl)
npx burnwhy --days 7            # every session in the last week, all projects
```

Other options: `--json` for scripts, `--cost` for dollar estimates, `--top 10`, `--fixes 10`, `--big 2000` (flag smaller outputs), `--agent codex`, `--project <dir>`. `npx burnwhy --help` lists them all.

Nothing is sent anywhere. burnwhy only reads files under `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR`) and `~/.codex/sessions` (or `$CODEX_HOME`), and never writes to them.

## How it works

1. **Read the transcript.** Claude Code writes every message, tool call and tool result to `~/.claude/projects/<project>/<session>.jsonl`, with subagents in `<session>/subagents/` ([docs](https://code.claude.com/docs/en/claude-directory)). Each response line carries the usage the API reported: uncached input, cache writes, cache reads and output. Since v2.1.300 the transcript also records each request's system prompt and tool definitions, so burnwhy can measure those too, per MCP server.
2. **Replay the context.** For each request it works out what was in the context window at that moment: the system prompt and tools, then everything since the last compaction.
3. **Share out the reported tokens.** Each piece of content gets a share of that request's reported input, in proportion to its size. The characters-per-token rate and any hidden fixed part are fitted to the session's own numbers, so the shares add up to what the API reported, exactly.
4. **Split by cache.** A prompt cache always matches from the start, so the oldest content is what was read from cache, and the newest is what was written or sent uncached. That's how every cause gets its own cache-read / cache-write / uncached split.
5. **Look for patterns.** Outputs over 5k tokens, the same file read 3+ times, cache expiry after a pause (the cache lasts 5 minutes by default, per [Anthropic's caching docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)), cache resets from a model switch, heavy subagents, unused MCP servers, long instruction files, long contexts.

The main thing this shows is carry cost. Anything that enters the context gets paid for again on every later request until compaction or `/clear`. In the example above, the test log was about 7.5k tokens each time, but the four copies cost 195k, because each one was re-read on up to 12 later requests.

## What it adds to ccusage and codeburn

[ccusage](https://github.com/ryoppippi/ccusage) reports totals by day, week, month and session, by model, with costs. It doesn't break a session down by content. If you want to know how much you used, use ccusage.

[codeburn](https://github.com/getagentseal/codeburn) overlaps more. `codeburn optimize` flags re-read files, unused MCP servers, long CLAUDE.md files and uncapped Bash output across 30 days and can apply fixes. `codeburn context` shows what filled the context window, and `codeburn sessions --id <id> --why` explains one session's cost. It also covers 42 tools, quotas and a desktop app. If you already use it, a lot of this will be familiar. What burnwhy does differently:

- **A complete ledger, in tokens.** Every reported token of every request goes to exactly one cause, and the causes add up to the API's totals exactly (there's a test for this). codeburn's `--why` reports findings above fixed thresholds (tool results over 10k tokens, starting context over 40k) and prices them in dollars.
- **Calibrated to your session.** Content sizes are converted at a rate fitted to the session's own reported numbers. codeburn uses characters ÷ 4.
- **Measured, not modelled, tool definitions.** burnwhy reads the system prompt and tool definitions Claude Code 2.1.300+ records in the transcript (`api-request-shape` lines), so each MCP server's definitions are measured, and tools deferred by tool search are told apart from tools sent in full. codeburn's optimize docs describe MCP schema costs as estimated from a per-tool size.
- **Small and offline.** No dependencies, Node 18+, no network at all. codeburn needs Node 22.15+, has 10 runtime dependencies and refreshes prices from LiteLLM daily.

burnwhy does one thing: explain a session (or a week) and say what to change. It doesn't track spend over time, watch quotas, or edit your config.

## Dollars

Tokens are always shown. Dollars appear only with `--cost` (or `--prices <file>`), labelled as estimates at API list prices from [`prices.json`](prices.json), with the date the rates were checked. They are not your bill and not a share of a subscription limit: Anthropic doesn't publish plan limits in tokens, so burnwhy doesn't guess them. The table has Anthropic models only. To price Codex sessions, copy `prices.json`, add your model, and pass `--prices my-prices.json`.

## Limits

- **The split is an estimate.** Totals are exact (they're what the API reported). Which content they belong to is inferred from content size. Images count as ~1,600 tokens each. Thinking blocks are counted as staying in context, which isn't true for every model. Server-side expansions the transcript doesn't show (tool definitions loaded through tool search, for example) are spread over the visible content by the scaling step.
- **No transcript format is documented.** Anthropic and OpenAI don't publish a schema for these files. The Claude Code fields used are cited in `src/claude.js`: the official directory docs, the changelog, third-party write-ups, and the strings in the shipped Claude Code 2.1.333 bundle. Codex support is best effort, based on the `openai/codex` Rust source (`codex-rs/protocol`), and Codex rollouts don't record tool definitions, so those are inferred.
- **Older Claude Code versions.** Before v2.1.300 the system prompt and tool definitions aren't in the transcript, so they show up as one inferred line. Claude Code also skips recording them when they're over a size cap. Before v2.1.307, subagent output tokens were recorded as placeholders, so subagent output is undercounted in older sessions.
- **Tested on fixtures, not a corpus.** The tests use hand-built sessions in the documented shape with known answers. It hasn't been run against a large set of real sessions yet. If a number looks wrong, please open an issue with the `--json` output (it contains no prompt or file content).
- **Windows.** Claude Code's project folder naming on Windows isn't documented. If the folder name doesn't match, burnwhy falls back to the `cwd` recorded inside recent transcripts, or use `--session`.
- **`--days` counts whole sessions** whose file changed in the window, including requests made before it.
- **Only Claude Code and Codex.** No Cursor, Gemini CLI or opencode yet.

## Licence

MIT. See [LICENSE](LICENSE).
