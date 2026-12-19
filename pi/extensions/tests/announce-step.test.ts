import {
	initTheme,
	ToolExecutionComponent,
	type ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";
import announceStep, {
	ACTIVITY_ENTRY_TYPE,
	WORKING_FRAME_ADVANCE,
	WORKING_FRAME_INTERVAL_MS,
	WORKING_PHASE,
	formatSlice,
} from "../announce-step.ts";
import { getProcessAnimationDiagnostics } from "../lib/animation-coordinator.ts";

function assert(name: string, condition: boolean, details: string): void {
	if (!condition) throw new Error(`FAIL: ${name}\n${details}`);
	console.log(`PASS: ${name}`);
}

type Handler = (event: any, context: any) => unknown;

interface Harness {
	resolveTool: ToolRendererResolver;
	handlers: Map<string, Handler>;
	renderers: Map<string, (entry: any, options: any, theme: any) => any>;
	appended: Array<{ type: string; data: any }>;
	tools: any[];
	activeToolReads: number;
	emit(event: string, payload?: any, context?: any): unknown;
}

function createContext(mode: "tui" | "rpc" | "print" | "json", entries: unknown[] = []) {
	const workingMessages: Array<string | undefined> = [];
	const workingIndicators: Array<{ frames?: string[]; intervalMs?: number } | undefined> = [];
	const statusCalls: Array<{ key: string; text: string | undefined }> = [];
	const context = {
		mode,
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setWorkingMessage: (message?: string) => workingMessages.push(message),
			setStatus: (key: string, text: string | undefined) => statusCalls.push({ key, text }),
			setWorkingVisible: () => undefined,
			setWorkingIndicator: (indicator?: { frames?: string[]; intervalMs?: number }) =>
				workingIndicators.push(indicator),
		},
		sessionManager: { getEntries: () => entries },
	};
	return { context, workingMessages, workingIndicators, statusCalls };
}

function createHarness(): Harness {
	const handlers = new Map<string, Handler>();
	const renderers = new Map<string, (entry: any, options: any, theme: any) => any>();
	const appended: Array<{ type: string; data: any }> = [];
	const tools: any[] = [];
	const state = { activeToolReads: 0 };
	let resolveTool!: ToolRendererResolver;
	const pi = {
		registerToolRenderer: (resolver: ToolRendererResolver) => {
			resolveTool = resolver;
		},
		registerEntryRenderer: (
			type: string,
			renderer: (entry: any, options: any, theme: any) => any,
		) => renderers.set(type, renderer),
		registerTool: (tool: any) => {
			tools.push(tool);
		},
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		appendEntry: (type: string, data: any) => appended.push({ type, data }),
		getActiveTools: () => {
			state.activeToolReads++;
			return [];
		},
		setActiveTools: () => undefined,
	};
	announceStep(pi as any);
	return {
		resolveTool,
		handlers,
		renderers,
		appended,
		tools,
		get activeToolReads() {
			return state.activeToolReads;
		},
		emit(event, payload = {}, context = undefined) {
			return handlers.get(event)?.(payload, context);
		},
	};
}

const realDateNow = Date.now;
let now = 10_000;
Date.now = () => now;

const harness = createHarness();
const fixtureEntries = [
	{
		type: "custom",
		customType: "announce-step-duration",
		data: { runId: "legacy-run", step: "Legacy work", durationMs: 100, completed: false },
	},
	{
		type: "custom",
		customType: "announce-step-duration-update",
		data: {
			runId: "legacy-run",
			durationMs: 700,
			completed: true,
			receivedTokens: 42,
			toolCount: 2,
			changedFiles: ["src/legacy.ts"],
		},
	},
];
const tui = createContext("tui", fixtureEntries);

harness.emit("session_start", { type: "session_start", reason: "resume" }, tui.context);
assert(
	"interactive sessions register one progress tool without prompt hooks",
	harness.tools.length === 1 &&
		harness.tools[0].name === "announce_step" &&
		harness.activeToolReads === 0 &&
		!harness.handlers.has("before_agent_start") &&
		WORKING_PHASE === "Working" &&
		!harness.handlers.has("promptGuidelines"),
	JSON.stringify({
		handlers: [...harness.handlers.keys()],
		tools: harness.tools,
	}),
);
assert(
	"legacy announcement entries reconstruct after resume",
	fixtureEntries[0].data.completed === true &&
		harness.renderers.has("announce-step-duration") &&
		harness.renderers.has("announce-step-duration-update"),
	JSON.stringify(fixtureEntries),
);

