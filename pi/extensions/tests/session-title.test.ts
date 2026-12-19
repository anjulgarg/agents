import { extractTitleText, normalizeSessionTitle } from "../session-title/core.ts";

function assert(name: string, condition: boolean, details: string): void {
	if (!condition) throw new Error(`FAIL: ${name}\n${details}`);
	console.log(`PASS: ${name}`);
}

assert(
	"normalizes AI titles to compact kebab case",
	normalizeSessionTitle("  Publish Command Extension!  ") === "publish-command-extension",
	normalizeSessionTitle("  Publish Command Extension!  "),
);
assert(
	"limits AI titles to three words",
	normalizeSessionTitle("Improve Automatic Session Title Generation") ===
		"improve-automatic-session",
	normalizeSessionTitle("Improve Automatic Session Title Generation"),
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
let title: string | undefined,
	before: any,
	sent = "",
	count = 0;
try {
	process.env.PI_SUBAGENT_CHILD = "1";
	install({
		on: (event: string, handler: unknown) => {
			if (event === "before_agent_start") before = handler;
		},
		getSessionName: () => title,
		setSessionName: (name: string) => {
			title = name;
		},
	} as any);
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
	title === "review-account-permissions" && count === 1 && sent === "Review access rules",
	String(title),
);
