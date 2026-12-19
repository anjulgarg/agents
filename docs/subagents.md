# Subagents

The Pi subagent extension runs delegated work in separate Pi processes. Each invocation has its own run ID and task ID, reports per-invocation output and usage, and is reaped after it settles.

The parent cache-stability invariant does not cover a child's initial prompt or any isolated utility
completion: each is a separate provider request with its own prompt and cache behavior.

Spawn and resume return terminating tool results. Pi therefore skips the routine post-tool parent model
call, reaches `agent_settled`, and waits for an extension wake instead of giving the parent an opportunity
to poll. Independent parent tool work may be issued in the same tool-call batch; Pi only terminates a
batch when every result in it is terminating. Failures wake immediately. Successful tasks from one run
are combined into a single wake after that run becomes terminal, so staggered parallel completions do not
create repeated no-op parent turns. Active invocations also emit one bounded progress checkpoint every two
minutes; an outstanding checkpoint is deduplicated, and completion cancels its timer. New no-op wake
responses suppress the `(blank)` sentinel, while historical no-op turns render without their standalone
`Working...` receipt and separator artifacts.

## Ephemeral and persistent modes

Saved interactive Pi sessions default to **persistent** children. Their conversations are stored on disk, and any dedicated worktree is retained. Unsaved and noninteractive parents default to **ephemeral** children. Set `mode` explicitly for one-shot work that must not create a resumable child session:

```json
{
	"task": "Inspect the parser and report likely defects",
	"mode": "ephemeral"
}
```

The `task` field carries the complete parent-authored delegation brief directly. Parents must not create prompt or system-prompt files merely for native children to read. Existing files should be referenced only when they are source material to inspect. The extension retains ownership of its fixed child safety prompt and passes that prompt through an internal mode-`0600` temporary file required by Pi's `--append-system-prompt`; this is not a parent-facing handoff contract.

To require a resumable conversation, specify persistent mode. This requires a saved parent:

```json
{
	"task": "Investigate the parser and record your evidence",
	"mode": "persistent"
}
```

The spawn result includes a stable `sessionId`. Every invocation still receives a new run ID and task ID.

Persistent mode also works in parallel calls. A task-level `mode` overrides the top-level default, so one call may contain persistent and ephemeral tasks. One call accepts up to 10 tasks, and the supervisor runs at most 10 child agents concurrently across all active runs. Set `maxConcurrency` lower to queue excess tasks intentionally.

## Resume and management

Resume an idle session with its stable ID and a new prompt.

```json
{
	"sessionId": "<stable-child-session-id>",
	"task": "Continue from your earlier evidence and implement the fix"
}
```

`subagent_resume` reopens the same native Pi JSONL session. It restores the original model, thinking level, tool allowlist, trust setting, cwd or retained worktree, workspace mode, and generated system prompt. It accepts no execution-contract overrides. Output and usage remain scoped to the new invocation.

Use `subagent_sessions` with no ID to list visible sessions, or pass `sessionId` to inspect one. Its safe view includes lifecycle state, execution summary, latest run and task references, timestamps, and diagnostics. It omits transcripts, system prompts, credentials, lock nonces, and process ownership tokens.

Use `subagent_close` to make an idle session, or a blocked session with no active lock, non-resumable. Close is logical and non-destructive. It does not delete the child transcript, unknown runtime files, worktrees, branches, or repository changes.

## Conversation and compaction semantics

A resumed child receives normal Pi session context from the same append-only JSONL conversation. If Pi compacted that conversation, the child receives the stored compaction summary and retained tail. The complete transcript remains on disk according to Pi's normal session format.

The conversation view reads that durable active branch, merges any live resumed events, and displays cumulative turns, tokens, and cost across invocations. Repeated resumes remain one thread even though each invocation has a distinct run ID and task ID.

Ephemeral children remain one-shot and non-resumable, but their final read-only transcript is retained in `/subagent` history. Before terminal cleanup, the supervisor freezes completed messages plus the latest streaming assistant snapshot. The runtime writes that transcript once as a dedicated `subagent-transcript` entry in the parent session, separate from repeatedly updated orchestration state. Successful completion, failure, timeout, and manual termination follow the same retention path. Reloading a persisted parent session restores those historical ephemeral messages; an unsaved parent retains them only for its current process lifetime. Status, result, wake, and session-management payloads continue to omit transcripts.

A persistent child cannot invoke subagent or subagent-management tools. Dependency outputs may still be supplied through `inputFrom` when spawning or resuming.

