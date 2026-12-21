# Local Pi configuration

This directory contains optional Pi-specific configuration. Personal `models.json` and the runtime cache `models-store.json` remain local and are ignored by Git and npm packaging. Pi settings remain user-owned: installation never supplies an `enabledModels` scope and preserves any scope the user configures globally.

MCP is configured directly in `~/.pi/agent/mcp.json` or a trusted project's `.pi/mcp.json` using Pi's built-in support. This repository does not install an MCP adapter or manage MCP server configuration. The historical `mcp.json` filename remains ignored to prevent accidentally publishing old personal configuration.

The `pi-config:keybindings` component installs the shared shortcuts from `keybindings.json`. In Pi fullscreen mode, `Shift+Up` and `Shift+Down` scroll the conversation one line at a time. `PageUp` and `PageDown` still scroll by a full page.
