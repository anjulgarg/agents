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
- **Prompt suggestions** (`prompt-suggestions-model.json`) is off by default and requires the Foreman editor. Choose **Utility model** to follow the utility preference (including its active-model fallback), or select a dedicated model, thinking level and optional Codex speed. Choose **Allow** to share recent context, or **Allow with history** to also share earlier follow-up examples with the displayed model. Existing settings stay recent-only until you opt in. A missing dedicated model pauses suggestions. Select **Off** to disable them.
- **Tool summaries** (`tool-summary-model.json`) defaults to off unless previously approved. Choose a specific model or follow a configured compaction model. Confirm the destination before sharing output. Summaries always use minimal supported reasoning. See [tool summaries](pi-efficiency.md#optional-tool-summaries).
- **Compaction model** offers scoped direct models, or all available direct models when unscoped. Select **Native** to reset. For OpenAI Codex, select standard or fast speed after thinking level. Fast requests priority processing, which can cost extra credits. The provider determines whether it honors the request. Speed is independent of `/fast`.

This preference lives separately in `~/.pi/agent/state/compaction-model.json`. It applies to manual and automatic compaction across projects and subagents loading the extension. Choose a provider trusted to receive conversation history. Each compaction rechecks the session scope and uses Pi's native summary and retention logic. Unavailable settings or a failed request fall back to native compaction with the active model; cancellation does not retry. Successful compactions append a display-only receipt to the session. It survives reload while in the retained branch and adds no model context. It shows elapsed time and token change, estimating the new size from the summary and retained messages. Checkpoint reuse separates the original generation cost and duration from the zero new requests. Missing prices are not treated as free. “Fast requested” does not confirm provider priority. Neither the conversation model nor `/tree` summaries change.

**Inline recaps.** `/recap` shows “Generating recap…” above the editor while it waits. The result is one muted paragraph aligned with “Worked for”, starting with ✻ **Recap:** followed by an italic summary of up to 400 characters. Automatic recaps skip the progress indicator. Pi stores it as a display-only entry, not a message for the agent. Repeating the command without new conversation does not duplicate it or make another request. Earlier fullscreen recaps remain in the session file but are not displayed or reused.

The utility model receives up to 6,000 characters total: the previous inline recap, if any, and subsequent user text and final assistant replies. The first recap keeps the original request and prioritizes recent exchanges. Tool calls and outputs, intermediate progress, reasoning, images, system instructions and unsent drafts are excluded.

**Automatic recaps** in `/foreman:settings` defaults to On (`~/.pi/agent/state/automatic-recaps.json`). A background recap can use model credits after five minutes both idle and unfocused, or on opening a session whose last completed turn was at least five minutes ago. It requires three completed turns and two new turns since the last recap. Refocusing cancels away generation. Terminals that do not forward focus changes still support resume and manual recaps. Turning this off does not disable `/recap`.

**Using prompt suggestions.** When the agent becomes idle, an empty editor requests the next prompt immediately. Start typing to replace it with your own draft. After 150 ms without typing, the editor requests a continuation. Suggestions appear when the model responds. Deleting your draft restores the previous empty-editor suggestion immediately without another model request, unless that suggestion was accepted, dismissed, or the conversation or model changed. Tab accepts the suggestion into the editable buffer without sending. Enter submits only actual editor text. Esc dismisses. Slash commands, shell commands and active Pi autocomplete take precedence.

Enabling this sends unfinished single-line drafts (up to 500 characters) and recent user and assistant text (up to six messages, 800 characters each) to the selected model. This can include sensitive text and incur extra usage. Tool results, images and reasoning blocks are excluded. No suggestion request is made for an empty new session. Predictions use no tools and are not stored as session messages.

**Allow with history** changes only predictions for an empty editor. It sends the latest completed exchange and up to ten examples of a completed assistant reply followed by a submitted user prompt, from the active session branch only. The payload is capped at 6,000 characters, with older examples dropped first. Intermediate progress, altered context entries, and other session branches are not included. The opt-in applies globally but is tied to the displayed model and endpoint; on a different destination, suggestions use recent context only. Select the model and choose **Allow** again to revoke history sharing without turning off suggestions.

To replay the comparison, run `node_modules/.bin/tsx scripts/benchmark-prompt-suggestions.ts`. Add `--live` to score both approaches on ten synthetic cases using up to 20 Luna requests with existing Pi credentials. It reads no saved conversations. The intent checks measure agreement with expected follow-ups in these cases, not acceptance by real users.

**Compaction strategy** in `/foreman:settings` sets a session-only override. Every Pi session loading the Foreman utility-model extension defaults to `adaptive`, including on replacement and reload. `native` keeps the path above unchanged. `hybrid` changes two things:

- **One-request summaries.** When a compaction model is configured, Foreman passes Pi's public `compact()` a copy of Pi's preparation. The copy joins history and any split-turn prefix in order, turns splitting off and adds an instruction to record the ongoing task. Pi's own two-request split path is replaced by one request. The first kept entry, token count, file lists, custom focus, model, thinking level, speed and Pi's retention stay the same. Without a configured compaction model, Pi's native compaction runs as before.
- **Request-only masking of duplicate reads.** Pi's `context` hook gets a copy of the outgoing messages. In that copy, an older successful `read` output of at least 4,000 characters is replaced with a fixed placeholder. This happens only when a newer successful `read` of the same path, offset and limit returned identical text. Error results, images, other tools, user and assistant messages and tool IDs stay as they are. So do the newest copy and the last 8 messages. Masking starts only once it saves at least 100,000 characters. It looks only at messages before a boundary that moves in steps of 8, so the masked prefix stays stable between steps. Nothing is written to the session, and no context edits are stored.

Expand the receipt with `Ctrl+O` for model, thinking level, requested speed, strategy, request count, reported service tier, usage and cost when known. `fast requested · tier: default` means the provider reported standard service despite the priority request. A leading `~` marks a catalog cost estimate. Abort cancels without a retry. Unavailable or failed requests use the native fallback as before. If receipt storage fails, a transient notice is used instead. See [the synthetic comparison](pi-efficiency.md#compaction-benchmark) for results and limitations. Masking changes the request prefix once per step, which can cost a prompt-cache miss. Pi's compaction trigger reads provider usage, and whether masking delays compaction has not been verified. To disable these optimizations for this session, choose **Compaction strategy → native** in `/foreman:settings`. Saved sessions and existing summaries are never rewritten.

`adaptive` adds a single in-memory background checkpoint to hybrid. At the end of a run, when
Pi is idle and context usage reaches `min(floor(0.90 × window), window - reserveTokens - 16384)`,
Foreman can prepare a summary of the **entire** current conversation using the configured compaction
model. The window and reserve belong to the conversation model, not the summarizer. The threshold
uses the model-specific reserve when set. Preparation is skipped if automatic compaction is off, the
threshold is below 16,384 tokens, no compaction model is available, tool calls are unresolved or the
estimated input does not fit the summarizer with room for its response. The estimate precedes Pi’s
tool-output truncation, so it can be conservative. Preparation does not apply a compaction or write a checkpoint
to the transcript. It may consume provider credits even if the result is never used.

On a compatible `/compact` or automatic compaction, Foreman returns the ready summary to Pi with the
first entry **after** the checkpoint as the retention boundary. If no messages followed, the summary
alone replaces the conversation in active context. In that case a content-free, non-model `custom`
entry marks the boundary at application time so later hook appends survive. There is no additional recent-message allowance on
a hit. On a miss, including a custom focus or unfinished checkpoint, normal hybrid compaction applies
with Pi's usual retention. Checkpoints do not roll forward or survive reload. Switching to `hybrid` or
`native` stops speculation. Pi still controls when automatic compaction runs, so a large turn can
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