Children inherit the parent's active tool allowlist. When that allowlist has no native MCP access (`codemode`, `tool_search`, MCP tools, or resource tools), the child uses Pi's `--no-mcp` flag instead of connecting configured servers. Native MCP tools remain available when inherited; no adapter-specific config or flag is used. Because the parent keeps `tool_search` active for its deferred tools, children usually inherit it and connect configured MCP servers.

## Progress checkpoints and timeouts

A progress checkpoint contains observable activity, not a transcript or a semantic verdict. Its bounded
payload reports elapsed time, event age, turns, output-token and cost totals plus deltas, tool counts, at
most six recent tools, changed files, structured recent errors, and consecutive tool failures. If activity
is healthy, the parent settles without calling `subagent_status`. Steering or aborting may use one fresh
status snapshot for race-safe evidence. An active `subagent_status` result is terminating, so an accidental
check cannot become a polling loop. There is no watchdog, stuck detector, heuristic health signal,
acknowledgment tool, or mutation-based progress verdict. Only checkpoints, explicit parent decisions,
hard invocation deadlines, and deterministic process cleanup affect supervision.

Set `access` to `read-only` or `write`; write is the backward-compatible default. Read-only tasks omit the
built-in `edit` and `write` tools and do not treat missing mutations as lack of progress. Shell access still
requires the child to honor the read-only system contract. Hard per-invocation timeouts default to 15
minutes for read-only work and 30 minutes for write work. `timeoutMinutes` may override the default up to
60 minutes. Activity does not reset the deadline, and each persistent resume starts a fresh invocation
timeout using the stored execution contract. A hard timeout snapshots the child transcript before process-group termination, including the latest partial assistant response, so timeout diagnostics do not replace earlier activity.

## Provider failure recovery

Pi's native retry policy is enabled by default. After native retries are exhausted, the subagent lifecycle schedules hidden recovery turns that preserve the current session context instead of treating a failed assistant response as successful or immediately killing the child. Recovery continues for up to one minute from the first consecutive transient failure, with exponential backoff capped at 30 seconds. An optional attempt cap remains available for tests and local safety overrides, but the normal budget is time-based. Operators may raise the native budget in their local Pi settings with `retry.maxRetries` and `retry.provider.maxRetries`; personal settings remain outside this repository.

The recovery classifier retries transient HTTP 429 and 5xx responses, upstream connection, socket, timeout, overload, rate-limit, and unstructured Responses API failures such as `Unknown error (no error details in response)`. Authentication, quota, invalid-request, content-policy, and context failures remain fail-fast. Successful assistant calls reset the one-minute window, so intermittent Azure failures do not consume an earlier outage budget. Intermediate transient failure messages stay out of the child transcript; if the window expires, the final provider diagnostic is shown to the parent. A new user turn, model change, or new session starts a fresh window.

## Interactive conversations

The list below the Foreman status line shows up to five active or queued agents at a time. Each row shows the first line of the task and a right-aligned timer. Without the Foreman UI extension, the list appears directly below the editor. With an empty editor, press **Down** to select the first row, **Up/Down** to move, and **Enter** to open the selected conversation. **Esc** returns to the parent. A finished agent disappears from the list immediately without closing an open conversation. When all work finishes, the list disappears.

Use **`/subagent`** to browse all active and completed conversations in this session. Select a row and press Enter to open it, or Tab to inspect its details. Opening a conversation does not start a worker.

Type in the child editor and press Enter to steer a running child or resume an idle persistent conversation. The parent and siblings can continue working. A resumed child returns to the active list, using its original execution contract and the same checks as `subagent_resume`. Queued, starting, stopping, closed, blocked and completed one-shot agents cannot take messages. If sending fails, the editor keeps the draft. Drafts and scroll positions are separate per conversation and are not saved across reloads or parent branch changes.

### Header

The header is provider-qualified and responsive. The wide title follows `✓ Subagent 1/1 · openai-codex/gpt-5.6 luna max · 168k/258k · persistent`: an icon-only status directly prefixes the subagent position without a dot separator, followed by the full provider/model label with thinking effort appended, true context occupancy, and the mode. The running loader and subagent identity share the parent activity indicator's red pastel; model, context, mode, and separators use distinct colors from the parent status-line palette. Provider prefixes remain visible while model IDs are normalized for reading; the stored model identity is never changed. Status uses the same semantic accent as the parent activity indicator while running, such as `◒`, then failure or success coloring for `✗` or `✓`; status words never appear next to the icon in the title.