const theme = { fg: (_color: string, text: string) => text };
const legacyRendered = harness.renderers
	.get("announce-step-duration")?.({ data: fixtureEntries[0].data }, {}, theme)
	.render(80) as string[];
assert(
	"legacy announcement entries retain their chat rendering",
	legacyRendered.join("\n").includes("Legacy work") &&
		legacyRendered[0]?.startsWith(" Legacy work"),
	JSON.stringify(legacyRendered),
);

harness.emit("agent_start", { type: "agent_start" }, tui.context);
assert(
	"live status defaults to Working",
	tui.workingMessages.at(-1)?.startsWith("Working...") === true,
	JSON.stringify(tui.workingMessages),
);
const workingAnimation = getProcessAnimationDiagnostics();
assert(
	"Working joins the coordinator without frame skipping or a private loader clock",
	WORKING_FRAME_INTERVAL_MS === 100 &&
		WORKING_FRAME_ADVANCE === 1 &&
		tui.workingIndicators.at(-1)?.frames?.length === 1 &&
		workingAnimation.subscriptionCount === 1 &&
		workingAnimation.timerIntervalMs === 100,
	JSON.stringify({ indicators: tui.workingIndicators, workingAnimation }),
);
now += 1_234;
harness.emit(
	"ui_prompt_start",
	{ type: "ui_prompt_start", kind: "confirm", title: "Continue?" },
	tui.context,
);
assert(
	"blocking extension prompts pause the Working indicator",
	tui.workingMessages.at(-1) === undefined &&
		getProcessAnimationDiagnostics().subscriptionCount === 0,
	JSON.stringify({
		workingMessages: tui.workingMessages,
		animation: getProcessAnimationDiagnostics(),
	}),
);
now += 5_000;
harness.emit("ui_prompt_end", { type: "ui_prompt_end" }, tui.context);
assert(
	"Working resumes after the extension prompt without counting user wait time",
	tui.workingMessages.at(-1)?.includes("· 1s") === true &&
		getProcessAnimationDiagnostics().subscriptionCount === 1,
	JSON.stringify({
		workingMessages: tui.workingMessages,
		animation: getProcessAnimationDiagnostics(),
	}),
);
harness.emit(
	"tool_execution_start",
	{
		type: "tool_execution_start",
		toolCallId: "read-1",
		toolName: "read",
		args: { path: "src/example.ts" },
	},
	tui.context,
);
harness.emit(
	"tool_execution_end",
	{
		type: "tool_execution_end",
		toolCallId: "read-1",
		toolName: "read",
		result: {},
		isError: false,
	},
	tui.context,
);
harness.emit(
	"message_end",
	{
		type: "message_end",
		message: { role: "assistant", stopReason: "toolUse", usage: { output: 0 } },
	},
	tui.context,
);
assert(
	"tool-use assistant messages do not append the final receipt early",
	harness.appended.length === 0,
	JSON.stringify(harness.appended),
);
harness.emit(
	"tool_execution_start",
	{
		type: "tool_execution_start",
		toolCallId: "grep-1",
		toolName: "grep",
		args: { pattern: "needle", path: "src" },
	},
	tui.context,
);
harness.emit(
	"tool_execution_start",
	{
		type: "tool_execution_start",
		toolCallId: "edit-1",
		toolName: "edit",
		args: { path: "src/example.ts" },
	},
	tui.context,
);
harness.emit(
	"tool_execution_start",
	{
		type: "tool_execution_start",
		toolCallId: "write-1",
		toolName: "write",
		args: { path: "src/other.ts" },
	},
	tui.context,
);
assert(
	"tool lifecycle keeps a single quiet status without counters",
	tui.workingMessages.every(
		(message) => message === undefined || message.startsWith("Working..."),
	) && tui.workingMessages.at(-1) === "Working... · 1s",
	JSON.stringify(tui.workingMessages),
);

