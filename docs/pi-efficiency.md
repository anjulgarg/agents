# Pi context efficiency

The Pi profile keeps routine development tools immediately available while deferring larger,
specialized tool definitions until they are needed. This reduces the initial tool context without
removing capabilities.

## Tool availability

A fresh session provides file inspection and editing, shell commands, file search, background jobs,
todos, tool discovery and provider-specific web search. Pi loads these tool definitions on demand:

- `lsp` for JavaScript and TypeScript navigation, diagnostics and rename
- `question` for interactive choices
- `checkpoint` for creating and listing Git snapshots on supported platforms
- `subagent`
- `memory`
- `handoff`

Automatic Git snapshots and the slash commands for checkpoints and LSP status still work before
the model loads the corresponding tools. The first use can take an extra discovery call. Each
deferred tool carries its usage guidance in its description to keep the system prompt stable.

The model finds and loads them with Pi's built-in `tool_search` tool. Pi registers `tool_search`
inactive, so these extensions activate it at session start, the same way Pi's MCP extension does for
deferred MCP tools. Tools loaded by `tool_search` are recorded in the session and stay declared on
that branch; a new session returns to the smaller default surface. Subagent children do not activate
`tool_search` themselves and never receive `subagent` or `handoff`.

MCP uses Pi's built-in support. Configure servers in `~/.pi/agent/mcp.json` or a trusted project's
`.pi/mcp.json`, and manage them with `/mcp` or `pi mcp`. Pi connects enabled servers in the background
and controls their tool exposure through `codemode`, `tool_search`, or direct tools.

Bash and web search accept optional progress labels. Keep them brief for readability. The activity
view clips long labels to fit without rejecting the tool call.

## Cache-stable parent context

For the first-party parent, the system prompt is immutable after the first provider request. Changes to
memory, todo, or plan-mode state are emitted as hidden authoritative tail messages instead. Each new
snapshot supersedes older snapshots, while older entries remain in the branch so an unchanged prefix can
remain reusable for providers that support prefix caching. This is a cache-stability design, not a claim
that every provider will cache the prefix.

Deferred tool loading is branch-local and owned by Pi. Parent subagent management tools are monotonic
within a branch, but inactive calls remain runtime-guarded and are rejected when their current state is
not valid.

Native deferred tool loading can preserve a prefix only when prompt metadata is unchanged. Fallback providers
may invalidate or rebuild cache when schemas are added. Native MCP prompt metadata and tool exposure
are Pi-owned and outside this guarantee. Subagent child initial prompts and isolated utility completions use
separate provider requests and are outside the parent invariant.

## Optional tool summaries

Open `/foreman:settings` → **Tool summaries**, choose a model or **Compaction model**, and confirm
the destination. The latter option requires a configured compaction model. This global preference defaults to off and survives restarts. Changing the
destination requires fresh confirmation. Select **Off** in the same menu to
revoke permission and cancel pending summary requests in this session. If the model is missing
or unavailable, no summary request is made. The conversation model is never a fallback.

On Bash and `job`, the parent can request `summarize: true` when large, repetitive output is
expected and a lossy summary is enough. `summaryFocus` optionally names facts to preserve;
otherwise `label` supplies the focus. Omit `summarize` for exact evidence or sensitive output.
The approved provider **receives the captured output without secret screening**, plus purpose,
focus and execution metadata, not the conversation, tool definitions or a separate command field.

Below roughly 1,500 tokens (four characters per token) the original path is unchanged. Larger
requests use a separate tool-free extraction prompt, minimal supported reasoning and standard
speed. Errors, incomplete replies and a 10-second timeout fall back to the ordinary Bash result or short job
wake without rerunning the command. Exit status comes from the process, not the summary.
Ctrl+O shows the summary and original bounded capture. Jobs retain up to 50 KiB live; after a
restart only the persisted 2 KiB tail is available. `job_result` still returns captured evidence.
A summary may omit facts or include mistakes. An extra model call can reduce parent context but
adds latency and may cost more, especially when the normal job wake alone would have sufficed.

## Context diagnostics

Open `/context` and press `End` to see diagnostics. Use the arrow or page keys to scroll and `Esc`
to close. Reopen to refresh. The inspector does not send prompts, run tools or save a profiling log.

The **Conversation** section estimates **Visible chat** (user messages, assistant text and displayed
extension messages), **Tool inputs** (the calls and arguments the assistant generated), and **Hidden
context** (reasoning, non-displayed extension messages, summaries and retained shell context). Tool
results, the system prompt and tool definitions have their own sections. The breakdown uses the
active branch after compaction and context edits. Its estimates need not add up to the overall usage
Pi reports from the latest model response.

