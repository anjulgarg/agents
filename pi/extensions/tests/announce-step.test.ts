import {
	getMarkdownTheme,
	initTheme,
	InteractiveMode,
	ToolExecutionComponent,
	type ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";
import { TuiMainScreen, visibleWidth, type Terminal, type Component } from "@earendil-works/pi-tui";
import { INLINE_ACTIVITY_EVENT, LiveActions, type InlineActivity } from "../lib/live-actions.ts";
import minimalMode from "../minimal-mode.ts";
import { stripVTControlCharacters } from "node:util";
import { JOB_ACTIVITY_EVENT, JOB_FINISHED_EVENT } from "../jobs/contracts.ts";
import announceStep, {
	JOB_OUTCOME_ENTRY_TYPE,
	WORKING_FRAMES,
	ACTIVITY_ENTRY_TYPE,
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
	let expanded = false;
	const context = {
		mode,
		getContextUsage: () => ({ tokens: 5000 }),
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setWorkingMessage: (message?: string) => workingMessages.push(message),
			setStatus: (key: string, text: string | undefined) => statusCalls.push({ key, text }),
			setWorkingVisible: () => undefined,
			getToolsExpanded: () => expanded,
			setToolsExpanded: (value: boolean) => {
				expanded = value;
			},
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
		getThinkingLevel: () => "medium",
		events: {
			emit(name: string, payload: unknown) {
				handlers.get(name)?.(payload, undefined);
			},
			on(name: string, handler: Handler) {
				handlers.set(name, handler);
				return () => handlers.delete(name);
			},
		},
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
{
	const colored = createContext("tui");
	colored.context.ui.theme.fg = (color, text) => `<${color}>${text}</${color}>`;
	const demo = createHarness();
	demo.emit("session_start", {}, colored.context);
	demo.emit("agent_start", {}, colored.context);
	assert(
		"the flower and Waiting label share the accent while counters stay muted",
		colored.workingIndicators.at(-1)?.frames?.includes("<accent>✻</accent>") === true &&
			colored.workingMessages.at(-1)?.startsWith("<accent>Waiting…</accent> <muted>(") === true,
		JSON.stringify(colored.workingMessages),
	);
	demo.emit("session_shutdown", {}, colored.context);
}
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
	"live status defaults to Waiting",
	tui.workingMessages.at(-1)?.startsWith("Waiting…") === true,
	JSON.stringify(tui.workingMessages),
);
const workingAnimation = getProcessAnimationDiagnostics();
assert(
	"Pi animates single-column flower frames without a second timer",
	WORKING_FRAMES.every((frame) => visibleWidth(frame) === 1) &&
		tui.workingIndicators.at(-1)?.frames?.join("") === "·✢✳✶✻✽✻✶✳✢" &&
		tui.workingIndicators.at(-1)?.intervalMs === 100 &&
		workingAnimation.subscriptionCount === 0,
	JSON.stringify({ indicators: tui.workingIndicators, workingAnimation }),
);
now += 1_234;
harness.emit(
	"ui_prompt_start",
	{ type: "ui_prompt_start", kind: "confirm", title: "Continue?" },
	tui.context,
);
assert(
	"blocking extension prompts identify the wait and pause the work clock",
	tui.workingMessages.at(-1) === "Waiting for approval…" &&
		getProcessAnimationDiagnostics().subscriptionCount === 0,
	JSON.stringify({
		workingMessages: tui.workingMessages,
		animation: getProcessAnimationDiagnostics(),
	}),
);
now += 5_000;
harness.emit("ui_prompt_end", { type: "ui_prompt_end" }, tui.context);
assert(
	"Waiting resumes after the extension prompt without counting user wait time",
	tui.workingMessages.at(-1)?.includes("(1s ·") === true && tui.workingIndicators.length === 1,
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
harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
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
	"concurrent tools leave the fixed status and elapsed time alone",
	tui.workingMessages.at(-1) === "Waiting… (1s · ↓ 0 tokens · ↑ 0 tokens · medium effort)",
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
	"Waiting appears after the final tool completes",
	tui.workingMessages.at(-1)?.startsWith("Waiting…") === true,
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

harness.emit("turn_end", { message: { role: "assistant", stopReason: "stop" } });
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
const timestamp = new Date(2026, 0, 15, 15, 34).toISOString();
const activityRendered = harness.renderers
	.get(ACTIVITY_ENTRY_TYPE)?.({ data: completedActivity?.data, timestamp }, {}, activityTheme)
	.render(100) as string[];
assert(
	"completed activity receipt renders muted without failure details",
	activityRendered.join("\n").trim() === "✻ Worked for 3s · done 3:34 PM" &&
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
wakeHarness.emit("turn_end", { message: { role: "assistant", stopReason: "stop" } });
assert(
	"silent subagent maintenance with tools leaves no receipt",
	wakeHarness.appended.length === 0,
	JSON.stringify(wakeHarness.appended),
);
wakeHarness.emit("agent_settled", { type: "agent_settled" }, wakeContext.context);

for (const customType of ["job-wake", "todo-reconciliation"]) {
	const trigger = { type: "custom_message", customType, display: false };
	const entries: unknown[] = [
		trigger,
		{ type: "custom_message", customType: "todo-context", display: false },
	];
	const ctx = createContext("tui", entries).context;
	const maintenance = createHarness();
	maintenance.emit("agent_start", {}, ctx);
	maintenance.emit(
		"tool_execution_start",
		{ toolCallId: "check", toolName: "job_result", args: {} },
		ctx,
	);
	entries.push(
		{
			type: "message",
			message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] },
		},
		{ type: "message", message: { role: "toolResult" } },
	);
	const message = { role: "assistant", content: [], stopReason: "stop" };
	maintenance.emit("message_end", { message }, ctx);
	maintenance.emit("turn_end", { message }, ctx);
	assert("internal bookkeeping leaves no receipt", maintenance.appended.length === 0, customType);
	maintenance.emit("agent_settled", {}, ctx);
	const receipt = {
		type: "custom",
		id: "silent",
		customType: ACTIVITY_ENTRY_TYPE,
		data: { ...historicalWakeEntries[1].data, toolCount: 2 },
	};
	entries.push(
		receipt,
		{ type: "message", message },
		{ type: "message", message: { role: "user" } },
		{ ...receipt, id: "user" },
		{ type: "message", message },
	);
	maintenance.emit("session_start", {}, ctx);
	const renderer = maintenance.renderers.get(ACTIVITY_ENTRY_TYPE)!;
	assert(
		"replay hides silent wake receipts without hiding user work",
		!renderer(receipt, {}, theme) && !!renderer({ ...receipt, id: "user" }, {}, theme),
		customType,
	);
	entries.push(trigger);
	maintenance.emit("agent_start", {}, ctx);
	maintenance.emit(
		"tool_execution_start",
		{ toolCallId: "read", toolName: "read", args: { path: "test" } },
		ctx,
	);
	maintenance.emit(
		"message_end",
		{ message: { ...message, content: [{ type: "text", text: "The build failed." }] } },
		ctx,
	);
	maintenance.emit("turn_end", { message }, ctx);
	assert(
		"visible answers to wakes retain their tool receipt",
		maintenance.appended.length === 1,
		customType,
	);
	maintenance.emit("session_shutdown", {}, ctx);
}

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
lateWakeHarness.emit("turn_end", { message: { role: "assistant", stopReason: "stop" } });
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
editHarness.emit("turn_end", { message: { role: "assistant", stopReason: "stop" } });
const editData = editHarness.appended.at(-1)?.data;
const editSummary = editHarness.renderers
	.get(ACTIVITY_ENTRY_TYPE)?.({ data: editData }, {}, theme)
	.render(80);
assert(
	"missing timestamps omit the clock and only distinct successful edits count",
	editSummary.join("").trim() === "✻ Worked for <0.1s" &&
		editData.changedFiles.length === 1 &&
		editData.changedFiles[0] === "a.ts",
	JSON.stringify(editData),
);
editHarness.emit("agent_settled", {}, tui.context);

const noToolHarness = createHarness();
const noToolContext = createContext("tui");
noToolHarness.emit("agent_start", { type: "agent_start" }, noToolContext.context);
now += 8000;
noToolHarness.emit(
	"message_end",
	{
		type: "message_end",
		message: { role: "assistant", stopReason: "stop", usage: { output: 429 } },
	},
	noToolContext.context,
);
noToolHarness.emit("turn_end", { message: { role: "assistant", stopReason: "stop" } });
assert(
	"text-only turns keep the live indicator but never append a receipt",
	noToolHarness.appended.length === 0 &&
		noToolContext.workingMessages.some((message) => message?.startsWith("Waiting…")),
	JSON.stringify(noToolHarness.appended),
);
for (const expanded of [false, true]) {
	const historical = noToolHarness.renderers.get(ACTIVITY_ENTRY_TYPE)?.(
		{ data: { ...editData, toolCount: 0, changedFiles: [] }, timestamp },
		{ expanded },
		theme,
	);
	assert(
		"old text-only receipts mount no rows or spacers",
		historical === undefined,
		String(historical),
	);
}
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
	failureContext.workingMessages.at(-1)?.startsWith("Waiting…") === true &&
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
failureHarness.emit("turn_end", { message: { role: "assistant", stopReason: "aborted" } });
assert(
	"abort state does not appear in the live status",
	failureContext.workingMessages.at(-1)?.includes("aborted") !== true,
	JSON.stringify(failureContext.workingMessages),
);
failureHarness.emit("agent_settled", { type: "agent_settled" }, failureContext.context);
assert(
	"abort settlement clears the working message",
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
printHarness.emit("turn_end", { message: { role: "assistant", stopReason: "stop" } });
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
	"the announced intent and its timer survive a tool start",
	live.workingMessages.at(-1) ===
		"Tracing login failures… (2s · ↓ 0 tokens · ↑ 0 tokens · medium effort)",
	JSON.stringify(live.workingMessages),
);
fire("ui_prompt_start");
await tool.execute("next", { step: "Testing fix" });
assert(
	"labels do not displace a prompt",
	live.workingMessages.at(-1) === "Waiting for input…",
	JSON.stringify(live.workingMessages),
);
fire("ui_prompt_end");
await tool.execute("cancelled", { step: "Stale update" }, AbortSignal.abort());
assert(
	"resuming a prompt restores the latest non-cancelled intent",
	live.workingMessages.at(-1) ===
		"Testing fix… (<0.1s · 2s total · ↓ 0 tokens · ↑ 0 tokens · medium effort)",
	JSON.stringify(live.workingMessages),
);
fire("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 5 } } });
fire("turn_end", { message: { role: "assistant", stopReason: "stop" } });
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
	live.workingMessages.at(-1) === "Waiting… (<0.1s · ↓ 0 tokens · ↑ 0 tokens · medium effort)",
	JSON.stringify(live.workingMessages),
);
fire("agent_settled");
// Drive the display deadlines independently of real provider and terminal timing.
{
	const harness = createHarness();
	const { context, workingMessages } = createContext("tui");
	const emit = (name: string, data = {}) => harness.emit(name, { type: name, ...data }, context);
	const update = (type: string, delta = "") =>
		emit("message_update", {
			message: { role: "assistant", content: [] },
			assistantMessageEvent: { type, delta },
		});
	const expectLabel = (label: string) => {
		const line = workingMessages.at(-1) ?? "";
		assert(`expected ${label} at ${now}`, line.startsWith(`${label}…`), line);
	};
	emit("agent_start");
	emit("turn_start");
	expectLabel("Waiting");
	update("thinking_start");
	now += 900;
	update("thinking_end");
	now += 499;
	update("start");
	expectLabel("Thinking");
	now++;
	update("start");
	expectLabel("Waiting");
	update("thinking_start");
	expectLabel("Thinking");
	update("thinking_end");
	now += 50;
	update("text_delta", "a");
	now += 749;
	update("text_delta", "b");
	expectLabel("Thinking");
	now++;
	update("text_delta", "c");
	expectLabel("Responding");
	update("thinking_delta", "a");
	expectLabel("Thinking");
	now += 900;
	update("thinking_end");
	now += 499;
	update("text_delta", "a");
	expectLabel("Thinking");
	now += 299;
	update("text_delta", "b");
	expectLabel("Thinking");
	now++;
	update("text_delta", "c");
	expectLabel("Responding");
	emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
	expectLabel("Responding");
	emit("agent_settled");
	assert(
		"settlement clears the model label",
		!workingMessages.at(-1),
		String(workingMessages.at(-1)),
	);
	emit("session_shutdown");
}
// Drive both status surfaces through a silent provider wait and two sequential commands.
{
	const foreground = createHarness();
	const { context, workingMessages } = createContext("tui");
	const emit = (name: string, data: unknown = {}) =>
		foreground.emit(name, { type: name, ...(data as object) }, context);
	let inline: InlineActivity | undefined;
	foreground.handlers.set(INLINE_ACTIVITY_EVENT, (view) => {
		inline = view;
	});
	const working = () => workingMessages.at(-1) ?? "";
	const tree = () => inline?.render(100, theme as any).join("\n") ?? "";
	const first = {
		type: "toolCall",
		id: "integration",
		name: "bash",
		arguments: { command: "npm run test:e2e", label: "Running integration tests" },
	};
	const second = {
		type: "toolCall",
		id: "report",
		name: "bash",
		arguments: { command: "echo report", label: "Printing report" },
	};
	const events = [first, second].map((call) => ({
		toolCallId: call.id,
		toolName: call.name,
		args: call.arguments,
	}));
	emit("session_start");
	emit("agent_start");
	emit("turn_start");
	now += 18_000;
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert(
		"a silent provider wait updates the fixed line without an assistant delta",
		working().startsWith("Waiting… (18s ·"),
		working(),
	);
	emit("message_update", {
		message: { role: "assistant", content: [] },
		assistantMessageEvent: { type: "thinking_start" },
	});
	assert(
		"thinking starts just before tool preflight",
		working().startsWith("Thinking…"),
		working(),
	);
	emit("message_end", {
		message: { role: "assistant", stopReason: "toolUse", content: [first, second] },
	});
	emit("tool_execution_start", events[0]);
	assert(
		"preflight does not claim either command is running",
		working().startsWith("Waiting…") &&
			tree().includes("Queued 2 shell commands") &&
			tree().includes("$ echo report"),
		`${working()}\n${tree()}`,
	);
	context.ui.setToolsExpanded(true);
	emit("tool_execution_update", { ...events[0], partialResult: { content: [] } });
	assert(
		"the first running command takes priority over a queued preview even within the hold window",
		tree().includes("$ npm run test:e2e") &&
			!tree().includes("$ echo report") &&
			tree().includes("Running 1 shell command, queued 1 shell command") &&
			tree().includes("Running integration tests") &&
			working().startsWith("Waiting…"),
		`${working()}\n${tree()}`,
	);
	now += 24_000;
	emit("tool_execution_update", {
		...events[0],
		partialResult: { content: [{ type: "text", text: "PRIVATE_TEST_LOG" }] },
	});
	now += 18_000;
	await new Promise((resolve) => setTimeout(resolve, 1_100));
	assert(
		"a long-running command keeps its elapsed timer without reporting output",
		tree().includes("42s") &&
			working().startsWith("Waiting… (1m 0s") &&
			!workingMessages.some((message) => message?.includes("PRIVATE_TEST_LOG")),
		working(),
	);
	emit("tool_execution_end", { ...events[0], isError: false, result: {} });
	emit("tool_execution_start", events[1]);
	emit("tool_execution_update", { ...events[1], partialResult: { content: [] } });
	assert(
		"the next command changes only the inline label",
		working().startsWith("Waiting… (1m 0s") &&
			tree().includes("Printing report") &&
			tree().includes("$ echo report"),
		`${working()}\n${tree()}`,
	);
	emit("tool_execution_end", { ...events[1], isError: false, result: {} });
	emit("turn_start");
	assert(
		"after tools, the default label returns immediately",
		working().startsWith("Waiting… (<0.1s · 1m 0s total"),
		working(),
	);
	const lint = { toolCallId: "lint", toolName: "bash", args: { command: "npm run lint" } };
	const content = [
		{ type: "text", text: "The tests passed. I’ll check lint now." },
		{ type: "toolCall", id: "phase", name: "announce_step", arguments: { step: "Checking lint" } },
		{ type: "toolCall", id: lint.toolCallId, name: lint.toolName, arguments: lint.args },
	];
	emit("message_start", { message: { role: "assistant", content } });
	assert(
		"buffered commentary and its tools open a new tree in the same response",
		inline?.toolCallId === "lint" &&
			tree().includes("Preparing shell command") &&
			!tree().includes("echo report"),
		tree(),
	);
	emit("message_end", { message: { role: "assistant", content, stopReason: "toolUse" } });
	await foreground.tools[0].execute("phase", { step: "Checking lint" });
	emit("tool_execution_start", lint);
	emit("tool_execution_update", { ...lint, partialResult: { content: [] } });
	assert(
		"the intent stays off the tree even without a command label",
		working().startsWith("Checking lint… (<0.1s · 1m 0s total") &&
			tree().includes("Running shell command") &&
			!tree().includes("Checking lint") &&
			!foreground.appended.length,
		working(),
	);
	const read = { toolCallId: "config", toolName: "read", args: { path: "eslint.config.js" } };
	emit("tool_execution_start", read);
	assert(
		"concurrent tools share the phase on the fixed line, not in the tree",
		working().startsWith("Checking lint…") &&
			tree().includes("eslint.config.js") &&
			!tree().includes("Checking lint"),
		`${working()}\n${tree()}`,
	);
	emit("tool_execution_end", { ...read, isError: false, result: {} });
	emit("tool_execution_end", { ...lint, isError: false, result: {} });
	emit("turn_start");
	emit("message_start", { message: { role: "assistant", content: [] } });
	const output = (type: string, stopReason = "pending") =>
		emit("message_update", {
			message: { role: "assistant", stopReason, content: [{ type: "text", text: "Update" }] },
			assistantMessageEvent: { type, delta: "Update" },
		});
	output("thinking_start");
	now += 1000;
	output("text_delta");
	now += 1000;
	output("text_delta");
	await foreground.tools[0].execute("repeat", { step: "Checking lint" });
	assert(
		"intent spans model turns, commentary, and repeated announcements",
		working().startsWith("Checking lint… (2s"),
		working(),
	);
	output("text_delta", "stop");
	now += 300;
	output("text_delta", "stop");
	assert(
		"only a streamed final answer replaces intent",
		working().startsWith("Responding…"),
		working(),
	);
	emit("agent_settled");
	assert(
		"settlement clears the fixed status and tool preview",
		!working() && !tree(),
		`${working()}\n${tree()}`,
	);
	emit("session_shutdown");
}
// Exercise actual Pi tool rows through both extension entry points.
{
	const panel = createHarness();
	const { context, workingMessages } = createContext("tui");
	let resolveQuiet!: ToolRendererResolver;
	const startup: Handler[] = [];
	minimalMode({
		registerToolRenderer: (resolver: ToolRendererResolver) => {
			resolveQuiet = resolver;
		},
		registerTool() {},
		events: {
			on(name: string, handler: Handler) {
				panel.handlers.set(name, handler);
				return () => panel.handlers.delete(name);
			},
		},
		on(name: string, handler: Handler) {
			if (name === "session_start") startup.push(handler);
		},
	} as any);
	Object.assign(context.ui, { setHiddenThinkingLabel() {} });
	for (const handler of startup) handler({}, context);
	const mount = (id: string, name: string) =>
		new ToolExecutionComponent(
			name,
			id,
			{},
			{},
			resolveQuiet(name, () => undefined),
			{ requestRender() {} } as any,
			process.cwd(),
		);
	let slot = mount("a", "read");
	let widget: Component | undefined;
	let statusVisible = true;
	Object.assign(context.ui, {
		setWorkingVisible: (visible: boolean) => {
			statusVisible = visible;
		},
		setWidget: (_key: string, mount?: (ui: unknown, theme: unknown) => Component) => {
			widget = mount?.({ requestRender() {} }, context.ui.theme);
		},
	});
	const emit = (event: string, data: unknown = {}) => panel.emit(event, data, context);
	const preflight = (toolCallId: string, toolName: string, args: Record<string, unknown>) =>
		emit("tool_execution_start", { toolCallId, toolName, args });
	const bashOutput = (toolCallId: string, output?: string) =>
		emit("tool_execution_update", {
			toolCallId,
			toolName: "bash",
			partialResult: { content: output === undefined ? [] : [{ type: "text", text: output }] },
		});
	const start = (toolCallId: string, toolName: string, args: Record<string, unknown>) => {
		preflight(toolCallId, toolName, args);
		if (toolName === "bash") bashOutput(toolCallId);
	};
	const finish = (toolCallId: string, toolName: string, isError = false, details?: unknown) =>
		emit("tool_execution_end", { toolCallId, toolName, isError, result: { details } });
	const rows = (width = 80) =>
		[...slot.render(width).slice(1), ...(widget?.render(width) ?? [])].map(
			stripVTControlCharacters,
		);
	const text = () => rows().join("\n").replace(/ +/g, " ");
	emit("session_start");
	emit("agent_start");
	const stream = (id: string, name: string, args: unknown) =>
		emit("message_update", {
			message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0 },
		});
	stream("label", "announce_step", { step: "Checking auth" });
	stream("a", "read", { path: "src/auth.ts" });
	assert(
		"a streamed call appears inside the transcript above Pi's independent status",
		statusVisible &&
			!widget &&
			workingMessages.at(-1) === "Waiting… (<0.1s · ↓ 0 tokens · ↑ 0 tokens · medium effort)" &&
			rows().length === 2 &&
			rows()[0]?.includes("● Reading file… · <0.1s") &&
			rows()[1]?.indexOf("╰─") === rows()[0]?.indexOf("●"),
		text(),
	);
	assert("the file path sits below the operation", text().includes("╰─ Read src/auth.ts"), text());
	start("a", "read", { path: "src/auth.ts" });
	assert(
		"a partial announcement and an active file never replace the fixed label",
		workingMessages.at(-1)?.startsWith("Waiting…") === true && text().includes("● Reading file…"),
		text(),
	);
	finish("a", "read");
	slot.updateResult({ content: [{ type: "text", text: "private file" }], isError: false });
	slot.setExpanded(true);
	assert(
		"Ctrl+O reveals the result instead of a second tree",
		slot.render(80).join("").includes("private file") && !text().includes("●"),
		text(),
	);
	slot.setExpanded(false);
	start("b", "read", { path: "src/auth.ts" });
	finish("b", "read");
	start("c", "edit", { path: "src/auth.ts" });
	finish("c", "edit", false, { diff: "-1 old\n+1 new\n+2 added" });
	stream("d", "bash", {
		command: "python3 -c sensitive",
		label: "Fix live file and response timing",
	});
	assert(
		"streaming shows the Bash preparation row without partial arguments",
		text().includes("╰─ Bash Writing command…") && !text().includes("sensitive"),
		text(),
	);
	emit("message_update", {
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "d",
					name: "bash",
					arguments: { command: "npm run typecheck", label: "Type check" },
				},
			],
		},
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 0 },
	});
	assert(
		"complete commands appear before execution and take priority over the label",
		text().includes("╰─ Bash $ npm run typecheck") &&
			rows(36).at(-1)?.includes("npm run typecheck") === true,
		text(),
	);
	start("d", "bash", { command: "npm run typecheck", label: "Type check" });
	assert(
		"compact shell preview retains the short action list",
		rows().length === 4 &&
			text().includes("Type check") &&
			text().includes("╰─ Bash $ npm run typecheck"),
		text(),
	);
	start("e", "bash", {
		command: "npm test -- auth.test.ts " + "界".repeat(80),
		label: "\x1b[31mRunning\ntests",
	});
	assert(
		"one child wraps the latest parallel command, clipped after five lines",
		rows().length === 7 &&
			rows()
				.slice(0, 2)
				.map((line) => line.trim())
				.join(" ")
				.includes("running 2 shell commands · Running tests") &&
			text().includes("╰─ Bash $ npm test") &&
			!text().includes("typecheck") &&
			rows(64).at(-1)?.endsWith("界") === true &&
			rows(25).at(-1)?.endsWith("…") === true &&
			[1, 9, 25, 44, 64, 80].every((w) => rows(w).every((line) => visibleWidth(line) <= w)),
		text(),
	);
	finish("e", "bash", true);
	assert(
		"an out-of-order failure returns to the remaining command",
		rows().length === 4 &&
			text().includes("Reading 2 files") &&
			text().includes("src/auth.ts") &&
			text().includes("+2 −1") &&
			text().includes("╰─ Bash $ npm run typecheck · 1 failed"),
		text(),
	);
	finish("d", "bash");
	assert(
		"a mixed batch counts calls, not deltas, and shows failures without a status icon",
		text().includes("╰─ Bash Ran 2 commands · 1 failed") && !text().includes("npm"),
		text(),
	);
	start("f", "bash", {
		command: "curl -H 'Authorization: Bearer do-not-show' https://example.org",
	});
	assert(
		"credentials are withheld and a sequential call replaces the batch summary",
		rows().length === 3 &&
			!text().includes("[command hidden]") &&
			!text().includes("do-not-show") &&
			rows().at(-1)?.includes("╰─  Edit   src/auth.ts") === true,
		text(),
	);
	finish("f", "bash");
	assert(
		"sequential commands share the count",
		text().includes("Ran 3 commands · 1 failed"),
		text(),
	);
	start("r", "read", { path: "a.ts" });
	finish("r", "read");
	start("f2", "bash", { command: "git status" });
	finish("f2", "bash");
	assert(
		"a non-shell operation splits batches; a single command keeps its preview",
		text().includes("$ git status") && text().includes("Ran 3 commands"),
		text(),
	);
	start("f3", "bash", { command: "git diff" });
	finish("f3", "bash");
	assert(
		"successful batch has one compact summary",
		text().includes("╰─ Bash Ran 2 commands") && !text().includes("git diff"),
		text(),
	);
	start("g", "job", { label: "Build" });
	finish("g", "job");
	assert("launch is not completion", !text().includes("Build"), text());
	const failedJob = { jobId: "job-1", label: "Build", status: "failed", durationMs: 8100 };
	emit(JOB_FINISHED_EVENT, failedJob);
	assert(
		"completion joins the foreground tree before result retrieval",
		text().includes("Build · failed · 8.1s") && !widget,
		text(),
	);
	emit(JOB_FINISHED_EVENT, failedJob);
	start("h", "job_result", {});
	finish("h", "job_result", false, { snapshot: failedJob });
	assert(
		"retrieval does not append or repeat a completion",
		text().split("Build").length === 2 &&
			!panel.appended.some((x) => x.type === JOB_OUTCOME_ENTRY_TYPE),
		text(),
	);
	start("write-1", "write", { path: "tests/one.ts", content: "a\nb\n" });
	finish("write-1", "write");
	start("edit-2", "edit", { path: "src/two.ts" });
	finish("edit-2", "edit", true, { diff: "+1 not applied" });
	assert(
		"recent writes and edits stay separate and failed edits show no counts",
		text().includes("tests/one.ts +2") &&
			text().includes("Failed: src/two.ts") &&
			!text().includes("+1"),
		text(),
	);
	for (let n = 0; n < 6; n++) start(`extra-${n}`, "external_tool", { label: `Checking ${n}` });
	assert(
		"active labels have priority with overflow and width limits",
		rows().filter((line) => line.match(/[├╰]─/)).length === 4 &&
			text().includes("+ 3 more running") &&
			text().includes("Checking 5") &&
			rows(9).every((row) => visibleWidth(row) <= 9),
		text(),
	);
	emit("ui_prompt_start");
	assert("activity yields to prompts", !widget && !rows().length, text());
	emit("ui_prompt_end");
	assert(
		"activity returns after the prompt",
		rows().filter((line) => line.match(/[├╰]─/)).length === 4,
		text(),
	);
	emit("agent_settled");
	assert(
		"settling removes even unfinished actions",
		statusVisible && !widget && !slot.render(80).length,
		text(),
	);
	emit(JOB_FINISHED_EVENT, {
		jobId: "job-2",
		label: "Type checking",
		status: "completed",
		durationMs: 4200,
	});
	assert(
		"idle completion borrows one temporary tree",
		rows().length === 2 && text().includes("Type checking · 4.2s"),
		text(),
	);
	emit("agent_start");
	slot = mount("wake", "bash");
	start("wake", "bash", { label: "Checking the package", command: "npm test" });
	assert(
		"wake moves the same tree into the foreground",
		!widget && text().includes("Type checking · 4.2s") && text().includes("$ npm test"),
		text(),
	);
	finish("wake", "bash");
	emit("agent_settled");
	emit("agent_start");
	slot = mount("setup", "bash");
	start("setup", "bash", { label: "Preparing a checkout", command: "git clone demo" });
	finish("setup", "bash");
	emit(JOB_ACTIVITY_EVENT, { ids: ["build", "stress"] });
	assert("background launches retire the stale command", !rows().length, text());
	emit(JOB_FINISHED_EVENT, {
		...failedJob,
		jobId: "build",
		label: "Published build",
		durationMs: 300,
	});
	emit(JOB_FINISHED_EVENT, {
		jobId: "stress",
		label: "Stress test",
		durationMs: 900,
		status: "completed",
	});
	emit(JOB_ACTIVITY_EVENT, { ids: [] });
	assert(
		"one summary replaces the stale command and standalone job entries",
		text().trim() ===
			"● Ran 1 shell command, finished 2 background jobs\n ├─ Job Published build · failed · 0.3s\n ╰─ Job Stress test · 0.9s" &&
			!panel.appended.some((x) => x.type === JOB_OUTCOME_ENTRY_TYPE),
		text(),
	);
	emit("message_update", {
		message: { role: "assistant", content: [] },
		assistantMessageEvent: { type: "text_start", contentIndex: 0 },
	});
	assert("the first response frame clears both outcomes without a receipt", !rows().length, text());
	emit("agent_settled");
	emit("agent_start");
	slot = mount("new", "grep");
	start("new", "grep", {});
	finish("new", "grep");
	assert(
		"next run has no stale actions",
		rows().length === 2 && text().includes("Project"),
		text(),
	);
	const prior = slot;
	emit("message_start", { message: { role: "user", content: "steering" } });
	slot = mount("w", "write");
	stream("w", "write", { path: "src/new.ts", content: "private" });
	stream("w", "write", { path: "src/new.ts", content: "private data" });
	assert(
		"delivered steering owns a new tree before execution, without content or duplicates",
		prior.render(80).length === 0 &&
			rows().length === 2 &&
			text().includes("● Writing file") &&
			!text().includes("private"),
		text(),
	);
	start("w", "write", { path: "src/new.ts", content: "abc" });
	assert(
		"already drawn filenames add no execution delay",
		emit("tool_call", { toolCallId: "w", toolName: "write" }) === undefined,
		text(),
	);
	finish("w", "write");
	assert(
		"the same row transitions to written",
		rows().length === 2 && text().includes("src/new.ts +1"),
		text(),
	);
	const answer = (value: string) =>
		emit("message_update", {
			message: { role: "assistant", content: [{ type: "text", text: value }] },
			assistantMessageEvent: { type: value ? "text_delta" : "text_start", contentIndex: 0 },
		});
	const beforeText = panel.appended.length;
	answer("");
	assert(
		"tree collapses before the first answer character without writing a premature receipt",
		!rows().length && panel.appended.length === beforeText,
		text(),
	);
	answer("I’ll check one more thing.");
	const oldSlot = slot;
	slot = mount("buffered", "edit");
	start("buffered", "edit", { path: "src/fast.ts" });
	const frame = emit("tool_call", { toolCallId: "buffered", toolName: "edit" });
	assert(
		"a buffered edit gets a frame in its own slot after commentary",
		frame instanceof Promise &&
			oldSlot.render(80).length === 0 &&
			text().includes("● Editing file"),
		text(),
	);
	await frame;
	finish("buffered", "edit");
	emit("message_update", {
		message: {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "edit-next", name: "edit", arguments: { path: "two.ts" } },
				{ type: "toolCall", id: "write-next", name: "write", arguments: { path: "three.ts" } },
			],
		},
		assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1 },
	});
	assert(
		"coalesced file calls both appear before execution",
		text().includes("├─ Edit two.ts") && text().includes("╰─ Write three.ts"),
		text(),
	);
	for (const [id, name] of [
		["edit-next", "edit"],
		["write-next", "write"],
	]) {
		start(id, name, { path: id });
		finish(id, name);
	}
	emit(JOB_ACTIVITY_EVENT, { ids: ["first", "second"] });
	now += 2500;
	answer("The answer");
	const streamingRows = rows();
	now += 65000;
	answer("The answer is ready.");
	assert(
		"no temporary receipt during response generation",
		!streamingRows.length && !rows().length && panel.appended.length === beforeText,
		text(),
	);
	const done = { message: { role: "assistant", stopReason: "stop", usage: { output: 5 } } };
	emit("message_end", done);
	assert(
		"no receipt before the answer is persisted",
		panel.appended.length === beforeText,
		JSON.stringify(panel.appended),
	);
	emit("turn_end", done);
	assert(
		"one footer includes streaming time and active jobs after the answer",
		!slot.render(80).length &&
			panel.appended.at(-1)?.data.toolCount === 4 &&
			panel.appended.length === beforeText + 1 &&
			panel.renderers
				.get(ACTIVITY_ENTRY_TYPE)?.(
					{ data: panel.appended.at(-1)?.data, timestamp: new Date(now).toISOString() },
					{},
					theme,
				)
				.render(80)
				.join("")
				.trim()
				.match(/^✻ Worked for 1m 7s .*2 jobs running$/) !== null,
		text(),
	);
	const receipt = panel.renderers.get(ACTIVITY_ENTRY_TYPE)?.(
		{ data: panel.appended.at(-1)?.data },
		{},
		theme,
	);
	emit(JOB_ACTIVITY_EVENT, { ids: ["first", "unrelated"] });
	assert(
		"receipt only counts its own remaining jobs",
		receipt.render(90).join("").includes("1 job running"),
		receipt.render(90).join(""),
	);
	emit(JOB_ACTIVITY_EVENT, { ids: [] });
	assert(
		"receipt drops the suffix after completion",
		!receipt.render(90).join("").includes("running"),
		receipt.render(90).join(""),
	);
	const beforeFollowup = panel.appended.length;
	emit("message_start", { message: { role: "user", content: "follow-up" } });
	emit("message_end", done);
	emit("turn_end", done);
	assert(
		"text-only queued follow-ups do not inherit the prior tool count",
		panel.appended.length === beforeFollowup,
		JSON.stringify(panel.appended),
	);
	emit("agent_settled");
	emit("agent_start");
	emit("before_provider_request");
	const streamModel = (type: string, delta = "") =>
		emit("message_update", {
			message: { role: "assistant", content: [], usage: { input: 0, output: 0 } },
			assistantMessageEvent: { type, delta },
		});
	const phase = () => workingMessages.at(-1) ?? "";
	streamModel("thinking_start");
	assert("thinking starts before tokens arrive", phase().startsWith("Thinking…"), phase());
	now += 12000;
	streamModel("thinking_delta", "a".repeat(1208));
	assert(
		"bottom flower shows run duration, estimated input and output, and effort",
		phase() === "Thinking… (12s · ↓ 302 tokens · ↑ 5k tokens · medium effort)",
		phase(),
	);
	streamModel("thinking_end");
	assert("a short gap retains thinking", phase().startsWith("Thinking…"), phase());
	streamModel("text_delta", "OK");
	assert("brief text does not flash Responding", phase().startsWith("Thinking…"), phase());
	const usage = { input: 500, cacheRead: 3400, cacheWrite: 100, output: 298 };
	for (let i = 0; i < 2; i++)
		emit("message_update", { message: { role: "assistant", content: [], usage } });
	emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage } });
	assert(
		"final usage replaces estimates and repeated snapshots count only once",
		workingMessages.at(-1) === "Waiting… (12s · ↓ 298 tokens · ↑ 4k tokens · medium effort)",
		JSON.stringify(workingMessages.at(-1)),
	);
	slot = mount("test-command", "bash");
	start("test-command", "bash", {
		label: "Running authentication tests",
		command: "npm test -- auth.test.ts",
	});
	const bright = slot.render(80)[1];
	now += 200;
	const narrow = rows(24);
	assert(
		"subsecond previews wrap the entire heading without dropping words",
		narrow
			.slice(0, -1)
			.map((line) => line.trim())
			.join(" ")
			.includes("Running authentication tests… · 0.2s") &&
			narrow.every((line) => visibleWidth(line) <= 24),
		JSON.stringify(narrow),
	);
	now += 300;
	const dim = slot.render(80)[1];
	now += 1500;
	assert(
		"the inline tree pairs the operation label with its command",
		bright !== dim &&
			slot.render(80)[1] !== dim &&
			workingMessages.at(-1)?.startsWith("Waiting…") === true &&
			text().trim() === "● Running authentication tests… · 2s\n ╰─ Bash $ npm test -- auth.test.ts",
		JSON.stringify({ bright, dim, rows: rows() }),
	);
	emit("ui_prompt_start");
	now += 5000;
	emit("ui_prompt_end");
	assert("batch timer excludes blocking prompts", rows()[0]?.includes("· 2s") === true, text());
	finish("test-command", "bash");
	assert(
		"the completed tree never takes over the fixed activity label",
		text().includes("● Ran shell command · 2s") &&
			!text().includes("Running authentication tests") &&
			!workingMessages.at(-1)?.includes("Running authentication tests"),
		JSON.stringify({ tree: text(), status: workingMessages.at(-1) }),
	);
	const quiet = slot.render(80)[1];
	now += 1500;
	assert(
		"completed batches freeze their pulse and elapsed time",
		slot.render(80)[1] === quiet,
		text(),
	);
	emit("before_provider_request");
	assert(
		"later calls add input without resetting received tokens",
		workingMessages.at(-1)?.includes("↓ 298 tokens · ↑ 9k tokens") === true,
		JSON.stringify(workingMessages.at(-1)),
	);
	emit("message_end", {
		message: { role: "assistant", stopReason: "toolUse", usage: { input: 4994000, output: 10702 } },
	});
	assert(
		"the sticky line rounds 4998k up to 5M",
		workingMessages.at(-1)?.includes("↓ 11k tokens · ↑ 5M tokens") === true,
		JSON.stringify(workingMessages.at(-1)),
	);
	for (const [tokens, expected] of [
		[999499, "999k"],
		[999500, "1M"],
		[1200000, "1.2M"],
	] as const) {
		const line = formatSlice(WORKING_PHASE, 1000, tokens);
		assert(
			"token counters roll over without showing 1000k",
			line.includes(`↓ ${expected} tokens`),
			line,
		);
	}
	emit("message_start", { message: { role: "assistant" } });
	start("scratch", "edit", { path: "scratchpad.md" });
	start("one", "bash", { command: "sleep 1" });
	start("two", "bash", { command: "sleep 5 && cat scratchpad.md" });
	finish("scratch", "edit", false, { diff: "-1 old\n+1 new\n+2 more" });
	assert(
		"the next batch starts at zero with real diff totals and one command child",
		rows()[0]?.trim() === "● Making 1 edit +2 −1, running 2 shell commands… · <0.1s" &&
			rows().length === 3 &&
			rows()[0]?.startsWith(" ●") &&
			rows()[1]?.startsWith(" ├─  Edit   scratchpad.md +2 −1") === true &&
			rows()[2]?.startsWith(" ╰─  Bash   $ sleep 5 && cat scratchpad.md") === true,
		text(),
	);
	finish("one", "bash");
	finish("two", "bash");
	emit("message_start", { message: { role: "assistant" } });
	start("unlabelled", "bash", { command: "echo ready" });
	assert(
		"unlabelled commands use a generic heading",
		text().includes("● Running shell command… · <0.1s") && text().includes("╰─ Bash $ echo ready"),
		text(),
	);
	finish("unlabelled", "bash");
	now += 1000;
	const nextShell = (id: string) => {
		emit("message_start", { message: { role: "assistant" } });
		preflight(id, "bash", { label: `Checking ${id}`, command: `echo ${id}` });
	};
	nextShell("apple");
	bashOutput("apple");
	assert(
		"first label and command appear immediately",
		workingMessages.at(-1)?.startsWith("Waiting…") === true &&
			text().includes("Checking apple…") &&
			text().includes("$ echo apple"),
		text(),
	);
	finish("apple", "bash");
	now += 200;
	nextShell("banana");
	assert(
		"a coalesced command never waits for a frame",
		emit("tool_call", { toolCallId: "banana", toolName: "bash" }) === undefined &&
			text().includes("Ran shell command") &&
			!text().includes("banana"),
		text(),
	);
	bashOutput("banana");
	finish("banana", "bash");
	now += 799;
	nextShell("cherry");
	assert(
		"the first command stays paired with its heading through 999ms",
		text().includes("Ran shell command") &&
			text().includes("$ echo apple") &&
			!text().includes("cherry"),
		text(),
	);
	now++;
	assert(
		"at one second the newest command replaces both without replay",
		text().includes("Checking cherry · queued") &&
			text().includes("$ echo cherry") &&
			!text().includes("banana"),
		text(),
	);
	bashOutput("cherry");
	finish("cherry", "bash");
	nextShell("date");
	bashOutput("date");
	finish("date", "bash");
	assert(
		"successful grouped commands only show the heading",
		rows().length === 1 && text().includes("Ran 7 shell commands"),
		text(),
	);
	emit("message_update", {
		message: { role: "assistant", content: [] },
		assistantMessageEvent: { type: "text_start", contentIndex: 0 },
	});
	assert("response start bypasses the hold", !rows().length, text());
	// Drive Pi's actual message handler and differential terminal renderer. Do not
	// manually mount or render a tool component: Pi chooses the slot and frame.
	let output = "";
	const screen = new TuiMainScreen({
		columns: 100,
		rows: 24,
		hideCursor() {},
		write(data: string) {
			output += stripVTControlCharacters(data);
		},
	} as Terminal);
	const host = {
		handleEvent: (InteractiveMode.prototype as any).handleEvent,
		addCustomEntryToChat: (InteractiveMode.prototype as any).addCustomEntryToChat,
		session: { extensionRunner: { getEntryRenderer: (name: string) => panel.renderers.get(name) } },
		getMarkdownThemeWithSettings: getMarkdownTheme,
		getMarkdownTransformers: () => [],
		maybeShowThinkingDropNotice() {},
		maybeShowCacheMissNotice() {},
		entriesRenderedByBoundaryCompaction: new Set(),
		isInitialized: true,
		footer: { invalidate() {} },
		programStatus: { handleEvent() {} },
		ui: screen,
		chatContainer: screen,
		pendingTools: new Map(),
		streamingComponent: { updateContent() {} },
		settingsManager: { getShowImages: () => false, getImageWidthCells: () => 80 },
		sessionManager: { getCwd: () => process.cwd() },
		toolOutputExpanded: false,
		getRegisteredToolDefinition: (name: string) => resolveQuiet(name, () => undefined),
	};
	const dispatch = async (type: string, data: object) => {
		const event = { type, ...data };
		emit(type, event);
		await host.handleEvent(event);
	};
	const calls: { type: string; id: string; name: string; arguments: Record<string, unknown> }[] = [
		{ type: "toolCall", id: "scan", name: "read", arguments: { path: "src/input.ts" } },
		{ type: "toolCall", id: "patch", name: "edit", arguments: {} },
	];
	const update = (type: string) =>
		dispatch("message_update", {
			message: { role: "assistant", content: calls },
			assistantMessageEvent: { type, contentIndex: 1 },
		});
	await update("toolcall_start");
	screen.renderNow();
	assert(
		"Pi paints every coalesced call before arguments finish",
		output.includes("src/input.ts") && output.includes("Preparing edit"),
		output,
	);
	output = "";
	now += 2500;
	calls[1].arguments = { path: "src/output.ts", edits: [{ newText: "private" }] };
	await update("toolcall_delta");
	screen.renderNow();
	assert(
		"Pi updates the first slot during argument generation",
		output.includes("src/output.ts") &&
			output.includes("2s") &&
			!output.includes("private") &&
			host.pendingTools.size === 2,
		output,
	);
	for (const call of calls) {
		const event = { toolName: call.name, toolCallId: call.id, args: call.arguments };
		await dispatch("tool_execution_start", event);
		assert(
			"painted previews do not delay execution",
			emit("tool_call", event) === undefined,
			output,
		);
		await dispatch("tool_execution_end", { ...event, result: { content: [] }, isError: false });
	}
	screen.renderNow();
	assert(
		"Pi completes the same batch including preparation time",
		output.includes("src/output.ts") && output.includes("made 1 edit") && output.includes("2s"),
		output,
	);
	// A provider can also send all arguments at message_end without any deltas.
	emit("message_start", { message: { role: "assistant", content: [] } });
	const edits = ["one.ts", "two.ts", "three.ts", "four.ts"].map((path) => ({
		type: "toolCall",
		name: "edit",
		id: `edit-${path}`,
		arguments: { path },
	}));
	emit("message_end", {
		type: "message_end",
		message: { role: "assistant", stopReason: "toolUse", content: edits },
	});
	output = "";
	for (const [index, edit] of edits.entries()) {
		const event = { toolCallId: edit.id, toolName: edit.name, args: edit.arguments };
		await dispatch("tool_execution_start", event);
		await emit("tool_call", event);
		if (!index) {
			assert(
				"the entire buffered edit batch arrives before the first edit runs",
				output.includes("Making 4 edits") &&
					edits.every((e) => output.includes(e.arguments.path)) &&
					!output.includes("+2 −1"),
				output,
			);
			output = "";
		}
		await dispatch("tool_execution_end", {
			...event,
			result: { content: [], details: { diff: "-1 old\n+1 new\n+2 extra" } },
			isError: false,
		});
	}
	screen.renderNow();
	assert(
		"the four edits show individual counts and a batch total in Pi",
		output.includes("Made 4 edits +8 −4") &&
			edits.every((e) => output.includes(`${e.arguments.path} +2 −1`)),
		output,
	);
	const expandedRead = {
		toolCallId: "expanded-read",
		toolName: "read",
		args: { path: "expanded.ts" },
	};
	emit("message_start", { message: { role: "assistant", content: [] } });
	host.toolOutputExpanded = true;
	context.ui.setToolsExpanded(true);
	await dispatch("tool_execution_start", expandedRead);
	assert(
		"expanded tools do not wait for an inline frame they cannot paint",
		emit("tool_call", expandedRead) === undefined,
		output,
	);
	await dispatch("tool_execution_end", {
		...expandedRead,
		result: { content: [] },
		isError: false,
	});
	host.toolOutputExpanded = false;
	context.ui.setToolsExpanded(false);
	for (const [toolName, args, expected] of [
		["read", { path: "file.ts" }, "Reading file"],
		["grep", { pattern: "FIXME" }, "FIXME"],
		["find", { pattern: "*.ts" }, "*.ts"],
		["ls", { path: "src/" }, "src/"],
		["lsp", { action: "references", path: "src/a.ts" }, "references src/a.ts"],
		["codex_web_search", { label: "Checking docs" }, "Checking docs"],
	] as const) {
		emit("message_start", { message: { role: "assistant", content: [] } });
		const event = { toolCallId: `fast-${toolName}`, toolName, args };
		output = "";
		await dispatch("tool_execution_start", event);
		// No renderNow: Pi's own scheduled frame must reach the terminal before execution.
		await emit("tool_call", event);
		assert(`buffered ${toolName} paints before execution`, output.includes(expected), output);
		await dispatch("tool_execution_end", { ...event, result: { content: [] }, isError: false });
	}
	screen.renderNow();
	// Pi persists the final message before turn_end appends the footer.
	const final = {
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: "The final answer." }],
	};
	await dispatch("message_start", { message: final });
	const count = panel.appended.length;
	emit("message_end", { message: final });
	await host.handleEvent({ type: "message_end", message: final });
	emit("turn_end", { message: final });
	const saved = panel.appended.at(-1)!;
	await host.handleEvent({
		type: "entry_appended",
		entry: {
			type: "custom",
			customType: saved.type,
			data: saved.data,
			timestamp: new Date(now).toISOString(),
		},
	});
	const transcript = stripVTControlCharacters(screen.render(100).join("\n"));
	assert(
		"Pi mounts one footer after the live answer",
		panel.appended.length === count + 1 &&
			transcript.split("✻ Worked for").length === 2 &&
			/The final answer\.[\s\S]*✻ Worked for [^\n]+ · done /.test(transcript),
		transcript,
	);
	emit("session_shutdown");
	emit(JOB_FINISHED_EVENT, failedJob);
	assert(
		"shutdown removes the activity section and listener",
		!widget && !panel.handlers.has(JOB_FINISHED_EVENT),
		text(),
	);
}