harness.emit(
	"message_update",
	{
		type: "message_update",
		message: { role: "assistant", usage: { output: 88 } },
	},
	tui.context,
);
now += 2_000;
harness.emit(
	"tool_execution_end",
	{
		type: "tool_execution_end",
		toolCallId: "grep-1",
		toolName: "grep",
		result: {},
		isError: false,
	},
	tui.context,
);
harness.emit(
	"tool_execution_end",
	{
		type: "tool_execution_end",
		toolCallId: "edit-1",
		toolName: "edit",
		result: {},
		isError: false,
	},
	tui.context,
);
harness.emit(
	"tool_execution_end",
	{
		type: "tool_execution_end",
		toolCallId: "write-1",
		toolName: "write",
		result: {},
		isError: false,
	},
	tui.context,
);
assert(
	"Working remains after the final tool completes",
	tui.workingMessages.at(-1)?.startsWith("Working...") === true,
	JSON.stringify(tui.workingMessages),
);
harness.emit(
	"message_end",
	{
		type: "message_end",
		message: { role: "assistant", stopReason: "stop", usage: { output: 88 } },
	},
	tui.context,
);

const completedActivity = harness.appended.at(-1);
assert(
	"final assistant completion appends the ordered receipt before settlement",
	completedActivity?.type === ACTIVITY_ENTRY_TYPE &&
		completedActivity.data.phase === WORKING_PHASE &&
		completedActivity.data.durationMs === 3_234 &&
		completedActivity.data.receivedTokens === 88 &&
		completedActivity.data.toolCount === 4 &&
		completedActivity.data.changedFiles.length === 2 &&
		completedActivity.data.status === "completed",
	JSON.stringify({ completedActivity, workingMessages: tui.workingMessages }),
);
const activityColors: string[] = [];
const activityTheme = {
	fg: (color: string, text: string) => {
		activityColors.push(color);
		return text;
	},
};
const activityRendered = harness.renderers
	.get(ACTIVITY_ENTRY_TYPE)?.({ data: completedActivity?.data }, {}, activityTheme)
	.render(100) as string[];
assert(
	"completed activity receipt renders muted without failure details",
	activityRendered.join("\n").trim() === "✓ 2 files changed · 3s" &&
		!activityRendered.join("\n").includes("failed") &&
		activityColors.includes("muted") &&
		!activityColors.includes("error") &&
		!harness.handlers.has("context"),
	JSON.stringify({ activityRendered, activityColors, handlers: [...harness.handlers.keys()] }),
);
const historicalFailureRendered = harness.renderers.get(ACTIVITY_ENTRY_TYPE)?.(
	{ data: { ...completedActivity?.data, status: "failed" } },
	{},
	activityTheme,
);
assert(
	"historical failed receipts also omit failure text and error color",
	historicalFailureRendered === undefined && !activityColors.includes("error"),
	JSON.stringify({ historicalFailureRendered, activityColors }),
);
const historicalPhaseRendered = harness.renderers
	.get(ACTIVITY_ENTRY_TYPE)?.(
		{ data: { ...completedActivity?.data, phase: "Editing" } },
		{ expanded: true },
		activityTheme,
	)
	.render(100) as string[];
assert(
	"historical phase labels normalize to Working",
	historicalPhaseRendered.join("\n").includes("Working...") &&
		!historicalPhaseRendered.join("\n").includes("Editing"),
	JSON.stringify(historicalPhaseRendered),
);
harness.emit("agent_settled", { type: "agent_settled" }, tui.context);
assert(
	"settlement clears live activity without appending a trailing duplicate",
	harness.appended.length === 1 &&
		tui.workingMessages.at(-1) === undefined &&
		getProcessAnimationDiagnostics().subscriptionCount === 0,
	JSON.stringify({
		appended: harness.appended,
		workingMessages: tui.workingMessages,
		animation: getProcessAnimationDiagnostics(),
	}),
);

const historicalWakeHarness = createHarness();
const historicalWakeEntries = [
	{
		type: "custom_message",
		customType: "subagent-wake",
		content: "Subagent task done",
		display: false,
	},
	{
		type: "custom",
		id: "old-noop-activity",
		customType: ACTIVITY_ENTRY_TYPE,
		data: {
			phase: WORKING_PHASE,
			durationMs: 3_000,
			status: "completed",
			receivedTokens: 15,
			toolCount: 0,
			changedFiles: [],
		},
	},
	{
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "text", text: " (blank) " }],
			stopReason: "stop",
		},
	},
];
const historicalWakeContext = createContext("tui", historicalWakeEntries);
historicalWakeHarness.emit(
	"session_start",
	{ type: "session_start", reason: "resume" },
	historicalWakeContext.context,
);
const hiddenHistoricalActivity = historicalWakeHarness.renderers.get(ACTIVITY_ENTRY_TYPE)?.(
	historicalWakeEntries[1],
	{},
	theme,
);
assert(
	"persisted no-op subagent wake receipts stay hidden after resume",
	hiddenHistoricalActivity === undefined,
	JSON.stringify(hiddenHistoricalActivity),
);