- **Tool output and summaries** use the active context after compaction. Token counts and savings
  are estimates from tool results and their summary metadata, not provider billing. Request-only
  changes such as duplicate-read masking can make actual input smaller.
- **Large Bash** counts active Bash results at or above the 1,500-token threshold, using the
  original size for summarized results. It separates calls that did not request a summary from
  requests that returned the original output. Calls without matching arguments are unclassified.
  Tool errors without a summary are excluded. Current model availability does not establish why
  a past result was not summarized.
- **Summary calls** counts Bash and job summary attempts since load, including failed requests
  and timeouts that fell back. It excludes calls skipped before sending, such as small outputs.
  Costs cover only attempts with reported prices. The counters reset on session reload, not
  compaction. A job’s short completion notice is not a large Bash result.
- **Cache reuse** compares the current branch with its last 10 assistant requests that have complete
  prompt counts and at least one prompt token. It divides cache reads by all prompt tokens,
  including writes. Uncached means no cache reads were reported, not that we know why.
- **Prompt cost and savings** use the estimates already recorded with request usage, not bills. A
  cost category is unknown if any of its tokens lack a positive price. Savings compare the prompt
  cost, including cache writes, with the cost of pricing the same tokens at each request's uncached
  input rate. The percentage uses that all-uncached cost as the baseline. Writes can make caching
  cost more. The view shows how many requests could be compared when pricing coverage is partial.
- **Usage** keeps recorded compaction and tree summaries separate from conversation cost. `~`
  marks estimates. Auxiliary calls that report no usage are not included.
- **First token and output speed** use up to 50 recent assistant requests since load. Timing starts
  at Pi's provider request hook and measures the first streamed delta, including thinking or tool
  arguments, not necessarily visible prose. Speed is estimated after that delta. Missing events,
  very short streams and failed requests can leave metrics unavailable.
- **Compaction** shows the current strategy, checkpoint state and reuse counters when the utility-model
  extension is loaded. Discarded checkpoint costs are shown only when usage was available. Runtime
  counters reset on session replacement or reload; they are not reconstructed from old transcripts.

## Codex Fast mode

Use `/fast on` to request priority processing for conversations on supported `openai-codex`
models, including GPT-6 Luna and GPT-6.2 Sol. Fast mode uses more Codex credits. Use
`/fast status` to check availability for the selected model and `/fast off` to disable it.
This preference is separate from compaction speed.

## Compaction

Pi controls its normal automatic compaction threshold. Foreman can also compact idle TUI sessions. Open `/foreman:settings` → **Compaction model** to set the global preference.
Selecting **fast** for a Codex model requests priority processing for compaction only, which can cost extra.
Choose **Native** to restore Pi's active-model selection.

Every session loading Foreman’s utility-model extension starts in `adaptive` mode. With a configured
model it summarizes older history in one request and keeps recent turns intact when possible. It also masks large, repeated file reads in
outgoing conversation requests, even without a configured model. Masking can break prompt caching.
It does not delete transcript entries or prune the text Pi uses for summarization. See
[architecture](architecture.md) for thresholds. Choose **Compaction strategy → native** in `/foreman:settings` to disable all
optimizations for this session without clearing the model preference. Reload restores `adaptive`.

The compaction receipt shows the saved summary above the token, time and cost metrics.
With `Ctrl+O`, Pi shows the summary and the receipt adds diagnostics instead.

With a compaction model set, adaptive mode can prepare an in-memory summary (checkpoint) without changing the conversation.

**Idle compaction** defaults to On in `/foreman:settings`. At 100,000 tokens or more, Foreman prepares a checkpoint after four idle minutes in the TUI. It applies it at estimated cache expiry, or after 15 idle minutes if the model has no known lifetime. A recorded cache refresh moves the estimate. This is not a provider guarantee. If expiry comes first, Foreman waits until the checkpoint is ready.

Returning before application cancels the timer, not the checkpoint. A later idle period can reuse it if the summary plus retained turns and newer messages is estimated below 100,000 tokens and fits the normal safety limit. Otherwise Foreman tries a fresh summary. Normal automatic compaction can still use the previous checkpoint if that attempt fails. Foreman skips idle application during active work or queued input, or with an editor draft. An idle miss never requests a foreground summary.

Pi redraws the transcript on compaction. Earlier messages remain in the session but may disappear from view. A muted receipt identifies idle compaction. `/context` shows checkpoint status and estimated timing when scheduled. Turn off **Idle compaction** to disable the timer without disabling the near-limit behavior below.

