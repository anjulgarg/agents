# Plan Mode Extension

Read-only exploration mode for safe code analysis.

## Features

- **Tool policy**: Checks each action before execution, including deferred tools
- **Bash allowlist**: Only read-only bash commands are allowed
- **Foreman planning workflow**: Matches planning depth to risk and adds the active `foreman-plan` skill's plan-writing guidance
- **Plan extraction**: Extracts the final numbered execution summary from `Plan:` sections
- **Approved execution handoff**: Returns the complete approved plan to the parent agent with full tool access
- **Session persistence**: State survives session resume

## Commands

- `/plan` - Toggle plan / auto mode
- `Shift+Tab` - Toggle plan / auto mode (shortcut)

## Usage

In normal coding sessions, Foreman recommends three levels of planning.

| Work                                             | Before implementation                               |
| ------------------------------------------------ | --------------------------------------------------- |
| Clear, reversible fix or small refactor          | Implement and verify directly                       |
| Feature or moderate refactor                     | Approve a short plan in chat                        |
| Complex or high-risk change, such as a migration | Agree on the design, then approve the detailed plan |

Use `/plan`, `Shift+Tab`, or `--plan` to keep exploration read-only. Even a small fix gets
a one-step proposal with a verification check. Plans stay in chat. Once a design is agreed,
the agent can draft the plan without asking again.

The agent ends a ready proposal with a standalone `Plan:` heading and numbered steps.
Choose **Execute the plan** to approve it and start work within scope. Dismissing the
prompt, staying in plan mode, or asking for refinements keeps the session read-only.
Toggling plan mode off restores normal tools without starting the plan.

## How It Works

### Plan Mode (Read-Only)

- Built-in edit/write tools disabled
- Inspection, discovery, interactive questions, LSP queries, and listing existing tasks and checkpoints remain available
- Mutations, delegation, job launches, MCP tools, code execution tools and unknown tools are blocked
- Bash accepts a limited set of inspection commands
- Active `foreman-plan` guidance is injected from Pi's discovered skill metadata, followed by a Pi-specific read-only delivery contract that keeps the plan in chat and ends it with a numbered `Plan:` summary
- The current plan/build mode is reasserted as authoritative guidance after transitions and lifecycle boundaries so stale planning history cannot disable execution
- Missing or unreadable guidance produces a warning and uses a safe approval-gated fallback
- The plan remains in chat so repository files are not changed

### Execution Mode

- Full tool access restored
- The complete approved plan is returned to the parent agent
- The parent executes steps in order using its available task-management capabilities
- Execution mode ends independently when the agent run settles

### Scope of the guard

The guard checks model tool calls, including calls made after tool discovery. Only specific LSP
queries are permitted. Rename is blocked. Plan mode also blocks every worker launch or resume,
including requests labeled read-only, because workers can inherit shell access.

Use file tools for complex searches. Bash accepts one simple invocation, such as `ls -la`,
`cat README.md`, `rg -n name src`, `git status -sb` or `git diff --stat`. It rejects shell
operators, substitutions, redirections and unsupported options. See `utils.ts` for the full list.

This policy assumes trusted local tools and shell configuration. It does not provide OS isolation,
cancel earlier work, intercept operator commands, or suppress Pi's own session and checkpoint bookkeeping.

Blocked commands:

- File modification: `rm`, `mv`, `cp`, `mkdir`, `touch`
- Git write: `git add`, `git commit`, `git push`
- Package install: `npm install`, `yarn add`, `pip install`
- System: `sudo`, `kill`, `reboot`
- Editors: `vim`, `nano`, `code`