{
	const actions = new LiveActions(() => 0);
	const args = {
		action: "references",
		path: "pi/extensions/tests/compaction-model.test.ts",
		line: 13,
		column: 4,
	};
	actions.preview("ref", "lsp", args);
	const frame = () => actions.frame(96, theme as any);
	assert(
		"LSP streams the action and source position",
		frame().rows.join("").includes(`references ${args.path}:13:4`),
		JSON.stringify(frame()),
	);
	actions.start({ type: "tool_execution_start", toolName: "lsp", toolCallId: "ref", args });
	actions.finishJob({ jobId: "j", label: "Verify package", status: "failed", durationMs: 300 });
	assert(
		"LSP and jobs share one tree without double counting previews",
		frame().title.includes("1 LSP call") &&
			frame().rows.length === 2 &&
			frame().rows.join("").includes("Verify package"),
		JSON.stringify(frame()),
	);
}
{
	const web = new LiveActions(() => 0);
	const args = {
		label: "Comparing summarization studies",
		queries: ["one", "two", "three", "four"],
	};
	web.preview("web", "codex_web_search", args);
	const frame = () => web.frame(80, theme as any);
	assert(
		"web previews use the purpose and query count",
		frame().title === args.label && frame().rows.join("").includes("4 queries"),
		JSON.stringify(frame()),
	);
	web.start({
		type: "tool_execution_start",
		toolName: "codex_web_search",
		toolCallId: "web",
		args,
	});
	web.start({
		type: "tool_execution_start",
		toolName: "bash",
		toolCallId: "cmd",
		args: { command: "echo ready" },
	});
	assert(
		"mixed searches show one human label with no raw tool or query",
		frame().title.includes("1 web search") &&
			frame().rows[0].includes(`${args.label} · 4 queries`) &&
			!JSON.stringify(frame()).includes("codex_web_search"),
		JSON.stringify(frame()),
	);
	web.end({
		type: "tool_execution_end",
		toolName: "bash",
		toolCallId: "cmd",
		result: { content: [] },
		isError: false,
	});
	assert(
		"a finished shell call does not displace the active research label",
		frame().title === args.label && frame().rows[0].trim() === "├─  Web    4 queries",
		JSON.stringify(frame()),
	);
	const local = new LiveActions(() => 0);
	local.preview("local", "ollama_web_search", { query: "single" });
	assert(
		"Ollama search has a readable fallback",
		local.heading() === "Searching the web" &&
			local.render(80, theme as any)[0].includes("1 query"),
		local.heading(),
	);
}
for (const toolName of ["bash", "codex_web_search", "ollama_web_search"]) {
	const actions = new LiveActions(() => 0);
	const label = "Checking the latest browser compatibility information";
	actions.preview("long-label", toolName, { label });
	const heading = actions.heading();
	actions.end({
		type: "tool_execution_end",
		toolCallId: "long-label",
		toolName,
		isError: false,
		result: { content: [] },
	});
	assert(
		`${toolName} clips long progress labels for display`,
		heading === "Checking the latest browser compatibility…" &&
			visibleWidth(heading) <= 48 &&
			actions.heading() === heading,
		heading,
	);
}
{
	const bash = new LiveActions(() => 0);
	const label = "Verifying the production build";
	const command = "set -eo pipefail; npm run build && npm test";
	bash.preview("build", "bash", { label });
	assert("the heading is available before the command", bash.heading() === label, bash.heading());
	bash.preview("build", "bash", { command });
	const preview = () => bash.render(80, theme as any)[0];
	assert(
		"streamed shell setup keeps intent separate from command preparation",
		bash.heading() === label && preview() === " ╰─  Bash   Writing command…",
		preview(),
	);
	bash.start({
		type: "tool_execution_start",
		toolName: "bash",
		toolCallId: "build",
		args: { command, label },
	});
	assert(
		"the full command uses the terminal width",
		preview().endsWith(command) &&
			bash
				.render(32, theme as any)
				.map((line) => line.slice(12))
				.join("") === `$ ${command}`,
		preview(),
	);
	bash.end({
		type: "tool_execution_end",
		toolName: "bash",
		toolCallId: "build",
		result: { content: [] },
		isError: false,
	});
	assert(
		"a quick command retains its purpose after execution",
		bash.heading() === label,
		bash.heading(),
	);
	bash.beginMessage();
	bash.preview("next", "bash", { command: "set -e; curl --password HIDDEN_TEST example" });
	assert(
		"the phase fills in for late labels and sensitive partials are hidden",
		bash.heading("Checking service health") === "Checking service health" &&
			bash.frame(80, theme as any).rows.length === 0 &&
			bash.waitForFrame("next") === undefined,
		bash.heading(),
	);
}
{
	for (const isError of [false, true]) {
		const masked = new LiveActions(() => 0);
		masked.start({
			type: "tool_execution_start",
			toolName: "bash",
			toolCallId: "masked",
			args: { label: "Checking service health", command: "curl --password HIDDEN_TEST example" },
		});
		masked.end({
			type: "tool_execution_end",
			toolName: "bash",
			toolCallId: "masked",
			isError,
			result: { content: [] },
		});
		const frame = masked.frame(80, theme as any);
		assert(
			"masked commands keep only their heading and failure state",
			frame.rows.length === 0 &&
				frame.title === (isError ? "Failed: Checking service health" : "Checking service health"),
			JSON.stringify(frame),
		);
	}
}
{
	const tree = new LiveActions(() => 0);
	tree.preview("files", "find", { pattern: "*.ts" });
	tree.preview("folder", "ls", { path: "src/" });
	tree.preview("match", "grep", { pattern: "Plan" });
	tree.preview("search", "codex_web_search", { query: "test" });
	const lines = tree.render(80, theme as any);
	assert(
		"mixed searches keep distinct tool names and align their details",
		lines.join("\n") ===
			" ├─  Find   *.ts\n ├─  List   src/\n ├─  Grep   Plan\n ╰─  Web    1 query",
		lines.join("\n"),
	);
}
{
	const wrapped = new LiveActions(() => 0);
	const preview = (size: number) => {
		wrapped.preview(
			"long",
			"bash",
			{ label: "Testing boundaries", command: "x".repeat(size) },
			true,
		);
		return wrapped.render(132, theme as any);
	};
	const exact = preview(598);
	assert(
		"a command occupying all five lines is not clipped at 512 characters",
		exact.length === 5 && exact.map((line) => line.slice(12)).join("") === "$ " + "x".repeat(598),
		exact.join("\n"),
	);
	const overflow = preview(599);
	assert(
		"only the fifth line truncates",
		overflow.length === 5 &&
			overflow.every((line, i) => visibleWidth(line) === 132 && line.endsWith("…") === (i === 4)),
		overflow.join("\n"),
	);
	const mixed = new LiveActions(() => 0);
	const path = "dir/" + "界".repeat(35) + "/foo.ts";
	mixed.preview("path", "read", { path });
	mixed.preview("pattern", "grep", { pattern: "z".repeat(99) });
	const lines = mixed.render(32, theme as any);
	assert(
		"wide paths and search text wrap under connected branches",
		lines.length === 10 &&
			lines[0].startsWith(" ├─  Read   ") &&
			lines[1].startsWith(" │          ") &&
			lines
				.slice(0, 5)
				.map((line) => line.slice(12))
				.join("") === path &&
			lines[5].startsWith(" ╰─  Grep   ") &&
			lines
				.slice(5)
				.map((line) => line.slice(12))
				.join("") === "z".repeat(99),
		lines.join("\n"),
	);
}
{
	const tree = new LiveActions(() => 0);
	const colors: string[] = [];
	const mutedTheme = {
		fg: (color: string, line: string) => {
			colors.push(`${color}:${line.trim()}`);
			return line;
		},
	} as any;
	for (const id of ["ok", "bad", "live"]) {
		tree.start({
			type: "tool_execution_start",
			toolCallId: id,
			toolName: "edit",
			args: { path: `${id}.ts` },
		});
		if (id !== "live")
			tree.end({
				type: "tool_execution_end",
				toolName: "edit",
				toolCallId: id,
				isError: id === "bad",
				result: { content: [] },
			});
	}
	const lines = tree.render(80, mutedTheme);
	assert(
		"all child states mute the entire row including file paths",
		lines.join("\n") === " ├─  Edit   ok.ts\n ├─  Edit   Failed: bad.ts\n ╰─  Edit   live.ts" &&
			colors.join() === lines.map((line) => `muted:${line.trim()}`).join(),
		JSON.stringify({ lines, colors }),
	);
	colors.length = 0;
	const bash = new LiveActions(() => 0);
	bash.start({
		type: "tool_execution_start",
		toolCallId: "cmd",
		toolName: "bash",
		args: { command: "npm run typecheck" },
	});
	const wrapped = bash.render(24, mutedTheme);
	assert(
		"wrapped Bash commands stay muted across lines",
		wrapped.length > 1 && colors.join() === wrapped.map((line) => `muted:${line.trim()}`).join(),
		JSON.stringify({ wrapped, colors }),
	);
}
{
	let now = 0;
	const tree = new LiveActions(() => now);
	const subscriptions = getProcessAnimationDiagnostics().subscriptionCount;
	let paints = 0;
	const palette = {
		fg(name: string, text: string) {
			paints++;
			const gray = name === "dim" ? 244 : name === "muted" ? 246 : 255;
			return `\x1b[38;5;${gray}m${text}\x1b[39m`;
		},
	} as any;
	const render = (time: number, width = 80) => {
		now = time;
		return tree.render(width, palette);
	};
	const plain = (lines: string[]) => lines.map(stripVTControlCharacters).join("\n");
	const args = { command: "npm run check --workspace 界" };
	tree.preview("cmd", "bash", args, true);
	const queued = render(0);
	assert(
		"queued tools stay dim without animating",
		queued[0].includes(palette.fg("dim", "Bash   $ " + args.command)) &&
			render(800)[0] === queued[0],
		queued.join(),
	);
	tree.markBashRunning("cmd");
	const initial = render(800);
	assert(
		"quick calls skip shimmer even after a long queue",
		initial[0] === render(1000)[0],
		initial.join(),
	);
	const active = render(1100);
	const lastPaint = paints;
	const repeat = render(1199);
	assert(
		"repeat redraws reuse the active frame within a 100ms tick",
		paints === lastPaint && active[0] === repeat[0],
		repeat.join(),
	);
	const resized = render(1199, 26);
	assert(
		"resize invalidates the shimmer frame without shifting wrapped text",
		resized.length > 1 &&
			resized.every((line) => visibleWidth(line) <= 26) &&
			plain(resized) === plain(tree.render(26, theme as any)),
		plain(resized),
	);
	const next = render(1900);
	assert(
		"a 1.5-second sweep changes only color and leaves the branch muted",
		active[0] !== next[0] &&
			plain(active) === plain(initial) &&
			plain(next) === plain(initial) &&
			next[0].startsWith(palette.fg("muted", " ╰─  ")) &&
			next[0] === render(3400)[0],
		next.join(),
	);
	tree.end({
		type: "tool_execution_end",
		toolCallId: "cmd",
		toolName: "bash",
		isError: false,
		result: { content: [] },
	});
	const settled = render(3400);
	assert(
		"completed tools stop shimmering immediately without animation subscriptions",
		settled[0] === initial[0] &&
			render(4900)[0] === settled[0] &&
			getProcessAnimationDiagnostics().subscriptionCount === subscriptions,
		settled.join(),
	);
}
{
	const tree = new LiveActions(() => 0);
	const colors: string[] = [];
	const palette = {
		fg(color: string, text: string) {
			if (color !== "muted") colors.push(`${color}:${text}`);
			return text;
		},
	} as any;
	for (const [path, diff] of [
		["src/lib/界.ts", "+1 a\n+2 b\n-1 c"],
		["drop.ts", "-1 x"],
		["add.ts", "+1 y"],
		["empty.ts", ""],
	]) {
		const toolName = diff ? "edit" : "write";
		tree.start({
			type: "tool_execution_start",
			toolName,
			toolCallId: path,
			args: { path, content: "" },
		});
		tree.end({
			type: "tool_execution_end",
			toolName,
			toolCallId: path,
			isError: false,
			result: { content: [], details: { diff } },
		});
	}
	const wide = tree.render(31, palette);
	assert(
		"per-file counts fit exactly, use diff colors and omit zeros",
		wide.join("\n") ===
			" ├─  Edit   src/lib/界.ts +2 −1\n ├─  Edit   drop.ts −1\n ├─  Edit   add.ts +1\n ╰─  Write  empty.ts" &&
			colors.join() === "toolDiffAdded:+2,toolDiffRemoved:−1,toolDiffRemoved:−1,toolDiffAdded:+1",
		JSON.stringify({ wide, colors }),
	);
	const narrow = tree.render(30, palette);
	assert(
		"a count pair moves together when one column short",
		narrow[0] === " ├─  Edit   src/lib/界.ts" && narrow[1] === " │          +2 −1",
		narrow.join("\n"),
	);
	const compact = tree.render(14, palette);
	assert(
		"wrapping prefers directory boundaries and reflows on resize",
		compact.slice(0, 3).join("\n") === " ├─  src/lib/\n │   界.ts\n │   +2 −1" &&
			tree.render(31, palette).join() === wide.join(),
		compact.join("\n"),
	);
	for (let width = 1; width <= 32; width++) {
		const rows = tree.render(width, palette);
		if (width >= 5 && !rows.some((row) => row.endsWith("+2 −1")))
			throw new Error(`Missing counts at ${width}: ${rows}`);
		if (rows.some((row) => visibleWidth(row) > width))
			throw new Error(`Overflow at ${width}: ${rows}`);
	}
}
Date.now = realDateNow;
console.log("All announce-step activity tests passed.");