const wakeHarness = createHarness();
const wakeContext = createContext("tui", [
	{
		type: "custom_message",
		customType: "subagent-wake",
		content: "Subagent task done",
		display: false,
	},
]);
wakeHarness.emit("agent_start", { type: "agent_start" }, wakeContext.context);
const noopWakeReplacement = wakeHarness.emit(
	"message_end",
	{
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: " (blank) " }],
			stopReason: "stop",
			usage: { output: 12 },
		},
	},
	wakeContext.context,
) as { message?: { content?: unknown[] } } | undefined;
wakeHarness.emit("agent_settled", { type: "agent_settled" }, wakeContext.context);
assert(
	"no-op hidden subagent wake turns leave no durable Working receipt or blank sentinel",
	wakeHarness.appended.length === 0 &&
		noopWakeReplacement?.message?.content?.length === 0 &&
		wakeContext.workingIndicators.length === 0 &&
		wakeContext.workingMessages.every((message) => message === undefined),
	JSON.stringify({
		appended: wakeHarness.appended,
		working: wakeContext.workingMessages,
		indicators: wakeContext.workingIndicators,
	}),
);

wakeHarness.emit("agent_start", { type: "agent_start" }, wakeContext.context);
wakeHarness.emit(
	"tool_execution_start",
	{
		type: "tool_execution_start",
		toolCallId: "wake-read",
		toolName: "read",
		args: { path: "src/wake.ts" },
	},
	wakeContext.context,
);
wakeHarness.emit(
	"message_end",
	{
		type: "message_end",
		message: { role: "assistant", content: [], stopReason: "stop", usage: { output: 12 } },
	},
	wakeContext.context,
);
assert(
	"hidden subagent wake turns retain receipts when they perform real tool work",
	wakeHarness.appended.length === 1 && wakeHarness.appended[0]?.data.toolCount === 1,
	JSON.stringify(wakeHarness.appended),
);
wakeHarness.emit("agent_settled", { type: "agent_settled" }, wakeContext.context);

const lateWakeHarness = createHarness();
const lateWakeEntries: unknown[] = [];
const lateWakeContext = createContext("tui", lateWakeEntries);
lateWakeHarness.emit("agent_start", { type: "agent_start" }, lateWakeContext.context);
lateWakeEntries.push({
	type: "custom_message",
	customType: "subagent-wake",
	content: "Subagent task done",
	display: false,
});
const lateWakeReplacement = lateWakeHarness.emit(
	"message_end",
	{
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "(blank)" }],
			stopReason: "stop",
			usage: { output: 221 },
		},
	},
	lateWakeContext.context,
) as { message?: { content?: unknown[] } } | undefined;
assert(
	"message-end filtering removes no-op wake receipts when agent-start state was stale",
	lateWakeHarness.appended.length === 0 && lateWakeReplacement?.message?.content?.length === 0,
	JSON.stringify({ appended: lateWakeHarness.appended, replacement: lateWakeReplacement }),
);
lateWakeHarness.emit("agent_settled", { type: "agent_settled" }, lateWakeContext.context);

const editHarness = createHarness();
for (const [toolCallId, path, isError] of [
	["first", "a.ts", false],
	["repeat", "a.ts", false],
	["failed", "b.ts", true],
] as const) {
	editHarness.emit(
		"tool_execution_start",
		{ toolName: "edit", toolCallId, args: { path } },
		tui.context,
	);
	editHarness.emit("tool_execution_end", { toolName: "edit", toolCallId, isError }, tui.context);
}
editHarness.emit(
	"message_end",
	{ message: { role: "assistant", stopReason: "stop", usage: { output: 10 } } },
	tui.context,
);
const editData = editHarness.appended.at(-1)?.data;
const editSummary = editHarness.renderers
	.get(ACTIVITY_ENTRY_TYPE)?.({ data: editData }, {}, theme)
	.render(80);
assert(
	"only distinct successful edits count",
	editSummary.join("").trim() === "✓ 1 file changed · 0s" && editData.changedFiles[0] === "a.ts",
	JSON.stringify(editData),
);
editHarness.emit("agent_settled", {}, tui.context);

