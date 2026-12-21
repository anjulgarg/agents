# Architecture and components

The repository is the authoritative local source. The CLI resolves selections through a static registry, inspects only approved destinations under the selected `--home`, plans exact changes, and applies them through a staged transaction with a per-home lock, backup, atomic receipt, and rollback.

## Data flow

1. `agents` parses a command, profile, category, or component selection.
2. The registry validates component resources and adds dependencies.
3. Status inspection compares source resources with approved outputs and the receipt at `~/.agents/anjulgarg-agents.json`.
4. The planner produces creates, updates, and deletes without writing.
5. Confirmation hands the plan to the transaction layer. It stages output, backs up affected paths, commits, and updates the receipt. A failure restores the backup.
6. `agents list` and `agents doctor` verify the result. Pi loads extensions, prompts, and themes through one filtered local package entry in settings.
7. `agents update` fast-forwards the checkout, reinstalls dependencies when `package.json` or `package-lock.json` changed, rebuilds, then starts the rebuilt CLI with `install --managed`, so the new catalog reinstalls exactly the components the receipt owns.

The receipt records the source checkout and its Git commit. Inspection uses that commit to tell a drifted copy whose source changed since install (run `agents update`) from a copy edited locally (`agents install` replaces it).

Unknown skills, unrelated JSON fields and hooks, credentials, authentication, sessions, state, and Pi package caches are outside ownership. Operations reject unsafe links, source/home overlap, malformed managed JSON, unsupported receipt versions, and concurrent locks. The lock file records the owning process; a lock left by a process that no longer runs is cleared automatically unless an interrupted transaction still needs recovery.

## Component catalog

| Category       | Installed role                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| `pi-skill`     | Skills installed under `~/.pi/agent/skills` for Pi.                                                               |
| `skill`        | Three shared skill directories under `~/.agents/skills`; each can be selected independently.                      |
| `pi-extension` | Local-package filters for 29 Pi entrypoints. Directory entrypoints retain their support files in this repository. |
| `pi-config`    | Pi keybindings. Models, MCP servers, and other personal settings remain user-owned.                               |
| `pi-prompt`    | The `orchestrate` prompt through the local Pi package.                                                            |
| `pi-theme`     | The `foreman` theme through the local Pi package.                                                                 |
| `instructions` | Separate components for Pi and for optional guidance in Codex, OpenCode, Claude Code and Cursor.                  |

Open `/foreman:settings` for Foreman settings. Type to search settings or use ↑/↓ to highlight a row and read its description. Enter or Space opens the inline model picker or cycles the compaction strategy. In the picker, type to filter by provider or model, then press Enter to select the model and its supported thinking level. Esc or Ctrl+C cancels an unfinished edit or closes the list. Completed selections save immediately. Model preferences are global across projects. Compaction strategy is session-only.

