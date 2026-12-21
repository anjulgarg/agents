import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isQuietTool } from "./live-actions.ts";

function group(name: string) {
	if (name === "grep" || name === "find") return "search";
	if (name === "codex_web_search" || name === "ollama_web_search") return "web";
	// Show the service, never the remote action, request arguments or result text.
	if (name.startsWith("mcp__"))
		return `mcp:${/^mcp__([a-zA-Z0-9_-]+?)__/.exec(name)?.[1] ?? "MCP"}`;
	return name;
}

function describe(kind: string, n: number): string {
	const plural = n === 1 ? "" : "s";
	const times = n === 1 ? "" : n === 2 ? " twice" : ` ${n} times`;
	switch (kind) {
		case "bash":
			return `ran ${n} shell command${plural}`;
		case "read":
			return `read ${n} file${plural}`;
		case "edit":
			return `edited ${n} file${plural}`;
		case "write":
			return `wrote ${n} file${plural}`;
		case "ls":
			return `listed ${n} ${n === 1 ? "directory" : "directories"}`;
		case "search":
			return `searched code${times}`;
		case "web":
			return `searched the web${times}`;
		case "tool_search":
			return `looked up tools${times}`;
		case "lsp":
			return `made ${n} LSP call${plural}`;
		case "job":
			return `started ${n} background job${plural}`;
		case "codemode":
			return `ran code${times}`;
		default: {
			const server = kind.slice(4).replaceAll("_", " ");
			return `called ${server.charAt(0).toUpperCase()}${server.slice(1)}${times}`;
		}
	}
}

/** Pi delivers final tool results in call order, even when parallel calls finish out of order.
 * Use the first call's existing collapsed slot, not an extra transcript or model entry. */
export class ToolHistory {
	private readonly rows = new Map<string, { label: string; failures: number }>();
	private anchor?: string;
	private readonly counts = new Map<string, number>();
	private failures = 0;

	observe(message: AgentMessage) {
		if (
			message.role === "user" ||
			(message.role === "assistant" &&
				message.content.some((part) => part.type === "text" && part.text.trim()))
		) {
			this.finish();
			return;
		}
		if (message.role !== "toolResult" || !isQuietTool(message.toolName)) return;
		this.anchor ??= message.toolCallId;
		const nested = message.nestedCalls?.calls.filter((call) => isQuietTool(call.name)) ?? [];
		// Codemode is a container. Prefer the work inside it when Pi recorded the calls.
		if (message.toolName !== "codemode" || !nested.length) this.add(message.toolName);
		let failures = 0;
		for (const call of nested) {
			this.add(call.name);
			if (call.status !== "ok") failures++;
		}
		this.failures += failures || Number(message.isError);
	}

	private add(name: string) {
		const kind = group(name);
		this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1);
	}

	finish() {
		if (!this.anchor) return;
		const text = Array.from(this.counts, ([kind, n]) => describe(kind, n)).join(", ");
		this.rows.set(this.anchor, {
			label: text.charAt(0).toUpperCase() + text.slice(1),
			failures: this.failures,
		});
		this.anchor = undefined;
		this.counts.clear();
		this.failures = 0;
	}

	render(id: string, width: number, theme: Theme, pad: number, key: string): string[] {
		const row = this.rows.get(id);
		if (!row || width < 1) return [];
		const prefix = " ".repeat(pad) + "⎿ ";
		const failure = row.failures ? ` · ${row.failures} failed` : "";
		const hint = key ? ` · ${key === "ctrl+o" ? "Ctrl+O" : key}` : "";
		const space = width - visibleWidth(prefix + failure);
		const suffix = space >= visibleWidth(hint) + 12 ? hint : "";
		const body = truncateToWidth(row.label, Math.max(0, space - visibleWidth(suffix)));
		return [theme.fg("muted", truncateToWidth(prefix + body + failure + suffix, width))];
	}
}
