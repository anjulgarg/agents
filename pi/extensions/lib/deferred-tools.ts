import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const TOOL_SEARCH_TOOL_NAME = "tool_search" as const;

/**
 * Optional tools register with `exposure: "deferred"`, so the
 * model reaches them only through Pi's built-in `tool_search`, which Pi registers inactive.
 * Activate it the way Pi's MCP extension does for deferred MCP tools, and only when the
 * registered `tool_search` declares `reachesTools` (a same-named tool without it cannot load them).
 */
export function ensureToolSearchActive(
	pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools">,
): void {
	// A subagent child keeps exactly the tool allowlist its parent passed it.
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	const reachable = pi
		.getAllTools()
		.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME && tool.reachesTools !== undefined);
	if (!reachable) return;
	const active = pi.getActiveTools();
	if (!active.includes(TOOL_SEARCH_TOOL_NAME))
		pi.setActiveTools([...active, TOOL_SEARCH_TOOL_NAME]);
}

/** Keep each deferred extension discoverable even when installed on its own. */
export function registerToolSearchHooks(pi: ExtensionAPI): void {
	pi.on("session_start", () => ensureToolSearchActive(pi));
	pi.on("session_tree", () => ensureToolSearchActive(pi));
}
