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

## Compaction

Pi owns conversation compaction. The stack ships no compaction extension, model override, or overflow
guard. For more native headroom, users can configure Pi directly. Settings remain user-owned and are not
installed by the stack:

```json
{
	"compaction": {
		"reserveTokens": 32000
	}
}
```

## Activity

The live action tree renders in the conversation, in the first quiet tool row for that message.
Pi shows pending `Steering:` and `Follow-up:` messages below it, above the separate animated
`Working…` indicator. Steering takes effect at the next interruption point; follow-ups wait for
completion. Only delivery starts a new tree. Pi still owns queue ordering and editing.

The bottom flower shows total active time, generated tokens (`↓`), input tokens (`↑`) and Pi’s
current thinking level. Totals cover all requests in this run. While streaming, the input estimate
comes from context usage and output is estimated from new text, thinking and tool arguments.
Provider totals replace estimates when available. Cached input counts toward `↑`.

Once operations finish, the tree folds into `✻ Worked for 8s · done 3:34 PM` as the response starts,
before text appears. More tool calls after commentary open a new tree. Only the terminal response
saves the summary. The local clock and elapsed time stay fixed while the answer streams and on replay. `Ctrl+O` reveals file, tool and token counts.
New turns no longer add a horizontal divider. Resumed sessions hide old dividers too.
A parent turn triggered only by a hidden subagent completion wake does not create a receipt unless it performs tool
work. New no-op wake responses suppress the `(blank)` sentinel; persisted no-op wake receipts and their
separators stay hidden when older sessions render. Failure labels and error coloring are omitted. Other
historical legacy announcement receipts remain readable.

## Inline action tree

A solid dot pulses between accent and dim every 500 ms while the batch runs. Its elapsed time
excludes blocking prompts, stops when work finishes, and restarts for the next batch. The
independent bottom flower keeps showing total run time.

```text
 ● Running authentication tests… · 2s
  ⎿  $ npm test -- auth.test.ts

 Steering: Include the sign-out flow too.
 ✽ Working… (12s · ↓ 302 tokens · ↑ 5k tokens · medium effort)
```

Elapsed times start at `<0.1s`, use tenths during the first second, then show whole seconds.
Bash asks for a `label` of at most ten words before `command`. Headings wrap instead of clipping. A single
command keeps its label after completion. If the label is missing, the heading falls back to the
current phase, then `Running shell command`. A single file operation uses its verb and filename. Mixed batches count calls by
operation and sum actual successful edit diffs. Writes show lines written, not invented additions.
`announce_step` can supply a fallback phase label and never creates a row or a model request.

```text
 ● Making 1 edit +2 −1, running 2 shell commands… · 4s
  ├─ ✓ scratchpad.md
  └─ $ sleep 5 && cat scratchpad.md
```

Up to four child rows are visible, all muted gray. A single child uses `⎿`; multiple children use
connected `├─` and `└─` branches. Active operations take priority over completed results. Calls appear
as arguments stream. If a file change or Bash preview has not yet rendered, the tool yields for its
first frame (up to 40 ms). Only execution results produce `✓` or `✗`. Ctrl+O shows individual calls
and results instead of the live tree. Toggling details does not add status lines to the transcript.

Bash previews the command as it streams, withholding the unfinished word. The final preview is
clipped to the terminal width.
Consecutive Bash calls reuse one row. In a Bash-only batch the heading and command stay paired
for 1,000 ms before switching to the latest call, skipping intermediate previews. Streaming updates
for the same call, failures, masked previews, and the final answer do not wait for this hold. A completed
batch reads `Ran 4 commands` or `Ran 4 commands · 1 failed`. Common credential patterns suppress the
entire preview. This is best effort: do not put secrets in commands or labels. Tool history is unchanged.

Successful Bash-only groups show just `Ran N shell commands`. Mixed batches and failures keep
the details. Codex and Ollama web search use a short research label and a query count in the
same tree. `Ctrl+O` reveals the full queries and results.

## Background jobs and bottom activity panel

Running jobs share one footer count. Press `↓` in an empty Foreman editor to open the job list,
or use `/jobs` when subagents own `↓`. Select with the arrows, press Enter for live output, or
press `x` twice to stop the selected job. Esc returns to the list or closes it.

Completion receipts track only jobs still running from that turn. Each terminal job produces
one outcome line with its label, status and duration, never a command or captured output.
Starting a job or retrieving its output never counts as success. No extra model request is needed.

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
and tool details still expose the complete state. At settlement, one hidden reconciliation turn may
continue verified open work, but
it does not recursively schedule itself.