**Near the context limit**, adaptive mode still prepares a checkpoint immediately after a run.
With a 272,000-token window and the default reserve, preparation can start at 239,232 tokens. Pi
still automatically compacts above 255,616. Both idle and near-limit checkpoints keep recent turns
verbatim, plus anything added after preparation. Pi's `compaction.keepRecentTokens` setting (default
20,000) controls how many complete turns fit. The latest turn is kept even if it exceeds that target.
If there is no older conversation to summarize or the latest turn is too large for safe reuse, Foreman
skips the checkpoint. Normal compaction can still split an oversized turn to recover space.
Use `/compact <focus>` for a fresh summary instead.
Background work costs credits even if discarded. Switch to `hybrid` to disable it without giving up
one-request summaries. See [architecture](architecture.md) for the adaptive threshold formula.

For more native headroom, configure Pi directly. Settings remain user-owned and are not installed by
the stack:

```json
{
	"compaction": {
		"reserveTokens": 32000
	}
}
```

## Compaction benchmark

`scripts/benchmark-compaction.ts` compares Pi's native compaction with Foreman's experimental hybrid
strategy (**Compaction strategy → hybrid** in `/foreman:settings`). Both strategies call Pi's public `compact()` with the same
synthetic preparation, model, thinking level and speed. The hybrid side uses the same helpers as the
extension. The script never reads sessions or saves benchmark outputs.

```bash
node_modules/.bin/tsx scripts/benchmark-compaction.ts          # offline, stubbed provider
node_modules/.bin/tsx scripts/benchmark-compaction.ts --live   # approved synthetic live run only
```

The run has five matched pairs. Two split fixtures each run in both orders. One is a short queue task.
The other is a tool-heavy migration of about 10k tokens before Pi truncates each tool result to
2,000 characters for summarization. A non-split pair is added. Native split uses
two requests and hybrid uses one, so the plan is exactly 14 provider requests. The script refuses to
start if the plan exceeds 14 and refuses any request past the cap. Each fixture includes earlier
decisions, exact constraints, file names, an unresolved error, the next action and superseded decoys.
Offline, it checks request counts, that the first kept entry and token count are unchanged, and that the
input preparation is not modified. Stub runs say nothing about latency, cost or quality.

`--live` builds `ModelRuntime.create({ allowModelNetwork: false, modelsPath: null })` with your existing
Pi credentials. It requires exactly `openai-codex/gpt-6-luna` from the available snapshot, with
`medium` thinking and the priority payload. It uses SSE transport, `maxRetries: 0`, no summarizer
retry policy, a 16k output cap for both sides, a 120s timeout per request and a 20 minute limit for the
whole run. It fails closed if the model is unavailable or a response is malformed. After a failure it
stops sending and reports only what completed.

Output is JSON lines on stdout. The rubric and per-fixture facts come first. Next come the blinded
summaries in random order, keyed by opaque IDs. The mapping and metrics follow a separator line: each
run's strategy, order, request count, estimated input (characters / 4), usage, cost, reported service tier
and elapsed time (live only), invariant checks, and keyword hints. Costs are catalog estimates unless
`costFromProvider` is true. Score the summaries before
reading past the separator. Keyword hints are not quality scores. Adopt hybrid only if every critical
fact is kept, there are no new contradictions, and median split latency is at least 20% lower without
a higher median cost. With 4 split pairs, results are indicative, not conclusive. Blinding is partial.
Native split summaries keep Pi's `Turn Context (split turn)` heading, so reviewers can often guess the
strategy. Score against the fact list rather than style.

### Initial comparison (Pi 1.10.0)

Four synthetic split pairs on Luna medium, priority requested, produced these results:

| Split metric                            |    Native |    Hybrid |
| --------------------------------------- | --------: | --------: |
| Median elapsed                          |     8.70s |     5.78s |
| Requests per compaction                 |         2 |         1 |
| Median estimated cost                   | $0.000584 | $0.000542 |
| Required facts retained (manual review) |     27/30 |     30/30 |

Both preserved the next action. Native omitted the error type once and the failure line twice.
Hybrid introduced no observed contradictions. It won three pairs; in one tool-heavy pair it took
11.73s versus 9.21s. The non-split control was essentially tied (5.32s vs 5.35s). All 14 responses
reported `default`, not `priority`. The comparison measures the summary strategy, not masking,
xhigh reasoning or the effect of priority. These fixtures are not representative of every session.

This comparison did not measure background checkpoints or how often they are reused.

## Activity

LSP calls share the activity tree with shell commands and jobs. Their action and source position
appear inline; Ctrl+O reveals the full call and result.

