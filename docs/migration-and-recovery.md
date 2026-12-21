# Migration and recovery

Use a disposable `--home` first. Do not mutate a live home until temporary-home tests, list, doctor, package inspection, backup, and an explicit operation preview all pass.

## Temporary-home rehearsal

```bash
fixture="$(mktemp -d)"
agents install --home "$fixture" --yes
agents list --home "$fixture"
agents doctor --home "$fixture"
agents remove --home "$fixture" --component skill:foreman-plan --yes
agents install --home "$fixture" --component skill:foreman-plan --yes
```

Legacy direct extension copies are recognized before a receipt. Installing the matching component removes only approved legacy destinations and replaces loading with the filtered local package entry. Unknown skills and unrelated harness files remain untouched. Never invoke the retired Python installer to build a migration fixture; copy current repository resources into the old destination shape.

## Upgrading from shared instructions

Earlier versions bundled Pi with four other agents under `instructions:shared`. The installer now
tracks Pi separately as `instructions:pi`. Upgrading or removing the `pi` or `default` profile
leaves previous cross-agent files and shared skills in place. The old receipt is split on the
next transaction. No reinstall of those other agents is required.

To manage the other agents together, select `instructions:shared` explicitly. Review and back up
their files before removal. Removing the shared component deletes its Claude and Cursor copies
and removes the managed blocks from Claude Code, Codex and OpenCode. The `skills` profile manages
only the shared copies. Pi-specific copies use `pi-skill:` IDs.

## Retired teams components

The `pi-extension:team` and `pi-team:product` components were removed from the catalog. An older receipt that still lists them stays valid and keeps inferring ownership for every remaining component. Installing `pi-extension:subagent`, any profile, or the default selection prunes the retired artifacts: `.pi/agent/teams/product.json`, the legacy `.pi/agent/extensions/team/index.ts` copy, the `+pi/extensions/team/index.ts` local package filter, and the retired receipt entries. An empty `.pi/agent/teams` directory is inert and can be removed manually. The complete pre-removal implementation stays available in Git under the `archive/teams` tag.

## Renamed claude-code-ui extension

The UI extension was renamed to match the theme it renders: `pi/extensions/claude-code-ui.ts` is now `pi/extensions/foreman-theme.ts` and its catalog id is `pi-extension:foreman-theme` (label `Foreman UI`). The retired id no longer resolves on the command line, so select `pi-extension:foreman-theme`, a profile, or the default selection. Installing it prunes the legacy `.pi/agent/extensions/claude-code-ui.ts` direct copy, replaces the stale `+pi/extensions/claude-code-ui.ts` local package filter with the new entry, and drops the retired receipt entry. `agents list` reports the old copy as a `legacy-copy` output before the install.

## Live cutover checklist

1. Stop concurrent installers and coordinate active Pi sessions for `/reload`.
2. Build and link locally with `npm ci`, `npm run build`, and `npm link`.
3. Run `npm run test:e2e` and inspect `npm pack --dry-run --json`.
4. Choose a backup directory outside the repository, `~/.agents`, and `~/.pi`. Create it with user-only permissions, for example `umask 077; mkdir -p "$backup"`.
5. Copy only the managed destination files and their parent metadata needed for exact restoration. Include the prior settings, models, keybindings, MCP, direct extensions, shared instruction destinations, Cursor hook files, skills, and any existing receipt. Do not copy or inspect authentication, credentials, sessions, state, npm/git caches, or unrelated resources.
6. Record the current dotfiles commit for pre-cutover restoration: `git -C "$DOTFILES_ROOT" rev-parse HEAD`.
7. Review `agents install` interactively. Apply the default profile only after the paths and dependency additions are correct.
8. Run `agents list` and `agents doctor`. Resolve every unexplained failure or drift.
9. Run `/reload` in every active Pi session, or start a new Pi process. Verify the theme, prompt, skills, and selected extension entrypoints load once without startup errors.
10. Remove old dotfiles ownership only after every prior check passes. Keep the backup until the migrated configuration has been used successfully.

## Failure recovery

If planning is refused, no destination was changed. Fix the reported unsafe path, malformed JSON, unsupported state, missing requirement, or lock and retry. A lock left by a crashed `agents` process is cleared on the next operation; if `.agents/.transactions` still holds an interrupted transaction, the lock stays until you recover it, and `agents doctor` reports both. A transaction failure automatically restores affected paths. Do not delete the operation data while recovery is in progress.

For `rollback-failed`, stop immediately. Preserve the exact recovery path printed by the CLI, copy it to a user-only location, and manually restore each affected path before another install. Run `agents list` and `agents doctor` after restoration.

### Restore the pre-cutover live state

1. Stop active agents and installers.
2. Preserve the failed current state separately for diagnosis.
3. Restore backed-up managed paths to their original absolute destinations. Remove only newly created paths that the backup inventory proves did not exist before cutover.
4. Restore the prior receipt, or remove the new receipt only if the backup proves none existed.
5. Confirm the restored managed-path inventory is byte-for-byte equal to the pre-cutover inventory.
6. Run `/reload` in active Pi sessions or restart Pi, then verify the prior behavior.
7. Unlink the local command with `npm unlink --global @anjulgarg/agents` if the CLI itself must be removed.

Never delete credentials or unknown resources as part of restoration.

### Return dotfiles to pre-cutover ownership

