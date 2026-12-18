import { ensureToolSearchActive, TOOL_SEARCH_TOOL_NAME } from "../lib/deferred-tools.ts";

function assert(name: string, condition: boolean, details: string): void {
	if (!condition) throw new Error(`FAIL: ${name}\n${details}`);
	console.log(`PASS: ${name}`);
}

function fakePi(tools: Array<{ name: string; reachesTools?: () => "all" }>, active: string[]) {
	const state = { active: [...active], setCalls: 0 };
	return {
		state,
		pi: {
			getAllTools: () => tools as any,
			getActiveTools: () => [...state.active],
			setActiveTools: (names: string[]) => {
				state.setCalls++;
				state.active = [...names];
			},
		},
	};
}

const searchTool = { name: TOOL_SEARCH_TOOL_NAME, reachesTools: () => "all" as const };

const inactive = fakePi([{ name: "read" }, searchTool], ["read"]);
ensureToolSearchActive(inactive.pi);
ensureToolSearchActive(inactive.pi);
assert(
	"activates tool_search once and keeps the other active tools",
	inactive.state.active.join(",") === `read,${TOOL_SEARCH_TOOL_NAME}` &&
		inactive.state.setCalls === 1,
	JSON.stringify(inactive.state),
);

const missing = fakePi([{ name: "read" }], ["read"]);
ensureToolSearchActive(missing.pi);
assert(
	"does nothing when tool_search is not registered",
	missing.state.active.join(",") === "read" && missing.state.setCalls === 0,
	JSON.stringify(missing.state),
);

const lookalike = fakePi([{ name: TOOL_SEARCH_TOOL_NAME }], []);
ensureToolSearchActive(lookalike.pi);
assert(
	"ignores a same-named tool that cannot reach other tools",
	lookalike.state.active.length === 0 && lookalike.state.setCalls === 0,
	JSON.stringify(lookalike.state),
);

process.env.PI_SUBAGENT_CHILD = "1";
const child = fakePi([searchTool], ["read"]);
ensureToolSearchActive(child.pi);
delete process.env.PI_SUBAGENT_CHILD;
assert(
	"leaves a subagent child's inherited allowlist unchanged",
	child.state.active.join(",") === "read" && child.state.setCalls === 0,
	JSON.stringify(child.state),
);
