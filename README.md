<h1 align="center">Foreman Stack</h1>

<p align="center">
  <strong>An open-source toolkit for building an enterprise-grade coding harness focused on productivity and quality.</strong>
</p>

<p align="center">
  Skills · prompts · Pi extensions · themes · instructions · safe installation
</p>

The **Foreman Stack** is a collection of tools for building a powerful, enterprise-grade coding
harness. It brings together reusable skills, prompts, instructions, and a custom Pi setup
with extensions that improve productivity, quality, and operational safety across engineering work.

The stack is designed to be inspectable and adaptable. Use the pieces that fit your team, repositories,
and standards, then extend the workflow with your own tools and integrations.

## What is included

- **Pi configuration** with extensions for planning, handoffs, subagents, worktrees,
  checkpoints, memory, jobs, LSP navigation, usage, and focused transcript workflows.
  Git checkpoints are disabled on Windows and inside subagents; the extension loads but registers
  nothing there.
- **Engineering skills** for planning (`foreman-plan`), deep and specialist code review
  (`foreman-review`), and harness-neutral worker orchestration (`foreman-worker`).
- **Prompts, themes, and instructions** that coordinate repeatable work across supported
  coding-agent harnesses.
- **The `agents` CLI**, which installs selected components transactionally into an alternate home,
  preserves unrelated files, and supports status, diagnostics, removal, backup, and rollback.

The public repository contains the reusable tools and public Pi setup, including shared
keybindings. Personal model choices, MCP endpoints, and other private Pi settings stay local and are
intentionally excluded from the public package. MCP uses Pi's built-in support and user-owned `~/.pi/agent/mcp.json` or
project `.pi/mcp.json`; the stack does not install an MCP adapter or manage servers. That boundary
lets you build the workflow without publishing credentials,
sessions, or personal runtime state.

## Quick start

Prerequisites: Node.js 22.19.0 or newer, npm, Git, and Pi 1.10.0 or newer for Pi resources.

```bash
npm ci
npm run build
npm link
agents
```

The interactive dashboard lets you select a profile or individual component. For a quick install
of the default profile:

```bash
agents install --yes
```

For a disposable or alternate home, always pass `--home`:

```bash
agents install --profile pi --home /absolute/fixture-home --yes
agents doctor --home /absolute/fixture-home
```

Use `agents list` to inspect availability and drift, or add `--json` for machine-readable output.
Use `agents doctor` when something looks unexpected; it prints plain text when not run in a
terminal and gives the exact command to fix each problem. To remove a selected component, run
`agents remove --component <id> --yes`.

To update, run `agents update`. It fast-forwards this checkout (it refuses uncommitted changes),
reinstalls dependencies when they changed, rebuilds, and reinstalls every component you already
have with `agents install --managed`. Pi loads extensions straight from the checkout, while skills
and instructions are copies, so `agents list` and `agents doctor` tell a newer source apart from a
local edit using the commit recorded at install time. After updating, run `/reload` in open Pi
sessions. Every
mutation presents a plan, requires confirmation unless `--yes` is supplied, and can roll back a
failed transaction.

### Pi thinking levels in Rex on macOS

Foreman binds `Alt+T` to cycle thinking levels in Pi. If `Option+T` doesn't reach Pi in Rex,
add this line to `~/.config/rex/init.lua` and run `rex config check && rex config reload`:

```lua
rex.bind("alt+t", "pane.send_key", { key = "alt+t" })
```

This forwards only `Option+T`. Foreman doesn't manage the Rex file, so you only need to set
this up once per Mac.

## Profiles and components

| Profile   | Includes                                                    |
| --------- | ----------------------------------------------------------- |
| `default` | Pi resources, Pi instructions and all three skills for Pi   |
| `pi`      | Pi resources, Pi instructions and the planning skill for Pi |
| `skills`  | Shared skills for agents that read `~/.agents/skills`       |

The `default` and `pi` profiles keep instructions and skills under `~/.pi/agent`. They leave
Claude Code, Cursor, Codex, OpenCode and shared skills alone. Foreman still records the
installation in `~/.agents/anjulgarg-agents.json`.

Choose other agents explicitly. `instructions:shared` applies [Foreman guidance](pi/AGENTS.md)
to Claude Code, Cursor, Codex and OpenCode together. This replaces Claude and Cursor's
`AGENTS.md` files. Review existing files before opting in. Selecting `--all` includes both
shared instructions and shared skills.

```bash
agents install --component instructions:shared
agents install --profile skills
agents install --component pi-skill:foreman-review
agents install --component skill:foreman-plan
agents remove --component skill:foreman-plan
agents list
agents doctor
```

The catalog covers `skill`, `pi-skill`, `pi-extension`, `pi-config`, `pi-package`, `pi-prompt`,
`pi-theme` and `instructions`. Dependencies resolve automatically.

## Explore the stack

- [Architecture and component catalog](docs/architecture.md)
- [Migration and recovery](docs/migration-and-recovery.md)
- [Pi resources](pi/)
- [Pi context efficiency](docs/pi-efficiency.md)
- [Subagent sessions](docs/subagents.md)
- [Skills](skills/)
- [Prompts](pi/prompts/)

## Development

```bash
npm ci
npm run check
npm run test:e2e
npm run pack:check
```

`npm run check` audits the repository, checks formatting and lint, type-checks both TypeScript
projects, runs the unified Vitest suite, and builds the CLI. `npm run typecheck:extensions` checks
Pi extensions and their tests alone. The nested `pi/extensions/tsconfig.json` also lets editors
and language servers discover extension references without opening every file first.

The audit reports source size without enforcing a limit. Only the unpacked npm package is
limited to 2.5 MiB.

Extension test cases use up to four isolated child processes by default;
set `EXTENSION_TEST_CONCURRENCY=1` for serial execution or
`EXTENSION_TEST_VERBOSE=1` to show full passing-test output. The end-to-end suite runs offline with
unique temporary homes and never mutates a real home directory.

## Principles

The Foreman Stack is opinionated about the parts that protect engineering quality:

- **Inspect before editing.** Understand the repository and define done first.
- **Make work legible.** Keep plans, progress, decisions, and failures visible.
- **Delegate deliberately.** Give every worker a bounded task, context, and verification target.
- **Protect the operator.** Preserve unknown files, private state, and unowned configuration.
- **Prefer reversible changes.** Use confirmation, backups, receipts, locking, and rollback.
- **Share the method.** The resources are open for inspection, adaptation, and contribution.

## License

MIT. See [LICENSE](LICENSE).
