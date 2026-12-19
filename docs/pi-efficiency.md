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

Interactive Pi shows one spinner with elapsed time. For long tasks, the model can call `announce_step`
alongside real work to replace `Working` with a short phase label. Labels do not add transcript rows.
Only successful edits and writes leave a muted file count before the final assistant message.
New turns no longer add a horizontal divider. Resumed sessions hide old dividers too.
A parent turn
triggered only by a hidden subagent completion wake does not create a receipt unless it performs tool
work. New no-op wake responses suppress the `(blank)` sentinel; persisted no-op wake receipts and their
separators stay hidden when older sessions render. Failure labels and error coloring are omitted. Other
historical legacy announcement receipts remain readable.

## Bottom activity panel

Live async commands, subagent activity, and todos share one fixed panel above the editor instead of
animating transcript rows. The panel is capped at 10 lines and inserts a blank line between visible
sections. Async commands appear first with up to 3 lines, subagents next with 1 line, and todos last
with up to 6 lines. When the combined cap applies, earlier sections reserve space for later ones and
each overflowing section uses a `+ N more` hint.

Extensions add declarative sections through the shared TUI bottom-panel compositor. It centralizes
ordering, allocation, truncation, separators, repaint scheduling, and cleanup so future sections do
not need another fixed widget or animation loop. A Jiti-safe process-wide coordinator owns every
project-controlled visual frame source and synchronously batches their render requests onto 100 ms
boundaries; slower requests round up to a multiple of that cadence. Tool and job shimmer, panel
activity, and full-screen extension spinners all subscribe to that clock. The `Working` indicator uses
single-frame updates from the same coordinator instead of Pi's independent 80 ms loader timer. It
advances every glyph in sequence without frame skipping.
Completed jobs leave the panel. With `minimal-mode`, Bash output and job receipts, including
nonzero exits, appear only when expanded with `Ctrl+O`.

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