const noToolHarness = createHarness();
const noToolContext = createContext("tui");
noToolHarness.emit("agent_start", { type: "agent_start" }, noToolContext.context);
noToolHarness.emit(
	"message_end",
	{
		type: "message_end",
		message: { role: "assistant", stopReason: "stop", usage: { output: 429 } },
	},
	noToolContext.context,
);
const noToolActivity = noToolHarness.appended.at(-1);
const noToolRendered = noToolHarness.renderers.get(ACTIVITY_ENTRY_TYPE)?.(
	{ data: noToolActivity?.data },
	{},
	theme,
);
assert(
	"tool-free history receipts stay hidden",
	noToolActivity?.data.phase === WORKING_PHASE &&
		noToolActivity.data.toolCount === 0 &&
		noToolRendered === undefined,
	JSON.stringify({ noToolActivity, noToolRendered }),
);
noToolHarness.emit("agent_settled", { type: "agent_settled" }, noToolContext.context);

assert(
	"formatSlice keeps compact tool counts",
	formatSlice(WORKING_PHASE, 1_500, 0, {
		toolCount: 1,
		changedFiles: [],
	}).includes("1 tool"),
	formatSlice(WORKING_PHASE, 1_500, 0, { toolCount: 1, changedFiles: [] }),
);

const failureHarness = createHarness();
const failureContext = createContext("tui");
failureHarness.emit("agent_start", { type: "agent_start" }, failureContext.context);
failureHarness.emit(
	"tool_execution_start",
	{
		type: "tool_execution_start",
		toolCallId: "failed-check",
		toolName: "bash",
		args: { command: "npm test" },
	},
	failureContext.context,
);
failureHarness.emit(
	"tool_execution_end",
	{
		type: "tool_execution_end",
		toolCallId: "failed-check",
		toolName: "bash",
		result: { content: [{ type: "text", text: "failed" }] },
		isError: true,
	},
	failureContext.context,
);
assert(
	"tool failures do not appear in the live status",
	failureContext.workingMessages.at(-1)?.startsWith("Working...") === true &&
		failureContext.workingMessages.at(-1)?.includes("failed") !== true,
	JSON.stringify(failureContext.workingMessages),
);
failureHarness.emit("agent_settled", { type: "agent_settled" }, failureContext.context);
assert(
	"failed activity settles without a trailing receipt",
	failureHarness.appended.length === 0 &&
		failureHarness.handlers.get("agent_settled") !== undefined,
	JSON.stringify(failureHarness.appended),
);

failureHarness.emit("agent_start", { type: "agent_start" }, failureContext.context);
failureHarness.emit(
	"tool_execution_start",
	{
		type: "tool_execution_start",
		toolCallId: "aborted-run",
		toolName: "read",
		args: { path: "src/abort.ts" },
	},
	failureContext.context,
);
failureHarness.emit(
	"agent_end",
	{
		type: "agent_end",
		messages: [
			{
				role: "assistant",
				stopReason: "aborted",
				usage: { output: 0 },
			},
		],
	},
	failureContext.context,
);
assert(
	"abort state does not appear in the live status",
	failureContext.workingMessages.at(-1)?.includes("aborted") !== true,
	JSON.stringify(failureContext.workingMessages),
);
failureHarness.emit("agent_settled", { type: "agent_settled" }, failureContext.context);
assert(
	"abort settlement clears the coordinator-owned working message",
	failureHarness.appended.length === 0 && failureContext.workingMessages.at(-1) === undefined,
	JSON.stringify({ appended: failureHarness.appended, working: failureContext.workingMessages }),
);

const rpcHarness = createHarness();
const rpc = createContext("rpc");
rpcHarness.emit("agent_start", { type: "agent_start" }, rpc.context);
rpcHarness.emit(
	"tool_execution_start",
	{
		type: "tool_execution_start",
		toolCallId: "rpc-build",
		toolName: "bash",
		args: { command: "npm run build" },
	},
	rpc.context,
);
assert(
	"RPC mode uses status updates",
	rpc.statusCalls.some(({ key, text }) => key === "working" && text?.startsWith("Working...")),
	JSON.stringify(rpc.statusCalls),
);
rpcHarness.emit("agent_settled", { type: "agent_settled" }, rpc.context);
assert(
	"RPC settlement clears only the activity status",
	rpc.statusCalls.at(-1)?.key === "working" && rpc.statusCalls.at(-1)?.text === undefined,
	JSON.stringify(rpc.statusCalls),
);