Use the recorded dotfiles commit as the source of truth. In a clean disposable checkout or worktree, inspect that commit and restore its coding package and installer through normal Git operations. Do not reset over unrelated work, publish, add a remote, or create a commit unless separately approved. Run the old repository's focused checks before using that restored installer, then reload Pi.

A failed parity, doctor, or reload check blocks dotfiles removal. Restoration is complete only when the managed files match the backup and the prior Pi configuration loads correctly.

## Retired custom MCP setup

Pi 1.0.4 or newer supplies the native MCP support used by this stack. The installer no longer
selects an MCP adapter package or copies the local Sentry configuration. Later installs prune
those retired component IDs from the receipt without deleting user-owned packages or MCP files.

For an existing custom setup, back up `~/.pi/agent/settings.json` and `~/.pi/agent/mcp.json`,
then run `pi remove npm:pi-mcp-adapter@2.15.0` (or the source shown by `pi list`). In `pi config`,
ensure `mcp` is enabled under Built-in extensions. Keep server definitions in Pi's native
`~/.pi/agent/mcp.json` or trusted project `.pi/mcp.json`, translating any adapter-specific options
first. Restart Pi and inspect `/mcp`. Remove obsolete local copies under `pi/config/` only after
preserving the intended native server configuration.

## Retired compaction extensions

Pi owns compaction, so the stack no longer ships `pi-extension:compaction-model` or
`pi-extension:proactive-compaction` (the context overflow guard). Later installs drop both IDs from
the receipt and their filters from the local package entry in `~/.pi/agent/settings.json`.

The installer does not delete user-owned files. If an old direct copy remains at
`~/.pi/agent/extensions/proactive-compaction.ts` or `~/.pi/agent/extensions/context-overflow-guard.ts`,
remove it by hand. Restart Pi afterwards.

## Consolidated Foreman settings

After updating, reload Pi and open `/foreman:settings`. It replaces `/utility-model`, `/compaction-model` and
`/compaction-strategy` without aliases. The utility-model extension still reads `utility-model.json`
and `compaction-model.json` under `~/.pi/agent/state/`. No manual migration is required. Do not delete
these files. Compaction strategy resets to adaptive on session replacement or reload.

The optional `session-title-model.json` and `tool-summary-model.json` files live alongside those
preferences. To revert, turn **Tool summaries** off before restoring an older extension and reloading
Pi. Older versions ignore the new files and may still use approval stored in the compaction preference.
If a preference is invalid or from a newer version, back it up and restore a compatible copy before editing.

## Retired tool loader and thinking filter

Pi 1.10 provides both features natively, so the stack no longer ships `pi-extension:tool-loader` or
`pi-extension:hide-thinking-history`. Later installs drop both IDs from the receipt and their filters
from the local package entry.

- `load_tools` and `/tools:load` are gone. `subagent`, `memory`, and `handoff` now register with Pi's
  `deferred` exposure, and the model loads them with Pi's built-in `tool_search`, which these
  extensions activate at session start.
- To keep thinking blocks out of the transcript, add `"hideThinkingBlock": true` to
  `~/.pi/agent/settings.json`. `ctrl+t` still expands them when needed.

The managed keybindings no longer set `tui.editor.cursorLineEnd`, because it matched Pi's default.
An existing copy of that entry in `~/.pi/agent/keybindings.json` is harmless and can stay.

## Quiet Pi transcript

`minimal-mode` and `announce-step` show a temporary inline tree above Pi’s pending messages.
It previews complete Bash commands, grouping consecutive calls in one row. Common credential
patterns suppress previews, but masking is not guaranteed. Keep secrets out of command lines.
When the tree closes, collapsed history keeps one muted summary per step, including `tool_search`
and MCP calls. Web searches show the purpose and query count while running.
Running jobs share a footer count; use `↓` in the empty editor or `/jobs` to manage them.
Completed jobs join the temporary activity tree instead of adding separate chat entries. Raw shell, job and search details stay hidden even on failure. Press `Ctrl+O` for calls and full results, then again to collapse.
With thinking hidden (`Ctrl+T`), the placeholder disappears too.

The animated line above the editor keeps the high-level `announce_step` intent across related
operations. Tool labels appear in the inline tree. Without an announcement, the line defaults to
`Waiting…`. It waits 500 ms before switching back to `Waiting…` and 300 ms before showing
`Responding…`. `Thinking…` appears immediately when the provider reports reasoning and stays
visible for at least 800 ms before another model label replaces it. These timings never delay output.
The line shows elapsed time, generated and input token counts (estimated until usage arrives), and
thinking effort. Bash logs stay in the expanded tool view. The inline dot pulses while the current
batch runs. Pi keeps `announce_step` calls in session data but hides them even with `Ctrl+O`.
No additional model is used.

Only turns that ran tools show elapsed time and local finish time in a divider above the answer. `Ctrl+O`
shows the details, counting each successfully edited or written path once. Shell commands are not
tracked as file edits.
Run `/reload` in Pi to pick up changes from a checkout already loaded as a package.

## Updating

Run `agents update` from the checkout Pi loads. It refuses a checkout with uncommitted changes,
runs `git pull --ff-only`, reinstalls dependencies only when the manifests changed, rebuilds, and
then reinstalls the components the receipt already manages. Run `/reload` in open Pi sessions
afterwards. If the pull or build fails, nothing in your home was changed; fix the checkout and run
the command again.

Receipts written before this change carry no source commit. `agents doctor` then cannot say
whether a drifted copy came from a newer source or a local edit; any `agents install` or
`agents update` records the commit from then on.