TypeScript and JavaScript lookups use the semantic server from the first request. A cold lookup
can take longer while the project loads, but it avoids file-only results from the syntax server.
Files outside the configured project can still be missed. Cross-check with text search before
removing or renaming a symbol across projects.

The live action tree renders in the conversation, in the first quiet tool row for that message.
Pi shows pending `Steering:` and `Follow-up:` messages below it, above the separate animated status
line. Steering takes effect at the next interruption point; follow-ups wait for completion. Only
delivery starts a new tree. Pi still owns queue ordering and editing.

The fixed line above the editor shows the intent announced by `announce_step`. It stays visible
through related calls, thinking and commentary until the next announcement or a streamed final
answer. Providers without a final-answer signal keep the intent until settlement. Without an
announcement, the line shows `Waiting…`, `Thinking…` or `Responding…`. Input prompts take priority.
The flower shows elapsed activity and, when different, total active time alongside generated tokens
(`↓`), input tokens (`↑`) and thinking effort. Token totals cover all requests in the run. While
streaming, Pi estimates input from context usage and output from new text, thinking and tool
arguments. Provider totals replace estimates when available. Cached input counts toward `↑`.

Bash logs stay out of the fixed status line. Use `Ctrl+O` to see them. Live status updates do not run a
model. For substantial work, the instructions ask for short visible commentary before the tool batch
in the same assistant response, not a separate narration turn.

As the next visible reply starts, the live tree collapses to a muted history line in the first tool's slot. More tools after commentary open a new tree. After a tool-backed
answer finishes, `✻ Worked for 8s · done 3:34 PM` appears below it. Time includes the streamed
answer, excludes time waiting for dialogs and stays fixed on replay. Child threads use the same
clock and `Ctrl+O` counts. A focused child paints fast command previews before showing results.
Text-only replies and notification-only turns leave no receipt.
Old zero-tool receipts stay hidden. `Ctrl+O` reveals file, tool and token counts.
The footer is display-only. Existing entries retain their original placement. The old standalone conversation separators remain hidden.
Hidden job, todo and subagent turns that finish without a visible answer leave no receipt, even
when they use tools. Replay also hides those old receipts. A visible answer after tool work keeps
its receipt. Failure labels and error coloring are omitted. Other
historical legacy announcement receipts remain readable.

## Inline action tree

In minimal mode, consecutive tool calls between visible messages leave one summary in the transcript:

```text
Called Atlassian, ran 2 shell commands
Edited 2 files, ran 1 shell command · 1 failed
```

`Ctrl+O` replaces summaries with individual calls and results. Counts come from recorded tool results, not model requests. They count operations, not unique paths. Calls are grouped by first appearance, including direct MCP calls by server and recorded nested calls inside codemode. The summary does not include arguments, output or progress labels. Tools with their own UI, such as the todo list, are not repeated. Child threads use the same summaries. Reopening a session rebuilds the rows from retained history without adding session entries or model tokens.

A solid dot pulses between accent and dim every 500 ms while the batch runs. Its elapsed time
excludes blocking prompts, stops when work finishes, and restarts for the next batch. The bottom
flower remains independent of the inline tree.

```text
 ● Running authentication tests… · 2s
 ╰─  $ npm test -- auth.test.ts

 Steering: Include the sign-out flow too.
 ✽ Verifying sign-in… (8s · 12s total · ↓ 302 tokens · ↑ 5k tokens · medium effort)
```

Elapsed times start at `<0.1s`, use tenths during the first second, then show whole seconds.
Batch `announce_step` with the first operation of each meaningful phase. Use short tool labels
for individual operations. Send the Bash `label` before `command` so the tree can show it early.
The fixed line shortens intent beyond 48 columns at a word boundary when possible.
File paths appear below the generic operation. Mixed batches count calls by
operation and sum actual successful edit diffs. Each successful edit shows its own `+added −removed`
beside the filename. For writes, `+N` means lines written, not net additions when overwriting a file.
Zero counts are omitted. The counts stay together on a continuation line if needed, and completed
file paths wrap at directory boundaries where possible.
`announce_step` does not create a row or replace visible assistant commentary.

```text
 ● Making 1 edit +2 −1, running 2 shell commands… · 4s
 ├─  Edit   scratchpad.md +2 −1
 ╰─  Bash   $ sleep 5 && cat scratchpad.md
```

