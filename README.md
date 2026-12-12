# burnwhy

Tells you why your coding agent used so many tokens: every token in a Claude Code (or Codex) session is traced to a cause, and you get a fix for each big one.

```bash
npx burnwhy          # newest session in this project
npx burnwhy --demo   # try it on the example session that ships with it
```

**Want to try it?** Follow the [Quick start](#quick-start-about-3-minutes).

What you get that usage meters, and codeburn, don't give you:

- **An exact ledger by file and by command.** Every token the API reported, for every request, is assigned to one cause, such as `npm test` or `Read src/routes/orders.ts`. The causes add up to the reported total exactly. Anything that stays in context is charged again on each later request, and burnwhy counts that too.
- **Measured system prompt and tool definitions.** Claude Code 2.1.300+ records each request's system prompt and tools in the transcript, and burnwhy measures them from there, per MCP server. It can tell tools sent in full apart from tools deferred by tool search, and when tool search loads a deferred tool mid-session, its full definition is charged to its MCP server from that request on.
- **It says when it can't tell.** When one request jumps by far more than the content it just added (a PDF attached mid-session, say), and the jump stays on later requests, most of those tokens get their own cause and a low-confidence note instead of being blamed on whatever was visible. On the review's test session, that's 76% of a 10-page PDF's tokens and 88% of a 20-page one (numbers below, under Limits). When a PDF arrives with so much other content that the two can't be told apart, the note says that instead: how much of the input was spread over the visible causes.

## The problem

People on paid plans keep hitting their limits and can't see why: [#16157 "Instantly hitting usage limits with Max subscription"](https://github.com/anthropics/claude-code/issues/16157), [#38335 "Claude Max plan session limits exhausted abnormally fast"](https://github.com/anthropics/claude-code/issues/38335), [#46917 "CC v2.1.100+ inflates cache_creation by ~20K tokens"](https://github.com/anthropics/claude-code/issues/46917), and on Hacker News, ["Claude Code sends 33k tokens before reading the prompt"](https://news.ycombinator.com/item?id=48883275).

Usage meters ([ccusage](https://github.com/ryoppippi/ccusage), [claude-hud](https://github.com/jarrodwatts/claude-hud), [CodexBar](https://github.com/steipete/CodexBar)) tell you how much you used. They don't tell you that a test log printed four times, or an MCP server you never call, was riding along on every request.

## What it looks like

This is real output from `npx burnwhy --demo --fixes 4`, run on the made-up example session that ships with burnwhy (`examples/`):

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
The last line could not be parsed and was skipped (a session still being written ends with a partial line).
```

The two fixes cut off at the bottom are the cache expiry after a 9-minute pause (64k tokens written to cache again) and the compaction.

## Quick start (about 3 minutes)

Needs Node 22 or newer ([Node.js](https://nodejs.org/)) and a terminal. No API key and no account. burnwhy reads files already on your machine and sends nothing anywhere.

### 1. Check Node

```bash
node -v
```

You should see `v22.` or higher. If not, install the current LTS from [nodejs.org](https://nodejs.org/en/download).

### 2. Get burnwhy

Open a terminal (on a Mac: Spotlight, then type "Terminal"; on Windows: Start menu, then "PowerShell") and run:

```bash
git clone https://github.com/boscofoulsham/burnwhy.git
cd burnwhy
npm install
```

It has no dependencies, so install takes a second. If you would rather not clone, skip this step and put `npx` in front of each command below, as in `npx burnwhy --demo`.

### 3. Try it on the example session

```bash
node bin/burnwhy.js --demo --fixes 2
```

You should see a report that starts like this (real output, from the made-up example session in `examples/`):

```text
burnwhy  Claude Code session 4f1c2d9e  shop-api  2026-11-30 14:02 (17m)
claude-sonnet-4-5-20250929 · 16 requests · 1 subagent · 1 compaction

1.4M tokens: 1.22M cache read · 167k cache write · 183 uncached input · 9.7k output
```

Below that you get the top causes and the fixes, as in [What it looks like](#what-it-looks-like).

### 4. Run it on your own session

Go to a project you have used Claude Code or Codex in, and run it there:

```bash
cd ~/code/YOUR-PROJECT
node ~/path/to/burnwhy/bin/burnwhy.js
```

Replace `~/path/to/burnwhy` with the folder you cloned in step 2. (With `npx`, this is just `npx burnwhy`.) It reports on the newest session in that project.

More ways to run it:

```bash
npx burnwhy --session 4f1c2d9e  # one session (id, id prefix, or path to the .jsonl)
npx burnwhy --days 7            # every session in the last week, all projects
```

Other options: `--demo` to try it without sessions of your own, `--json` for scripts, `--cost` for dollar estimates, `--top 10`, `--fixes 10`, `--big 2000` (flag smaller outputs), `--agent codex`, `--project <dir>`. `npx burnwhy --help` lists them all.

burnwhy only reads files under `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR`) and `~/.codex/sessions` and `~/.codex/archived_sessions` (or `$CODEX_HOME`), and it never writes to them.

### If something goes wrong

| What you see | Why | Fix |
| --- | --- | --- |
| `burnwhy: no Claude Code or Codex session found for ...` | No session recorded for that folder. | Run it from a project you have used Claude Code or Codex in, or try `--days 7`, or `--demo`. |
| `burnwhy: no session "4f1c2d9e" under ...` | That id is not in your session folders. | Check the id, or pass the path to the `.jsonl` file. |
| `burnwhy  last 7 days: 0 sessions across 0 projects` | No sessions in that window. | Widen it, for example `--days 30`. |
| `burnwhy: Unknown option '--...'` | A typo in a flag. | Run `npx burnwhy --help` for the list. |
| `command not found: node` or `npm` | Node is not installed. | Install it from [nodejs.org](https://nodejs.org/en/download), then open a new terminal. |
| `Cannot find module` or `no such file` when running `node bin/burnwhy.js` | You are not in the burnwhy folder. | `cd` into the folder you cloned, or use `npx burnwhy`. |
| Colours look odd or show as symbols | Your terminal does not support them. | Add `--no-color`, or set `NO_COLOR=1`. |

Want to know how the numbers are worked out? See [How it works](#how-it-works) and [Limits](#limits).

## How it works

1. **Read the transcript.** Claude Code writes every message, tool call and tool result to `~/.claude/projects/<project>/<session>.jsonl`, with subagents in `<session>/subagents/` ([docs](https://code.claude.com/docs/en/claude-directory)). Each response line carries the usage the API reported: uncached input, cache writes, cache reads and output, plus any `/advisor` sub-requests, which the API lists separately and are counted too. Each response is counted once, even when it appears in more than one file. Codex sub-agent and fork rollouts start by replaying the parent's history, usage included; that replay is skipped (it's counted in the parent), and a sub-agent's own usage shows up as a subagent of its parent session. Since v2.1.300 the transcript also records each request's system prompt and tool definitions, so burnwhy can measure those too, per MCP server.
2. **Replay the context.** For each request it works out what was in the context window at that moment: the system prompt and tools, then everything since the last compaction (its summary, plus any recent messages the compaction kept), minus anything a `/rewind` took out. Claude Code transcripts are a tree (each line names its parent), and after a rewind the abandoned messages stay in the file but are no longer sent ([checkpointing docs](https://code.claude.com/docs/en/checkpointing)). A compaction can keep the newest messages; they aren't written again after it, so burnwhy puts them back from the list the compaction records.
3. **Share out the reported tokens.** Each piece of content gets a share of that request's reported input, in proportion to its size. The characters-per-token rate and any hidden fixed part are fitted to the session's own numbers, so the shares add up to what the API reported, exactly. Four things keep the fit honest:
   - **Tokenizers.** Claude 4.7 and later use a newer tokenizer that produces "approximately 30% more tokens for the same text"; Sonnet 4.6 and earlier use the old one ([pricing](https://platform.claude.com/docs/en/about-claude/pricing)). When a session switches between them, the ratio is measured at the switch (the context is almost the same on both sides) and every request is put in one tokenizer's units before fitting. A switch that comes with an image or document, or while an image of unknown size or other content the transcript doesn't show is in context, isn't measured: images and PDF pages are priced largely by their pixels, which the text tokenizer doesn't change. Without a switch to measure, the published 1.3 is used. The report's footer says when this happened and at what ratio; `--json` gives the ratio used (`calibration.newTokenizerRatio`).
   - **Steps.** If one request's input jumps by more than the content added since the previous request explains, and the jump is still there on the next request, it's treated as hidden content entering the context. The bar depends on what arrived. Next to an image or document block, whose full size the transcript may not give (a PDF's pages, an image with no readable size), it's 1k tokens or the size of the other new content, whichever is larger. Otherwise it's the largest of 3k tokens, 2% of the request and twice the new content's estimated size, so dense but visible content isn't mistaken for hidden content. Only the part above the bar counts as hidden, and never more than is still there on the next request, so a borderline jump moves almost nothing. The search starts from a rate fitted on the requests with no image or document in context, and a jump next to an image or document is left out of the rate fit above 1k tokens even when the other new content's size keeps it from being called hidden, so a PDF that arrives with a large tool output can't pull the rate up. The hidden part is charged to a "transcript does not show" cause on every request that carried it, until a compaction drops the message it came with (a compaction that keeps that message keeps the hidden part too), or until a `/rewind` takes it out. A step is left out of the rate fit in full once it's twice the bar, and partly below that. The first request after a compaction has no previous request, so if it carries an image or document it's compared with the first requests of the other stretches that had none; messages the compaction kept aren't new content there. A document in the session's very first message is charged with the fixed part of that stretch, and left out of the rate fit.
   - **Images.** Images are counted in tokens, not characters, and kept out of the rate fit. Claude Code keeps each image's data in the transcript, so burnwhy reads its pixel size and counts it the way [Anthropic's vision docs](https://platform.claude.com/docs/en/build-with-claude/vision) do: one token per 28×28-pixel patch, after scaling down to at most 1,568 tokens (4,784 on Claude 4.7 and later, which read images at higher resolution). Images don't change with the text tokenizer. Codex images use [OpenAI's patch sizing](https://developers.openai.com/api/docs/guides/images-vision), as for gpt-5.2 (see Limits). When the data has no readable size, an image counts as a 1280×720 screenshot (~1.2k tokens), and burnwhy doesn't try to measure its real size; a note says when such images could be a large share of the input. A PDF counts as one page image (1,568 tokens, the most a page image costs); the rest of it is found as a step.
   - **Ratio.** Visible content is never charged more than 1.5x its estimated size in one request. Anything beyond that goes to the same cause.
4. **Split by cache.** A prompt cache always matches from the start, so the oldest content is what was read from cache, and the newest is what was written or sent uncached. That's how every cause gets its own cache-read / cache-write / uncached split.
5. **Look for patterns.** Outputs over 5k tokens, the same file read 3+ times, cache expiry after a pause (the cache lasts 5 minutes by default, per [Anthropic's caching docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)), cache resets from a model switch, heavy subagents, unused MCP servers, long instruction files, long contexts.

The main thing this shows is carry cost. Anything that enters the context gets paid for again on every later request until a compaction drops it, or `/clear`. In the example above, the test log was about 7.5k tokens each time, but the four copies cost 195k, because each one was re-read on up to 12 later requests.

## What it adds to ccusage and codeburn

[ccusage](https://github.com/ryoppippi/ccusage) reports totals by day, week, month and session, by model, with costs. It doesn't break a session down by content. If you want to know how much you used, use ccusage.

[codeburn](https://github.com/getagentseal/codeburn) overlaps more. `codeburn optimize` flags re-read files, unused MCP servers, long CLAUDE.md files and uncapped Bash output across 30 days and can apply fixes. `codeburn context` shows what filled the context window, and `codeburn sessions --id <id> --why` explains one session's cost. It also covers 42 tools, quotas and a desktop app. If you already use it, a lot of this will be familiar. What burnwhy does differently:

- **A complete ledger, in tokens.** Every reported token of every request goes to exactly one cause, and the causes add up to the API's totals exactly (there's a test for this). codeburn's `--why` breaks a session's spend down by prompt and step, but it flags content only above fixed thresholds (tool results over 10k tokens, starting context over 40k) and prices it in dollars.
- **Calibrated to your session.** Content sizes are converted at a rate fitted to the session's own reported numbers. codeburn uses characters ÷ 4.
- **Measured, not modelled, tool definitions.** burnwhy reads the system prompt and tool definitions Claude Code 2.1.300+ records in the transcript (`api-request-shape` lines), so each MCP server's definitions are measured, and tools deferred by tool search are told apart from tools sent in full. codeburn's optimize docs describe MCP schema costs as estimated from a per-tool size.
- **Small and offline.** No dependencies and no network at all. codeburn has 10 runtime dependencies and refreshes prices from LiteLLM daily.

burnwhy does one thing: explain a session (or a week) and say what to change. It doesn't track spend over time, watch quotas, or edit your config. If you use codeburn every day, treat burnwhy as a deeper one-off check on a session that surprised you.

## Dollars

Tokens are always shown. Dollars appear only with `--cost` (or `--prices <file>`), labelled as estimates at API list prices from [`prices.json`](prices.json), with the date the rates were checked. They are not your bill and not a share of a subscription limit: Anthropic doesn't publish plan limits in tokens, so burnwhy doesn't guess them. The table has Anthropic models only. To price Codex sessions, copy `prices.json`, add your model, and pass `--prices my-prices.json`.

## Limits

- **The split is an estimate.** Totals are exact (they're what the API reported). Which content they belong to is inferred from content size.
  - A document block (PDF) counts as one page image, 1,568 tokens, because burnwhy doesn't read its page count. A many-page PDF costs far more, and only the part of it above the step bar is found: the bar is the larger of 1k tokens and the other content that arrived in the same request. On the review's test session (40 tool calls, outputs up to 9.5k characters, ~2k tokens per PDF page), the share of a mid-session PDF's tokens charged to "content the transcript does not show" was: 2 pages 0% (not found), 5 pages 53%, 10 pages 76%, 15 pages 84%, 20 pages 88%, 30 pages 92%. Two PDFs on consecutive requests: 85%; two in one message: 87%; two 10 requests apart: 87%; a 20-page PDF in the first message after a compaction: 93% (also after the second of two compactions, and after one that keeps the last messages: on the review's round-6 session, 89% whether it kept none, one turn or two). If the session's first message also had a document (30 pages), no stretch starts clean, so the later PDF is compared with the largest fixed part burnwhy assumes (20k tokens when the request shape is recorded, 50k without) and is under-found: 44%, with the rest shown as fixed context not visible in the transcript; the fitted rate is unchanged. Hidden content with no image or document next to it in the first request after a compaction isn't checked there, and is spread over visible content. The rest is the 1,568-token page image, charged to your message, and the part under the bar, which is spread over visible content: there, `npm test` was over-charged by 7% with no PDF, 11% with one and 13% with two. With a PDF found, the fitted rate stayed within 0.5% of the no-PDF rate; the 2-page PDF that wasn't found raised it under 1%.
  - A PDF that arrives in the same request as a large tool output is held to a bar the size of that output, so less of it is found: on the same session, a 10-page PDF with a 40k-character log was 28% found, with a 60k log 0% (20 pages with a 60k log: 48%; with a 90k log: 24%). The fitted rate stays within 0.2% of the no-PDF rate, but the rest of the PDF is spread over visible content (`npm test` over-charged 21% to 34%). When what was spread this way is 5% of the input or more (11% to 19% in these cases), the report says so in a low-confidence note, and `--json` gives it as `confidence.spreadShare`.
  - A separate note appears when the fitted rate ends up 10% or more away from the rate fitted on the requests before any image or document was in context, and the gap is bigger than the mix of content there explains: it needs at least 15 increments of context with no image or document, and a gap of at least 3 standard errors, measured from how much the density of those increments varies. Code, logs, JSON and prose have different densities, so a gap can mean the later content is just denser or sparser, and the note says that, as well as that something the transcript doesn't show may have moved the rate. On the review's ten realistic session shapes (4 to 60 seeds each) it never fired; with English prose before a screenshot and denser content after it (CJK text or minified JSON at twice the density), it did. `--json` gives the gap and its standard error as `confidence.rateShift` and `confidence.rateShiftStdError`.
  - Images are counted from the pixel size in their data with Anthropic's published formula. That's exact as long as the image in the transcript is the one that was sent (assumed: the transcript keeps the data, but burnwhy hasn't checked it against an API count). On the review's browser session (84 requests, 36 screenshots of 1920×1080 and 2880×1800 in the data, 6 seeds), screenshots were charged 1.00x their cost on Opus 4.8 and on Sonnet 4.6, and snapshots and clicks 0.98x to 1.01x.
  - When the data has no readable size (it's cut off, or a file path, as some Claude in Chrome screenshots record), burnwhy doesn't know the size and doesn't try to measure it: each such image counts as a 1280×720 screenshot (1,196 tokens on Claude, 1,104 on Codex). Where an image really cost more, the excess above the step bar is found as hidden content and the rest is spread over visible content; where it cost less, it's over-charged. On the same browser session with no size in the data (6 seeds each), snapshots and clicks were charged 0.98x to 1.03x with 1,150 to 1,300-token screenshots on Opus 4.8, and 1.02x to 1.09x with 1,100 to 1,560-token ones on Sonnet 4.6 (screenshots 0.88x to 0.91x). With 3,200 to 4,800-token screenshots on Opus 4.8 it's worse: screenshots and their hidden part 0.84x to 0.85x, snapshots and clicks 1.19x to 1.28x, and the hidden-content and spread notes show too. With zoom crops (240×160, 54 tokens) and full screenshots (1920×1080) mixed on Sonnet 4.6, the images were charged 1.3x to 2.9x and the other causes were off by 14% to 24% in total. Two 4,200-token screenshots pasted into a plain Opus 4.8 session (80 tool calls, 6 seeds, two layouts) had 35% to 47% of their tokens found as hidden content, 64% to 76% counting the 1,196 each is charged as, with the rest spread over visible content.
  - So whenever images of unknown size could be 10% of the input or more, a low-confidence note says their share is uncertain. It's judged at the most one image can cost on each request's model (1,568 tokens on Sonnet 4.6 and earlier, 4,784 on Claude 4.7 and later and on model ids burnwhy doesn't recognise, 4,916 on Codex), not at the default, so a default that's too low can't keep it quiet. It fired on every seed of every no-size session above except the two-screenshot one, where they could be at most 4% to 6% of the input. `--json` gives the count as `confidence.imagesOfUnknownSize`, the share charged to them as `imagesOfUnknownSizeShare`, the most they could be as `imagesOfUnknownSizeMaxShare`, and the note as `imageLowConfidence`.
  - Content that is visible but much denser than average (minified code, say) is under-counted, and the difference is spread over everything else.
  - Tokenizer switches: on the same test session, a Sonnet 4.6 / Opus 4.8 switch (one switch, or opusplan-style back and forth) left 0% hidden, with the ratio measured at 1.30 for a true 1.30 and 1.20 for a true 1.20. The real ratio "depends on the content". Where the tokenizer never changes between two requests of the same stretch (between compactions), the published 1.3 is used and any difference is spread over visible content. Where every such change comes with an image or document, or while one or other content the transcript doesn't show is in context, the published 1.3 is used too, and the report's footer says so. That includes an image of unknown size in context: its real cost changes with the model's image tier (a 1920×1080 screenshot is 1,560 tokens on Sonnet 4.6 and 2,691 on Opus 4.8), but it's counted at the same default on both, so the jump at the switch would mix the two. Those screenshots are counted at the default whatever the ratio. With nine such screenshots in context at a switch from Sonnet 4.6 to Opus 4.8 (6 seeds), the published 1.3 was used (true 1.30), the screenshots were charged 0.50x to 0.52x, the other causes were off by 9% to 17% in total, and the image note fired. A switch that comes with a document can't be measured at all: the document's real size and the ratio are two unknowns, and that request's jump is the only number that sees both tokenizers on the same content. When the published 1.3 is used for a switch that came with an image or document, or while images of unknown size were in context, and nothing else the transcript doesn't show was in context (no hidden content, no earlier PDF, and on a switch to the older tokenizer no image of unknown size), where a difference from it goes depends on which way the switch went, and the footer says so: after a switch to the newer tokenizer, a higher real ratio makes the input jump by more than the content explains, which is mostly found as content the transcript doesn't show, and a lower one comes out of content already found that way, with the rest spread over the other causes. After a switch to the older tokenizer it's the other way round. In every other case (a PDF sent earlier, say, or screenshots of unknown size carried into a switch to the older tokenizer, whose high-tier excess goes when the tier drops), the difference mixes with that content's own error and can go either way, and the footer says that instead. On a generated sweep (both directions, true ratios 1.1 to 1.5, a 1920×1080 image arriving with the switch, eight in context or both, of known or unknown size, with and without an earlier 10-page PDF, plus a 2-page PDF, one or two 1920×1080 or eight 1280×720 screenshots of unknown size before a switch to the older tokenizer, and 2.5k to 4k tokens the transcript doesn't show before an image sent with the switch; 6 seeds), the footer named a direction in 264 of 888 runs, and the numbers bore it out in all of them. So a document sent with a switch takes the difference into its share only as far as it has a share to give: at a true ratio of 1.1, a 10-page PDF sent with a switch from Opus 4.8 to Sonnet 4.6 had 124% of its tokens charged as not shown, and a 5-page one sent with a switch the other way was not found at all. An image sent with a switch is too small to give much, so at a lower real ratio after a switch to the newer tokenizer nearly all of the difference is spread over the other causes. Content the transcript doesn't show is converted between tokenizers like text. PDF pages are partly text and partly a page image, and an image doesn't change with the tokenizer, so after a switch with a PDF in context the shares are off by up to the tokenizer difference on that PDF: with a 20-page PDF that was all image, `npm test` came out 12% under after a switch to Opus 4.8 and 15% over after a switch to Sonnet 4.6 (11% over when the PDF's tokens do scale). Models burnwhy doesn't recognise as Claude are not rescaled. A provider prefix (`anthropic/`, `us.anthropic.`) is dropped and a gateway's dot form (`claude-opus-4.8`) is read as `claude-opus-4-8`, but an alias such as `opus` or any other id burnwhy doesn't recognise has no known image tier: images of known size on it are priced on the standard tier (1,568 at most, which under-counts large images if it was really Claude 4.7 or later), and the image note's bound for images of unknown size on it uses the high tier's 4,784, so an unrecognised id can't keep the note quiet.
  - Tools loaded by tool search are charged to their MCP server only when the transcript records the request shape (Claude Code 2.1.300+). Otherwise their definitions are content the transcript doesn't show, and like any other only the part above the step bar is found. On the test session (each definition ~1k tokens), loading 1 or 3 tools left nothing hidden: their tokens were spread over visible content (`npm test` over-charged 8% and 10%). Loading 5 tools had 33% of their tokens found, and 8 tools 59%.
  - Thinking blocks are counted as staying in context, which isn't true for every model.
  - When visible content explains a request only loosely (within 1.5x), the difference is spread over the visible content.
- **Inferred system prompt.** Before Claude Code v2.1.300 the system prompt and tool definitions aren't in the transcript, so they show up as one inferred line. From 2.1.300 Claude Code usually records them, but not always: recording sits behind a feature flag that is on by default, and it's skipped for some forked sessions and when the request is over a size cap. Anything beyond 50k tokens per request (20k when the transcript does record them, and for Codex, whose rollouts record only the instructions) gets its own line, "fixed context above the expected size". That's usually a large tool set or MCP schemas, or a file attached in the very first message, and burnwhy can't tell which.
- **No transcript format is documented.** Anthropic and OpenAI don't publish a schema for these files. The Claude Code fields used are cited in `src/claude.js`: the official directory docs, the changelog, third-party write-ups, and the strings in the shipped Claude Code 2.1.333 bundle. Codex support is best effort, based on the `openai/codex` Rust source (`codex-rs/protocol`). Codex rollouts don't record tool definitions, so those are inferred.
- **Older layouts are partly assumed.** Subagent files at the top level of a project folder (`agent-*.jsonl`, an older layout) are matched to their session by `sessionId`. That layout is assumed from third-party reports, not documented. Before v2.1.307, subagent output tokens were recorded as placeholders, so subagent output is undercounted in older sessions.
- **Advisor requests** (`/advisor`) are counted and priced at the advisor model's rates. What the advisor read isn't in the transcript, so they appear as one cause. If a response's advisor iterations appear only on a later line of that response (unlikely in recent versions, which write the final usage on every line), its totals stay exact but the advisor tokens are merged into the executor request and priced at its rates.
- **Server-side compaction.** The API lists server-side compaction as a separate entry in `usage.iterations`, not in the top-level usage. burnwhy adds those on top as their own cause. Claude Code doesn't appear to use server-side compaction today, so this has only been tested on hand-built lines.
- **Compactions that keep messages.** Claude Code's compaction can keep the newest messages (auto compaction keeps the latest round or rounds; "Summarize up to here" and "Summarize from here" keep one side). The boundary line lists them in `compactMetadata.preservedMessages` (or, in older lines, `preservedSegment`, a chain walked from its tail to its head), and burnwhy puts them back after the summary, or before it for "from here". The field names and the order come from the shipped Claude Code 2.1.335 bundle (its transcript loader), not from documentation, and they're tested on generated transcripts only. If a listed message isn't in the file, it's left out.
- **`/rewind`.** Claude Code 2.1.335 writes a marker line at every rewind (`last-prompt` with `rewound: true`, the last message kept and the first one cut), and burnwhy cuts the context there. Without the marker (older builds), a rewind is recognised from the message tree: a prompt you typed whose parent message already has another typed prompt below it, sent at a different time. Everything below the abandoned prompt leaves the context. Other branches in the tree (parallel tool calls recorded as siblings, messages replayed by compaction with the same timestamp) are left alone, following [claude-code-log's notes on the transcript tree](https://daaain.github.io/claude-code-log/development/dag/). Without the marker, these aren't recognised: a rewind to the very first prompt of a session (it has no parent), a rewind when anything (a `/model` or other local command, an attachment) is written between it and your next prompt, a rewind to a message you sent while Claude was working (it's recorded as an attachment, not a prompt), and a rewind to before the last compaction. A rewind to the first message a compaction kept is recognised: kept messages keep their old parent in the file, and burnwhy links the first one to the summary, as Claude Code's loader does. With the marker, a rewind to before a compaction is counted as one rewind and not as another compaction. In cloud sessions (`CLAUDE_CODE_REMOTE`), Claude Code then writes a new compaction line that keeps the rest of the conversation, and the same marker again; burnwhy uses the kept list and ignores the repeat. Elsewhere Claude Code writes only the marker, and burnwhy puts the context back as it was before the compaction, up to the rewind. Whether a local session can rewind to before a compaction at all isn't confirmed: the 2.1.335 bundle serves a rewind to a summarized message by cutting after the summary instead. The marker's shape comes from the 2.1.335 bundle; all of this is tested on generated transcripts, not on recorded rewinds.
- **Codex sub-agents and forks.** A child rollout is recognised by `parent_thread_id` (top level or under `source.subagent.thread_spawn`) or `forked_from_id` in its `session_meta`. Its replay of the parent is detected by timestamp, using codeburn's rule: events stamped before the child's `session_meta` are replay, and so is a burst right after it with each event within a second of the previous one. A cumulative total lower than the replayed ones also ends the replay, so a child whose clock stepped back keeps its own usage. The exception is the reset Codex writes when a thread hits its context window (totals set to the window size, everything else 0, per `TokenUsageInfo::fill_to_context_window` in `codex-rs/protocol`): during a replay it restarts the parent's totals rather than ending the replay, and it's never counted as a request. One case is still lost: if a child continues the parent's cumulative totals and its first real response lands within a second of a re-stamped replay, that response is counted as replay (the review's test lost 9,040 tokens this way). If Codex changes how it replays (newer builds can point at the parent's file instead), this rule may need to change too. Sub-agents are folded into their parent's report only when the parent is opened; with `--session <child>` or `--days` they count on their own, without the replayed part.
- **Tested on fixtures, not a corpus.** The tests use hand-built sessions in the documented shape, with known answers, plus an independent review's adversarial tests. burnwhy hasn't been run against a large set of real sessions yet. If a number looks wrong, please open an issue with the `--json` output. It contains no file contents or full prompts, but it does include paths, command names, model names and subagent task descriptions, so check it before posting.
- **Windows.** Claude Code's project folder naming on Windows isn't documented. If the folder name doesn't match, burnwhy falls back to the `cwd` recorded inside recent transcripts, or you can use `--session`. Windows paths are shown relative to the project on any OS. Shell calls wrapped in `powershell -Command`, `pwsh -Command`, `cmd /c` or `bash -c`/`sh -c` (on any OS) are grouped by the command inside, and `npm.cmd` groups with `npm`; a script run with `powershell -File` is grouped under the shell's name. PowerShell `Get-Content` of one file counts as a file read, quoted paths with spaces included. Transcripts with CRLF line endings read the same as LF.
- **Folders whose names encode alike** (`my-app`, `my_app`) share one folder under `~/.claude/projects`. burnwhy picks by the `cwd` recorded in each transcript.
- **`--days` counts whole sessions** whose file changed in the window, including requests made before it.
- **Damaged lines.** A line that can't be parsed is skipped and counted in the footer. If a crash left a cut-off line with a complete entry glued after it, the complete entry is recovered.
- **Prices.** `prices.json` has Anthropic list prices only. The Fable and Mythos models are left out because their model ids aren't confirmed, so they show as unpriced.
- **Codex image sizing is assumed.** burnwhy sizes every Codex image like gpt-5.2 in [OpenAI's table](https://developers.openai.com/api/docs/guides/images-vision): fitted in 2,048 px, one token per 32×32 patch, ×1.2, so at most 4,916 tokens. The table differs by model: gpt-5.1 and older use tiles, and gpt-5.5 allows up to 10,000 patches and 6,000 px at `original` and `auto`. burnwhy doesn't know which detail level Codex sent an image at, so it doesn't switch sizing by model. A 2560×1600 screenshot counts as 3,072 tokens here and would be 4,800 at gpt-5.5's `auto`; the difference shows up as a jump (found as hidden content above the step bar, spread below it). The image note's 4,916-token bound rests on the same assumption.
- **Only Claude Code and Codex.** No Cursor, Gemini CLI or opencode yet.

## Licence

MIT. See [LICENSE](LICENSE).
