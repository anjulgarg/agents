import type { ModelPreferenceStoreReadResult } from "../model-preference.ts";
import { extractTitleText, normalizeSessionTitle } from "../session-title/core.ts";

function assert(name: string, condition: boolean, details: string): void {
	if (!condition) throw new Error(`FAIL: ${name}\n${details}`);
	console.log(`PASS: ${name}`);
}

assert(
	"normalizes AI titles to readable Title Case",
	normalizeSessionTitle('  "publish command-extension!"  ') === "Publish Command Extension",
	normalizeSessionTitle('  "publish command-extension!"  '),
);
assert(
	"limits AI titles to five words",
	normalizeSessionTitle("Improve automatic session title generation logic") ===
		"Improve Automatic Session Title Generation",
	normalizeSessionTitle("Improve automatic session title generation logic"),
);
assert(
	"keeps acronyms and names as written",
	normalizeSessionTitle("Fix MCP config in Node.js") === "Fix MCP Config in Node.js",
	normalizeSessionTitle("Fix MCP config in Node.js"),
);
assert(
	"extracts only textual model output",
	extractTitleText([
		{ type: "thinking", text: "ignore this" },
		{ type: "text", text: "Session Title" },
	]) === "Session Title",
	extractTitleText([{ type: "text", text: "Session Title" }]),
);

// Simulate an RPC child: only the task, never the dependency handoff, should be named.
const { default: install } = await import("../session-title/index.ts");
const childFlag = process.env.PI_SUBAGENT_CHILD;
let state: ModelPreferenceStoreReadResult = { status: "missing" };
const store = {
	read: () => state,
	write: () => {
		throw new Error("title generation must not write preferences");
	},
};
let title: string | undefined,
	before: any,
	sent = "",
	count = 0;
try {
	process.env.PI_SUBAGENT_CHILD = "1";
	const extension = {
		on: (event: string, handler: unknown) => {
			if (event === "before_agent_start") before = handler;
		},
		getSessionName: () => title,
		setSessionName: (name: string) => {
			title = name;
		},
	} as any;
	install(extension, store);
} finally {
	if (childFlag === undefined) delete process.env.PI_SUBAGENT_CHILD;
	else process.env.PI_SUBAGENT_CHILD = childFlag;
}
const ctx = {
	model: { id: "demo", provider: "offline", reasoning: false },
	ui: { setStatus() {} },
	modelRegistry: {
		find: () => undefined,
		complete: async (_: unknown, request: any) => {
			sent = request.messages[0].content[0].text;
			count++;
			return {
				stopReason: "stop",
				content: [{ type: "text", text: "Review Account Permissions" }],
			};
		},
	},
};
const prompt = {
	messageType: "user",
	prompt: "Review access rules\n\nDependency handoff data follows as JSON.\nSECRET_FIXTURE",
};
before(prompt, ctx);
before(prompt, ctx);
await new Promise((resolve) => setImmediate(resolve));
before(prompt, ctx);
assert(
	"child names itself once without sending handoffs",
	title === "Review Account Permissions" && count === 1 && sent === "Review access rules",
	String(title),
);

const custom = { id: "title", provider: "offline", reasoning: false };
const routed: string[] = [];
const namingCtx = {
	...ctx,
	sessionManager: { getBranch: () => [] },
	modelRegistry: {
		find: (provider: string, id: string) =>
			provider === custom.provider && id === custom.id ? custom : undefined,
		complete: async (model: any, request: any) => {
			routed.push(model.id);
			return ctx.modelRegistry.complete(model, request);
		},
	},
};
for (const child of [false, true]) {
	const previous = process.env.PI_SUBAGENT_CHILD;
	try {
		process.env.PI_SUBAGENT_CHILD = child ? "1" : "0";
		install(
			{
				on: (event: string, handler: unknown) => {
					if (event === "before_agent_start") before = handler;
				},
				getSessionName: () => undefined,
				setSessionName: () => {},
			} as any,
			store,
		);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previous;
	}
	routed.length = 0;
	for (const choice of [
		{ model: null },
		{ model: { provider: "offline", id: "title", thinkingLevel: "off" as const } },
		{ model: null, inherit: true as const },
	]) {
		state = { status: "configured", ...choice };
		before(prompt, namingCtx);
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert(
		`naming off, override and inheritance (child=${child})`,
		routed.join() === "title,demo",
		routed.join(),
	);
}