At narrow widths the title keeps the prefixed status and subagent position plus the readable model, and moves context, mode, and compact cumulative usage into wrapped secondary metadata together with token speed. Cumulative usage updates after each completed assistant turn, moves from the transcript bottom into this metadata, and renders like `↻ 18 · ⇅ 317k · $0.0045`; the standard Unicode `⇅` marks combined input/output/cache token traffic, and larger totals use compact lowercase units such as `⇅ 5.5m`. Persistent session IDs are hidden from the visual UI and remain programmatic control identifiers, not visual metadata. Shared workspace text is hidden. Tasks with verified worktree branch metadata show the real branch as `󰙅 <branch>` followed by compact usage; the marker is omitted when no actual branch metadata exists. The complete branch is shown whenever it fits, and only the branch is truncated with `…` when needed to preserve usage. Secondary metadata wraps to the exact terminal width. Static child `mcp` status is filtered while meaningful custom statuses remain.

### Context occupancy

The context segment comes from the child's Pi `get_session_stats` RPC snapshot (`contextUsage`), never from cumulative billed input/output traffic. Known occupancy renders compactly as `168k/258k`; unknown tokens right after compaction render as `unknown/258k`; an absent or invalid snapshot renders `context unavailable`. Cumulative turns, tokens, and cost are separate from the context segment and render as compact cumulative usage in secondary header metadata, not at the transcript bottom.

### Transcript and grouping

Supported parent tools (read, find, grep, ls, edit) render with the same compact presentation and soft grouping as the parent minimal transcript. Consecutive calls collapse into one leader row, `announce_step` does not break an eligible streak, and visible prose or user content does. Successful results collapse; failures keep an explicit row; bash and write remain individually visible. Ctrl+O expands per-call details. Tools outside the shared set keep Pi's generic tool rendering.

### Footer

Left/Right switches conversations when the child editor is empty. With a draft, arrows edit text instead. Tab switches between the editor and navigation controls, where Left/Right can switch without losing a draft. PgUp/PgDn scroll the transcript. In controls, press `k` twice to stop the selected agent or `Shift+K` twice to stop all. Esc cancels a pending confirmation or returns to the parent. Typing `k` or `K` in the editor never stops an agent.

## Ownership and branches

A persistent child belongs to the exact persisted parent session that created it. It survives a parent process restart and `/resume` of that parent. It is not globally discoverable or transferable and cannot be claimed from another parent or project session, `/new`, `/fork`, `/clone`, or a parent branch before the child was created.

The registry is reconstructed only from `subagent-session-state` entries visible on the active parent branch. Switching branches immediately changes which child sessions are visible.

Persistent mode requires the parent session to be saved on disk. An in-memory parent cannot create or resume a persistent child.

## Storage and retention

Child session files and lock state live below Pi's agent directory, partitioned by parent session ID. Tests and integrations can inject a separate state root. Runtime files are not package resources and are never written into this repository.

Terminal ephemeral transcripts are stored once in the parent session rather than in resumable child-session storage. They therefore follow the parent session's branch visibility and retention lifecycle. Persistent sessions have no automatic expiry or garbage collection. Logical close preserves their files. Destructive cleanup is intentionally not provided, so operators must treat retained transcripts as local sensitive data and manage storage through their normal Pi data-retention procedures.

## Process and lock safety

Every prompt starts a fresh RPC subprocess against the retained child session. After `agent_settled`, failure, timeout, or abort, the extension reaps the process group before returning the session to `idle`. No dormant child process remains between prompts.

An atomic per-session lock permits only one writer. A live owner is never replaced. On parent restart, an interrupted child is reaped only when its process and ownership token can be verified. Missing ownership, owner mismatch, unsafe storage paths, or unconfirmed cleanup leaves the session `blocked` with a diagnostic instead of risking concurrent JSONL writers.

A later cleanup retry may return a blocked invocation to idle only after process-group cleanup is confirmed. A blocked session can be inspected, and it can be logically closed only when no invocation lock remains.

## Resume validation

Before spawning a resumed child, the extension refuses the request when:

- the session is unknown, busy, blocked, closed, foreign, or absent from the active branch
- the stored model is unavailable or disabled
- a stored tool is no longer active in the parent
- the stored cwd or retained worktree is missing
- the original invocation required project trust and the current parent is untrusted
- the stored child path escapes its parent-partitioned runtime root

Resume never substitutes a different model, changes tools, lowers the frozen trust setting, or creates a replacement conversation.

## Worktrees

A persistent worktree session always resumes in its original retained worktree. Settlement, parent shutdown, and logical close preserve the worktree and branch, including uncommitted changes. If that worktree path is removed externally, resume fails before child creation.