- **Utility model** (`~/.pi/agent/state/utility-model.json`) serves `/btw`, `/recap`, `/git:publish` commit drafts and, by default, session naming. **Active model** resets this preference. The active conversation model is also the fallback if the selected model is unavailable. For OpenAI Codex, choose **standard** or **fast** after the thinking level. Fast requests priority processing for utility tasks, including inherited session naming, and can cost extra credits. It does not affect fallback requests, compaction or `/fast`.
- **Session naming** (`session-title-model.json` in the same directory) can follow the utility model, use a separate model, or be turned off. This applies to future naming requests, including child sessions, not existing titles. Titles are two to five words in Title Case, without dashes, keeping acronyms and names as written.
- **Prompt suggestions** (`prompt-suggestions-model.json`) defaults to **Follow-ups only** and requires the Foreman editor. To also complete drafts as you type, choose **Utility model** (including its active-model fallback) or a dedicated model, then confirm **Allow**. A missing dedicated model pauses draft completion, not follow-ups. **Off** disables both. Existing model approvals continue to apply to drafts; earlier approvals to send expanded history are no longer used.
- **Tool summaries** (`tool-summary-model.json`) defaults to off unless previously approved. Choose a specific model or follow a configured compaction model. Confirm the destination before sharing output. Summaries always use minimal supported reasoning. See [tool summaries](pi-efficiency.md#optional-tool-summaries).
- **Compaction model** offers scoped direct models, or all available direct models when unscoped. Select **Native** to reset. For OpenAI Codex, select standard or fast speed after thinking level. Fast requests priority processing, which can cost extra credits. The provider determines whether it honors the request. Speed is independent of `/fast`.

This preference lives separately in `~/.pi/agent/state/compaction-model.json`. It applies to manual and automatic compaction across projects and subagents loading the extension. Choose a provider trusted to receive conversation history. Each compaction rechecks the session scope and uses Pi's summary logic. Adaptive mode adjusts the retention boundary as described below. Unavailable settings or a failed request fall back to native compaction with the active model; cancellation does not retry. Successful compactions append a display-only receipt to the session. It survives reload while in the retained branch and adds no model context. It shows elapsed time and token change, estimating the new size from the summary and retained messages. Checkpoint reuse separates the original generation cost and duration from the zero new requests. Missing prices are not treated as free. “Fast requested” does not confirm provider priority. Neither the conversation model nor `/tree` summaries change.

**Inline recaps.** `/recap` shows “Generating recap…” above the editor while it waits. The result is one muted paragraph aligned with “Worked for”, starting with ✻ **Recap:** followed by an italic summary of up to 400 characters. Automatic recaps skip the progress indicator. Pi stores it as a display-only entry, not a message for the agent. Repeating the command without new conversation does not duplicate it or make another request. Earlier fullscreen recaps remain in the session file but are not displayed or reused.

The utility model receives up to 6,000 characters total: the previous inline recap, if any, and subsequent user text and final assistant replies. The first recap keeps the original request and prioritizes recent exchanges. Tool calls and outputs, intermediate progress, reasoning, images, system instructions and unsent drafts are excluded.

**Automatic recaps** in `/foreman:settings` defaults to On (`~/.pi/agent/state/automatic-recaps.json`). A background recap can use model credits after five minutes both idle and unfocused, or on opening a session whose last completed turn was at least five minutes ago. It requires three completed turns and two new turns since the last recap. Refocusing cancels away generation. Terminals that do not forward focus changes still support resume and manual recaps. Turning this off does not disable `/recap`.

**Using prompt suggestions.** The conversation model can add one concrete follow-up after its normal final answer in the same response. This adds no model request and sends no draft or context to another model. The suggestion appears in an empty editor after Pi settles. If the model omits it, the run is aborted, or you're already typing, no follow-up appears. Follow-ups are not offered in Plan mode. Pi records the suggestion as a tool call, but it is not a submitted prompt.

If you opted into draft completion, 150 ms without typing triggers a request to the selected model. It receives your unfinished single-line draft (up to 500 characters) and up to six recent user and assistant messages (800 characters each). This can include sensitive text and incur extra usage. Tool results, images and reasoning blocks are excluded. A draft request is never made for empty input. Deleting a draft can restore the follow-up that was already showing, unless it was accepted, dismissed, or the conversation or model changed.

Tab accepts the ghost text into the editable buffer without sending. Enter submits only actual editor text. Esc dismisses. Slash commands, shell commands and active Pi autocomplete take precedence.

**Compaction strategy** in `/foreman:settings` sets a session-only override. Every Pi session loading the Foreman utility-model extension defaults to `adaptive`, including on replacement and reload. `native` keeps the path above unchanged. `hybrid` changes two things:

- **One-request summaries.** When a compaction model is configured, Foreman passes Pi's public `compact()` a copy of Pi's preparation. The copy joins history and any split-turn prefix in order, turns splitting off and adds an instruction to record the ongoing task. Pi's own two-request split path is replaced by one request. The first kept entry, token count, file lists, custom focus, model, thinking level, speed and Pi's retention stay the same. Without a configured compaction model, Pi's native compaction runs as before.
- **Request-only masking of duplicate reads.** Pi's `context` hook gets a copy of the outgoing messages. In that copy, an older successful `read` output of at least 4,000 characters is replaced with a fixed placeholder. This happens only when a newer successful `read` of the same path, offset and limit returned identical text. Error results, images, other tools, user and assistant messages and tool IDs stay as they are. So do the newest copy and the last 8 messages. Masking starts only once it saves at least 100,000 characters. It looks only at messages before a boundary that moves in steps of 8, so the masked prefix stays stable between steps. Nothing is written to the session, and no context edits are stored.

Expand the receipt with `Ctrl+O` for model, thinking level, requested speed, strategy, request count, reported service tier, usage and cost when known. `fast requested · tier: default` means the provider reported standard service despite the priority request. A leading `~` marks a catalog cost estimate. Abort cancels without a retry. Unavailable or failed requests use the native fallback as before. If receipt storage fails, a transient notice is used instead. See [the synthetic comparison](pi-efficiency.md#compaction-benchmark) for results and limitations. Masking changes the request prefix once per step, which can cost a prompt-cache miss. Pi's compaction trigger reads provider usage, and whether masking delays compaction has not been verified. To disable these optimizations for this session, choose **Compaction strategy → native** in `/foreman:settings`. Saved sessions and existing summaries are never rewritten.

`adaptive` adds an in-memory checkpoint to hybrid. The [idle policy](pi-efficiency.md#compaction) is enabled by default in interactive TUI sessions with a compaction model and automatic compaction enabled. The global switch lives in `~/.pi/agent/state/idle-compaction.json`. The idle clock starts at `agent_settled`; the cache clock uses Pi's model lifetime, provider request time and successful `cache_warm` entries. Foreman does not override cache warming. It uses `ctx.compact()` only for a validated checkpoint and cancels the idle request if reuse fails in `session_before_compact`. The scheduler keeps one ready checkpoint while a replacement is generated, and never persists speculative summaries.

Independently of this timer, at the end of a run, when
Pi is idle and context usage reaches `min(floor(0.90 × window), window - reserveTokens - 16384)`,
Foreman can prepare a summary of the older conversation using the configured compaction
model. The window and reserve belong to the conversation model, not the summarizer. The threshold
uses the model-specific reserve when set. Preparation is skipped if automatic compaction is off, the
threshold is below 16,384 tokens, no compaction model is available, tool calls are unresolved or the
estimated input does not fit the summarizer with room for its response. The estimate precedes Pi’s
tool-output truncation, so it can be conservative. Preparation does not apply a compaction or write a checkpoint
to the transcript. It may consume provider credits even if the result is never used.

Idle and near-limit checkpoints preserve a suffix of complete user turns. Starting with the latest
user message and all following replies and tool exchanges, Foreman adds older turns while they fit
Pi's model-specific `keepRecentTokens` target (default 20,000). Even a zero target keeps the latest
turn. If no older conversation remains or the retained turn exceeds the safety budget, speculation
is skipped. The summary request includes the previous summary and only the older messages and their
file operations. The saved boundary points to the first retained user message, not the snapshot leaf.

On a compatible `/compact` or automatic compaction, Foreman validates the snapshot and counts both
the retained turns and any later messages against the reuse limits. Edits to summarized history or
removal of the boundary invalidate reuse. A foreground adaptive miss uses the same whole-turn boundary
when safe; Pi's usual preparation is the fallback when it cannot fit or there is no safe cut.
Checkpoints do not roll forward or survive reload. Switching to `hybrid` or
`native` stops speculation. Pi still controls its normal automatic compaction threshold, so a large turn can
cross both thresholds before any background work starts.

The `/changes` extension is a read-only, Git-only browser for the union of uncommitted and unpushed files. F5 opens the full-screen TUI and closes it again while focused. The view presents horizontally switchable file tabs, aggregate added and removed line totals, pastel red and green diffs with wrapped lines and collapsed or full-file context, keyboard scrolling, and an edit-request shortcut that pre-fills Pi's input with the selected path. It performs no model calls.

The `/session:find [query]` extension lazily builds an in-memory index over session conversation text, summaries, metadata, custom messages, and user-entered shell commands. It excludes assistant reasoning, tool calls, tool results, and shell output. The full-screen fuzzy finder supports incomplete and misspelled terms, exact URL boosting, all-project or current-project scope, spaced result cards with accented workspace names and high-contrast matched source text, and direct session resumption without persisting a second copy of session content. The active session remains searchable and is labeled `current` in results. `/session:pin` and `/session:unpin` manage the active session's global finder pin, while Ctrl+P toggles the selected result in the finder. Matching pinned sessions are marked and ranked before unpinned matches. Pins persist under `~/.pi/agent/state/session-pins.json` without modifying session transcripts.

Both `default` and `pi` select Pi resources and `instructions:pi`. Plan mode depends on `pi-skill:foreman-plan`. The default profile also includes the review and worker skills for Pi. The `skills` profile installs shared skills. Other agents receive instructions only through an explicit selection that includes `instructions:shared`. MCP uses Pi's built-in support; no adapter package or server configuration is managed by the stack. Registry ordering is deterministic, so repeated installs are no-ops when outputs remain exact.

## Main implementation boundaries

- `src/cli/` and `src/ui/`: automation and interactive Ink interfaces.
- `src/registry/`: component metadata, profiles, dependencies, and destination containment.
- `src/status/`: read-only inspection and receipt interpretation.
- `src/install/`: plans, safety checks, transactions, backup, and rollback.
- `src/doctor/`: local runtime and integrity diagnostics.
- `pi/`: the custom Pi setup, including extensions, themes, prompts, and configuration boundaries. Personal configuration under `pi/config/` remains local-only.
- Other runtime resource directories: package payload loaded or copied by selected components.

The repository is open source, while npm publication remains disabled by `private: true`. Packaging includes the built CLI and public runtime resources, excludes development tests, plans, and local-only Pi configuration, and is constrained to a 2.5 MiB unpacked payload.