const printHarness = createHarness();
const print = createContext("print");
printHarness.emit("agent_start", { type: "agent_start" }, print.context);
printHarness.emit(
	"tool_execution_start",
	{
		type: "tool_execution_start",
		toolCallId: "print-read",
		toolName: "read",
		args: { path: "src/print.ts" },
	},
	print.context,
);
printHarness.emit(
	"message_end",
	{
		type: "message_end",
		message: { role: "assistant", stopReason: "stop", usage: { output: 12 } },
	},
	print.context,
);
printHarness.emit("agent_settled", { type: "agent_settled" }, print.context);
assert(
	"print mode avoids UI operations while retaining one ordered receipt",
	print.workingMessages.length === 0 &&
		print.statusCalls.length === 0 &&
		printHarness.appended.length === 1 &&
		printHarness.appended[0]?.type === ACTIVITY_ENTRY_TYPE &&
		printHarness.appended[0]?.data.phase === WORKING_PHASE,
	JSON.stringify({
		working: print.workingMessages,
		status: print.statusCalls,
		appended: printHarness.appended,
	}),
);

for (const mode of ["rpc", "print", "json"] as const) {
	const headless = createHarness();
	headless.emit("session_start", {}, createContext(mode).context);
	assert(
		`${mode} spends no tokens on the progress tool`,
		headless.tools.length === 0,
		JSON.stringify(headless.tools),
	);
}
initTheme();
const progress = createHarness();
const replay = new ToolExecutionComponent(
	"announce_step",
	"old-step",
	{ step: "Checking tests" },
	{},
	progress.resolveTool("announce_step", () => undefined),
	{ requestRender() {} } as any,
	process.cwd(),
);
replay.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
for (const expanded of [false, true]) {
	replay.setExpanded(expanded);
	assert(
		`progress replay before session start leaves no rows (expanded=${expanded})`,
		replay.render(80).length === 0,
		JSON.stringify(replay.render(80)),
	);
}
const other = { renderShell: "self" as const };
assert(
	"other tools retain their renderer",
	progress.resolveTool("read", () => other) === other,
	"unexpected renderer",
);
const live = createContext("tui");
const fire = (event: string, payload: unknown = {}) => progress.emit(event, payload, live.context);
fire("session_start");
fire("session_start");
const [tool] = progress.tools;
assert(
	"one short step argument and no repeated registration",
	progress.tools.length === 1 &&
		Object.keys(tool.parameters.properties).join() === "step" &&
		!tool.promptGuidelines,
	JSON.stringify(tool),
);
fire("agent_start");
const call = { toolName: tool.name, toolCallId: "label" };
fire("tool_execution_start", call);
const result = await tool.execute("label", { step: "Tracing\n\x1b[31mlogin failures..." });
fire("tool_execution_end", call);
assert(
	"progress stays off the transcript with a minimal result",
	tool.renderShell === "self" &&
		!tool.renderCall().render(80).length &&
		!tool.renderResult().render(80).length &&
		result.content[0].text === "ok",
	JSON.stringify(result),
);
now += 2000;
fire("tool_execution_start", { toolName: "read", toolCallId: "real" });
assert(
	"a clean label persists across actual work",
	live.workingMessages.at(-1) === "Tracing login failures... · 2s",
	JSON.stringify(live.workingMessages),
);
fire("ui_prompt_start");
await tool.execute("next", { step: "Testing fix" });
assert(
	"labels do not displace a prompt",
	live.workingMessages.at(-1) === undefined,
	JSON.stringify(live.workingMessages),
);
fire("ui_prompt_end");
await tool.execute("cancelled", { step: "Stale update" }, AbortSignal.abort());
assert(
	"new phase replaces the previous label without resetting elapsed time",
	live.workingMessages.at(-1) === "Testing fix... · 2s",
	JSON.stringify(live.workingMessages),
);
fire("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 5 } } });
assert(
	"receipts exclude progress calls and labels",
	progress.appended[0]?.data.toolCount === 1 &&
		!JSON.stringify(progress.appended).includes("Testing fix"),
	JSON.stringify(progress.appended),
);
fire("agent_settled");
fire("agent_start");
assert(
	"new work never inherits a label",
	live.workingMessages.at(-1) === "Working... · 0s",
	JSON.stringify(live.workingMessages),
);
fire("agent_settled");
Date.now = realDateNow;
console.log("All announce-step activity tests passed.");