Up to four children are visible. A muted five-character tool name and two spaces precede each detail.
Wrapped lines align with the detail. Below 20 columns the tree drops tool names to preserve content.
Running tool names and details share a broad, high-contrast 1.5-second shimmer, including on wrapped lines. The tree reuses existing redraws at most once per 100 ms for the effect, without another timer. Calls finishing within 220 ms skip the shimmer. Queued rows are dim. Branches and finished rows stay muted, except for green additions and red removals. The final or only child uses `╰─`; earlier children use `├─`. Active operations take priority over completed results. The tree
tracks calls from the first assistant snapshot that includes them, even when several arrive together.
Paths and labels update in place. Elapsed time includes argument generation, but not earlier thinking.
A collapsed foreground preview that can be shown but has not rendered can yield for its first
frame (up to 40 ms). Expanded output and previews that are hidden or already painted do not wait.
Rows omit status icons. Individual failures use `Failed:` and background jobs show non-success outcomes beside the label. Ctrl+O shows individual calls and results instead of the
live tree. Toggling details does not add status lines to the transcript.

Bash shows `Writing command…` while arguments stream, then previews the complete command. Except for completed edits and writes, each child detail wraps to the terminal width for up to five lines. Only overflow beyond the fifth line is truncated.
Consecutive Bash calls reuse one row. A single labeled command keeps its intent in the heading during preparation. Queued commands and parallel command counts remain explicit. In a Bash-only batch the heading and command can stay paired for 1,000 ms while other
previews arrive. A running command takes priority over those previews as soon as execution begins.
Failures, masked previews, and the final answer also bypass the hold. A completed
batch reads `Ran 4 commands` or includes the failure count, as in `Ran 4 commands · 1 failed`. Common credential patterns suppress the
entire command child, leaving the heading without a placeholder. This is best effort: do not put secrets in commands or labels. Tool history is unchanged.

Successful Bash-only groups show just `Ran N shell commands`. Mixed batches and failures keep
the details. Codex and Ollama web search show the research label and query count
in the tree. `Ctrl+O` reveals the full queries and results.

## Background jobs and bottom activity panel

Background jobs and subagents share a four-row, scrollable activity list below the Foreman status
line. Job rows show the label, not the command, along with elapsed time and a `job` marker. From an
empty editor, press `↓` to select a row, then Enter to open that job's live output directly. Terminal
jobs leave the activity list automatically. Use `/jobs` for history and management: Enter opens
output and `x` twice stops the selected job.

Completion receipts track only jobs still running from that turn. Job outcomes share the live
activity tree with foreground work. Completed commands yield to job labels, outcome marks and
durations. Between turns the same tree temporarily uses the bottom panel. The response replaces
the tree with one receipt, not a chat entry per job. Use `Ctrl+O` for tools.
Starting a job or retrieving its output never counts as success. The UI needs no model call.

A completion still wakes the agent to resume dependent work. Completions within a fixed 100 ms
window share one wake. Each result reports status, elapsed time, output size and, when recognized
in the captured tail, Vitest or Node test counts. Arbitrary log text is not copied into the wake.
Use `job_result` for missing evidence, such as detailed failures, not to reconfirm an exit code.

The shared panel remains capped at 10 lines, including separators, for other sections such as todos.

Extensions add declarative sections through the shared TUI bottom-panel compositor. It centralizes
ordering, allocation, truncation, separators, repaint scheduling, and cleanup so future sections do
not need another fixed widget or animation loop. A Jiti-safe process-wide coordinator owns every
project-controlled visual frame source and synchronously batches their render requests onto 100 ms
boundaries; slower requests round up to a multiple of that cadence. Tool shimmer, panel
activity, and full-screen extension spinners all subscribe to that clock. Pi’s loader cycles through the flower frames while work is active. The completion line stays still.
With `minimal-mode`, full Bash output and job tool details appear only when expanded with `Ctrl+O`.

## Todo lifecycle

The `todo` tool remains immediately available. Related status changes can be applied atomically with
one `update` call, producing one persisted snapshot. Existing single-item actions remain supported
and idempotent.

Replacing a list automatically starts its first open item when no item is already active. Completing
the sole in-progress item starts the next open item, and the widget hides when every item is done.
The five visible widget slots prioritize unfinished items in list order. When fewer than five unfinished
items remain, the latest completed items in list order fill the leading slots; older completed items move
behind the `+ N more` overflow hint. Compact mutation receipts omit the repeated full queue; `/todos`
and tool details still expose the complete state. A changed queue is attached to the next turn;
unchanged snapshots are skipped. Agent-created todos never start a turn. `/todos:add` starts work
immediately when idle. During a run, additions share one follow-up with the latest unfinished list
when the run settles. Aborting the run cancels that follow-up. Only mark work complete after verification.
