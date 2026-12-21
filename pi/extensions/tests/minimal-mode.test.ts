import { validateToolArguments } from "@earendil-works/pi-ai";
import {
	InteractiveMode,
	createEventBus,
	createGrepTool,
	initTheme,
	ToolExecutionComponent,
	type ToolRendererResolver,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";
import {
	KeybindingsManager,
	getKeybindings,
	setKeybindings,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { INLINE_ACTIVITY_EVENT } from "../lib/live-actions.ts";
import { formatSummaryOutput, resolveRipgrepPath, runGrepSummary } from "../lib/grep-summary.ts";
import { registerCompactionModel } from "../lib/compaction-model.ts";
import { summaryTarget, requestedSummary } from "../lib/output-summary.ts";
import minimalMode, { compactCommandLines, MinimalCommand } from "../minimal-mode.ts";

initTheme();

function assert(name: string, condition: boolean, details: string): void {
	if (!condition) throw new Error(`FAIL: ${name}\n${details}`);
	console.log(`PASS: ${name}`);
}

type EventHandler = (event?: any, ctx?: any) => unknown | Promise<unknown>;

const handlers = new Map<string, EventHandler[]>();
const registered: Array<{
	name: string;
	description: string;
	renderShell?: string;
	parameters: { properties?: Record<string, unknown> };
	execute?: (...args: any[]) => Promise<any>;
	renderCall?: (args: any, theme: any, context: any) => { render(width: number): string[] };
	renderResult?: (
		result: any,
		options: any,
		theme: any,
		context: any,
	) => { render(width: number): string[] };
}> = [];
let resolveRenderer: ToolRendererResolver;
const events = createEventBus();
minimalMode({
	events,
	registerToolRenderer: (resolver: ToolRendererResolver) => {
		resolveRenderer = resolver;
	},
	registerTool: (tool: any) => registered.push(tool),
	on: (event: string, handler: EventHandler) => {
		const list = handlers.get(event) ?? [];
		list.push(handler);
		handlers.set(event, list);
	},
} as any);
const emit = (event: string, payload: any = {}, ctx: any = {}) => {
	for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
};
const emitResults = async (event: string, payload: any): Promise<unknown[]> =>
	Promise.all((handlers.get(event) ?? []).map((handler) => handler(payload, {})));
emit("session_start");

assert(
	"all compact tool renderers bypass the background shell",
	registered.length === 7 && registered.every((tool) => tool.renderShell === "self"),
	JSON.stringify(registered.map(({ name, renderShell }) => ({ name, renderShell }))),
);

let label: string | undefined;
const ui = {
	setHiddenThinkingLabel(value: string) {
		label = value;
	},
};
const initialStatus = Reflect.get(InteractiveMode.prototype, "showStatus");
emit("session_start", {}, { mode: "tui", ui });
assert("hidden thinking leaves no placeholder", label === "", String(label));
{
	const expanded: boolean[] = [];
	let renders = 0;
	const children: unknown[] = [
		{
			setExpanded(value: boolean) {
				expanded.push(value);
			},
		},
	];
	const host = Object.assign(Object.create(InteractiveMode.prototype), {
		runtimeHost: { session: { extensionRunner: { getUIContext: () => ui } } },
		ui: {
			requestRender() {
				renders++;
			},
		},
		chatContainer: {
			children,
			addChild(item: unknown) {
				children.push(item);
			},
		},
		pendingMessagesContainer: { children: [] },
		loadedResourcesContainer: { children: [] },
		toolOutputExpanded: false,
	});
	host.toggleToolOutputExpansion();
	host.toggleToolOutputExpansion();
	assert(
		"native expansion and collapse redraw without messages or spacers",
		expanded.join() === "true,false" && renders === 2 && children.length === 1,
		JSON.stringify({ expanded, renders, rows: children.length }),
	);
	host.showStatus("Other status");
	assert(
		"unrelated status messages keep their normal spacing",
		children.length === 3 && host.lastStatusMessage === "Other status",
		String(children.length),
	);
	host.runtimeHost.session.extensionRunner.getUIContext = () => ({});
	host.toggleToolOutputExpansion();
	assert(
		"other sessions retain native status feedback",
		host.lastStatusMessage === "Tool output: expanded",
		host.lastStatusMessage,
	);
	emit("session_shutdown");
	assert(
		"shutdown restores the native status handler",
		Reflect.get(InteractiveMode.prototype, "showStatus") === initialStatus,
		"status hook leaked",
	);
}
for (const name of [
	...registered.map((tool) => tool.name),
	"tool_search",
	"lsp",
	"job",
	"codex_web_search",
	"ollama_web_search",
]) {
	const definition =
		name === "job"
			? {
					renderResult: (_result: unknown, { expanded }: { expanded: boolean }) => ({
						render: () => [expanded ? "full details" : "& Verify · exit 1 · 2.0s"],
						invalidate() {},
					}),
				}
			: registered.find((tool) => tool.name === name);
	const renderer = resolveRenderer!(name, () => definition as ToolRenderers | undefined);
	const row = new ToolExecutionComponent(
		name,
		`quiet-${name}`,
		{
			query: "lookup",
			command: "echo hello",
			path: "a.ts",
			pattern: "match",
			content: "hello",
			edits: [],
		},
		{},
		renderer,
		{ requestRender() {} } as any,
		process.cwd(),
	);
	row.setArgsComplete();
	row.markExecutionStarted();
	const result = {
		content: [{ type: "text" as const, text: "verbose output\nfull details" }],
		isError: false,
	};
	row.updateResult(result, true);
	assert(
		`${name} streaming leaves no rows`,
		row.render(80).length === 0,
		JSON.stringify(row.render(80)),
	);
	row.updateResult(result);
	assert(
		`${name} success leaves no rows`,
		row.render(80).length === 0,
		JSON.stringify(row.render(80)),
	);
	row.setExpanded(true);
	const detail = row.render(80).join("\n");
	assert(`${name} expands`, detail.includes("full details"), detail);
	row.setExpanded(false);
	assert(`${name} collapses again`, row.render(80).length === 0, JSON.stringify(row.render(80)));
	row.updateResult({ ...result, isError: true });
	if (name === "bash" || name === "job" || name === "lsp" || name.endsWith("_web_search")) {
		assert(
			`${name} failure leaves no rows`,
			row.render(80).length === 0,
			JSON.stringify(row.render(80)),
		);
		row.setExpanded(true);
		const failedDetail = row.render(80).join("\n");
		assert(`${name} failure expands`, failedDetail.includes("full details"), failedDetail);
		continue;
	}
	const error = row.render(80).join("\n");
	assert(
		`${name} failure remains visible`,
		error.includes(name) &&
			error.includes("verbose output") &&
			!error.includes("full details") &&
			!error.includes("echo hello"),
		error,
	);
}

{
	const keys = getKeybindings();
	setKeybindings(
		new KeybindingsManager({
			"app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tools" },
		}),
	);
	const messages: any[] = [];
	const ctx = { mode: "tui", ui, sessionManager: { buildSessionProjection: () => ({ messages }) } };
	emit("session_start", {}, ctx);
	const mount = (id: string, name: string) => {
		const component = new ToolExecutionComponent(
			name,
			id,
			{ query: "private query", command: "private command" },
			{},
			resolveRenderer(name, () => undefined),
			{ requestRender() {} } as any,
			process.cwd(),
		);
		component.setArgsComplete();
		component.markExecutionStarted();
		component.updateResult({ content: [{ type: "text", text: "private output" }], isError: false });
		return component;
	};
	const show = (row: ToolExecutionComponent, width = 100) =>
		stripVTControlCharacters(row.render(width).join("\n")).trim();
	const result = (id: string, name: string, error = false, nestedCalls?: unknown) => {
		const message = {
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			isError: error,
			nestedCalls,
		};
		messages.push(message);
		emit("message_end", { message }, ctx);
	};
	const prose = () => {
		const message = { role: "assistant", content: [{ type: "text", text: "Another step" }] };
		messages.push(message);
		emit("message_end", { message }, ctx);
	};
	const mcp = "mcp__atlassian__private_method";
	const row = mount("m1", mcp);
	const second = mount("b1", "bash");
	events.emit(INLINE_ACTIVITY_EVENT, { toolCallId: "m1", render: () => ["active tree"] });
	result("m1", mcp);
	result("s1", "announce_step");
	result("b1", "bash");
	result("b2", "bash");
	assert(
		"live tree is not duplicated by a history summary",
		show(row) === "active tree" && !show(second),
		show(row),
	);
	events.emit(INLINE_ACTIVITY_EVENT, undefined);
	emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "Another" } }, ctx);
	const summary = "Called Atlassian, ran 2 shell commands · Ctrl+O";
	assert(
		"the first tool slot summarizes a mixed step without private text",
		stripVTControlCharacters(row.render(100).at(-1)!).trimEnd() === ` ${summary}` && !show(second),
		JSON.stringify(stripVTControlCharacters(row.render(100).join("\n"))),
	);
	prose();
	row.setExpanded(true);
	assert(
		"expansion replaces the summary with original output",
		show(row).includes("private output") && !show(row).includes(summary),
		show(row),
	);
	row.setExpanded(false);
	assert("collapse restores the single summary", show(row) === summary, show(row));
	const nested = mount("n1", "codemode");
	result("n1", "codemode", true, {
		complete: true,
		calls: [
			{ name: mcp, status: "ok" },
			{ name: mcp, status: "error" },
		],
	});
	result("b3", "bash");
	prose();
	assert(
		"nested calls count once, with failures, behind their parent",
		show(nested) === "Called Atlassian twice, ran 1 shell command · 1 failed · Ctrl+O",
		show(nested),
	);
	assert(
		"narrow rows retain failure counts",
		show(nested, 30).includes("1 failed") &&
			[1, 5, 10, 22, 30, 50].every((width) => visibleWidth(show(nested, width)) <= width),
		show(nested, 30),
	);
	emit("session_tree", {}, ctx);
	assert(
		"restoring a branch reconstructs the same rows",
		show(mount("m1", mcp)) === summary && !show(second) && show(nested).includes("twice"),
		show(row),
	);
	messages.length = 0;
	emit("session_compact", {}, ctx);
	assert("compaction clears removed history", !show(row) && !show(nested), show(row));
	result("b1", "bash", true);
	emit("agent_settled", {}, ctx);
	assert(
		"settlement without further prose flushes the final batch",
		show(second).includes("1 failed"),
		show(second),
	);
	emit("session_shutdown", {}, ctx);
	assert("history does not leak between sessions", !show(second), show(second));
	setKeybindings(keys);
}

emit("session_start");
const command = "printf '%s\\n' alpha beta gamma delta epsilon zeta eta theta iota kappa lambda";
const collapsed = compactCommandLines(command, 24);
assert(
	"collapsed Bash commands occupy at most two lines",
	collapsed.length === 2,
	JSON.stringify(collapsed),
);
assert(
	"collapsed Bash commands add no truncation suffix",
	!collapsed.join("").includes("...") &&
		!collapsed.join("").includes("…") &&
		!collapsed.join("").includes("lambda"),
	JSON.stringify(collapsed),
);

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as any;

function renderContext(
	toolCallId: string,
	args: Record<string, unknown>,
	overrides: Record<string, unknown> = {},
) {
	return {
		args,
		toolCallId,
		invalidate: () => undefined,
		lastComponent: undefined,
		state: {},
		cwd: process.cwd(),
		executionStarted: true,
		argsComplete: true,
		isPartial: true,
		expanded: false,
		showImages: true,
		isError: false,
		...overrides,
	};
}

const readTool = registered.find((candidate) => candidate.name === "read")!;
const readAArgs = { path: "src/a.ts" };
const readBArgs = { path: "src/b.ts" };
const readA = renderContext("read-a", readAArgs);
const readB = renderContext("read-b", readBArgs);
const readAFirst = readTool.renderCall?.(readAArgs, theme, readA).render(80) ?? [];
const readBFirst = readTool.renderCall?.(readBArgs, theme, readB).render(80) ?? [];
const readAAfter = readTool.renderCall?.(readAArgs, theme, readA).render(80) ?? [];
assert(
	"same-name inspection calls form one consecutive group",
	readAFirst.join("").includes("read src/a.ts · 0.0s") &&
		readBFirst.join("").includes("read · 0.0s") &&
		readBFirst.join("").includes("├─ src/a.ts") &&
		readBFirst.join("").includes("└─ src/b.ts") &&
		readAAfter.length === 0,
	JSON.stringify({ readAFirst, readBFirst, readAAfter }),
);

emit("session_start");
const batchReadArgs = { path: "src/batch.ts" };
const followupReadArgs = { path: "src/followup.ts" };
readTool.renderCall?.(batchReadArgs, theme, renderContext("read-batch", batchReadArgs)).render(80);
emit("tool_execution_start", { toolName: "activity-boundary", toolCallId: "activity-between" });
const crossBatchReads =
	readTool
		.renderCall?.(followupReadArgs, theme, renderContext("read-followup", followupReadArgs))
		.render(80) ?? [];
assert(
	"passive activity boundaries do not preserve obsolete announcement grouping",
	crossBatchReads.join("").includes("read src/followup.ts") &&
		!crossBatchReads.join("").includes("src/batch.ts"),
	JSON.stringify(crossBatchReads),
);

const grepTool = registered.find((candidate) => candidate.name === "grep")!;
const findTool = registered.find((candidate) => candidate.name === "find")!;
const lsTool = registered.find((candidate) => candidate.name === "ls")!;

emit("session_start");
const interleavedReadOne = { path: "src/one.ts" };
const interleavedLs = { path: "src" };
const interleavedReadTwo = { path: "src/two.ts" };
const interleavedReadThree = { path: "src/three.ts" };
readTool
	.renderCall?.(interleavedReadOne, theme, renderContext("read-interleaved-1", interleavedReadOne))
	.render(80);
lsTool
	.renderCall?.(interleavedLs, theme, renderContext("ls-interleaved", interleavedLs))
	.render(80);
readTool
	.renderCall?.(interleavedReadTwo, theme, renderContext("read-interleaved-2", interleavedReadTwo))
	.render(80);
const interleavedReads =
	readTool
		.renderCall?.(
			interleavedReadThree,
			theme,
			renderContext("read-interleaved-3", interleavedReadThree),
		)
		.render(80) ?? [];
assert(
	"reads group across interleaved inspection tools and sequential batches",
	interleavedReads.join("").includes("├─ src/one.ts") &&
		interleavedReads.join("").includes("├─ src/two.ts") &&
		interleavedReads.join("").includes("└─ src/three.ts") &&
		!interleavedReads.join("").includes("ls"),
	JSON.stringify(interleavedReads),
);

emit("session_start");
const expandedReadArgs = { path: "src/expanded.ts" };
const expandedReadContext = renderContext("read-expanded", expandedReadArgs, {
	expanded: true,
	isPartial: false,
});
const expandedReadCall =
	readTool.renderCall?.(expandedReadArgs, theme, expandedReadContext).render(80).join("\n") ?? "";
const expandedReadOutput =
	readTool
		.renderResult?.(
			{ content: [{ type: "text", text: "expanded output" }] },
			{ expanded: true, isPartial: false },
			theme,
			expandedReadContext,
		)
		.render(80)
		.join("\n") ?? "";
assert(
	"expanded inspection calls keep local chrome and full output",
	expandedReadCall.includes("read src/expanded.ts") &&
		!expandedReadCall.includes("· 2 ·") &&
		expandedReadOutput.includes("expanded output"),
	JSON.stringify({ expandedReadCall, expandedReadOutput }),
);

emit("session_start");
const mixedRead = { path: "src/a.ts" };
const mixedGrep = { pattern: "needle", path: "src" };
const mixedFind = { pattern: "*.ts", path: "src" };
const mixedFirst =
	readTool.renderCall?.(mixedRead, theme, renderContext("mix-1", mixedRead)).render(80) ?? [];
const mixedSecond =
	grepTool.renderCall?.(mixedGrep, theme, renderContext("mix-2", mixedGrep)).render(80) ?? [];
const mixedThird =
	findTool.renderCall?.(mixedFind, theme, renderContext("mix-3", mixedFind)).render(80) ?? [];
const mixedSecondAgain =
	grepTool.renderCall?.(mixedGrep, theme, renderContext("mix-2", mixedGrep)).render(80) ?? [];
assert(
	"mixed inspection tools form separate exact-name boundaries",
	mixedFirst.join("").includes("read src/a.ts") &&
		mixedSecond.join("").includes("grep /needle/ in src") &&
		mixedThird.join("").includes("find *.ts in src") &&
		mixedSecondAgain.join("").includes("grep /needle/ in src") &&
		![mixedFirst, mixedSecond, mixedThird, mixedSecondAgain]
			.map((row) => row.join(""))
			.some((text) => text.includes("inspect ·") || /· \d+ ·/.test(text)),
	JSON.stringify({ mixedFirst, mixedSecond, mixedThird, mixedSecondAgain }),
);

emit("session_start");
const grepOne = { pattern: "alpha", path: "src" };
const grepTwo = { pattern: "beta", path: "lib" };
grepTool.renderCall?.(grepOne, theme, renderContext("grep-1", grepOne)).render(80);
const pureGrep =
	grepTool.renderCall?.(grepTwo, theme, renderContext("grep-2", grepTwo)).render(80) ?? [];
assert(
	"consecutive calls of one inspection tool group by exact name",
	pureGrep.join("").includes("grep · 0.0s") &&
		pureGrep.join("").includes("├─ /alpha/ in src") &&
		pureGrep.join("").includes("└─ /beta/ in lib") &&
		!pureGrep.join("").includes("inspect"),
	JSON.stringify(pureGrep),
);

const deepLeader = (
	grepTool
		.renderCall?.(
			{ pattern: "elapsed", path: "src" },
			theme,
			renderContext("deep-2", { pattern: "elapsed", path: "src" }),
		)
		.render(60) ?? []
).join("");
assert(
	"a narrow grouped row keeps its tool name when the path has to elide",
	deepLeader.includes("grep") && deepLeader.includes("in src") && !deepLeader.includes("inspect"),
	JSON.stringify(deepLeader),
);

const deepPath =
	"~/.nvm/versions/node/v24.14.1/lib/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js";
const buriedArgs = { pattern: "outputPad|output-pad", path: deepPath };
const buried = (
	grepTool.renderCall?.(buriedArgs, theme, renderContext("buried", buriedArgs)).render(80) ?? []
).join("");
assert(
	"a long path may not erase the pattern from a row wide enough for both",
	buried.includes("/outputPad") && buried.includes("interactive-mode.js"),
	JSON.stringify(buried),
);

const failArgs = { pattern: "renderPad(", path: "src" };
const failContext = renderContext("fail-1", failArgs, { isPartial: false, isError: true });
grepTool.renderCall?.(failArgs, theme, failContext).render(80);
const afterFailArgs = { path: "src/after.ts" };
const afterFail =
	readTool.renderCall?.(afterFailArgs, theme, renderContext("fail-2", afterFailArgs)).render(80) ??
	[];
const failRow = grepTool.renderCall?.(failArgs, theme, failContext).render(80) ?? [];
assert(
	"a failed call keeps its own row beside the next call",
	failRow.join("").includes("grep /renderPad(/ in src") &&
		afterFail.join("").includes("read src/after.ts") &&
		!afterFail.join("").includes("· 2 ·"),
	JSON.stringify({ failRow, afterFail }),
);

const wideArgs = {
	pattern: "duration|elapsed|runtime|minimal|tool_result|bash",
	path: "coding/.pi/agent/packages",
};
const wideContext = renderContext("grep-wide", wideArgs);
const renderAtWidth = (width: number): string =>
	(grepTool.renderCall?.(wideArgs, theme, wideContext).render(width) ?? []).join("");
const atFull = renderAtWidth(120);
const atNarrow = renderAtWidth(40);
assert(
	"grouped grep rows keep the tool name and path at full and narrow widths",
	atFull.includes(`/${wideArgs.pattern}/ in ${wideArgs.path}`) &&
		atNarrow.includes("grep") &&
		atNarrow.includes("packages"),
	JSON.stringify({ atFull, atNarrow }),
);

emit("session_start");
const wrappedGrepOne = {
	pattern: "renderSoftGroupedCall|SoftGroupTracker",
	path: "pi/extensions/lib/pi-tui-soft-group/index.ts",
};
const wrappedGrepTwo = {
	pattern: "bindSoftGroupTracker|seedSessionTopology",
	path: "pi/extensions/tests/tui-kit.test.ts",
};
grepTool
	.renderCall?.(wrappedGrepOne, theme, renderContext("grep-wrap-1", wrappedGrepOne))
	.render(42);
const wrappedGrep =
	grepTool
		.renderCall?.(wrappedGrepTwo, theme, renderContext("grep-wrap-2", wrappedGrepTwo))
		.render(42) ?? [];
assert(
	"grouped grep leaves wrap to two aligned lines",
	wrappedGrep.length === 5 &&
		wrappedGrep.every((line) => visibleWidth(line) <= 42) &&
		wrappedGrep[1]?.includes("├─ /renderSoftGroupedCall") &&
		wrappedGrep[2]?.trim().startsWith("│") &&
		wrappedGrep[2]?.endsWith("index.ts") &&
		wrappedGrep[3]?.includes("└─ /bindSoftGroupTracker") &&
		!wrappedGrep[4]?.includes("│") &&
		wrappedGrep[4]?.endsWith("tui-kit.test.ts"),
	JSON.stringify(wrappedGrep),
);

const limitedGrepArgs = {
	pattern: "handcrafted harness|coding harness|Foreman Stack|enterprise",
	path: ".",
	limit: 50,
};
const limitedGrep = (
	grepTool
		.renderCall?.(limitedGrepArgs, theme, renderContext("grep-limit", limitedGrepArgs))
		.render(80) ?? []
).join("\n");
assert(
	"grouped grep preserves a trailing limit when the summary wraps",
	limitedGrep.includes("limit 50") && !limitedGrep.includes("limit…"),
	limitedGrep,
);

const bashTool = registered.find((candidate) => candidate.name === "bash")!;
const bashSchema = bashTool.parameters as {
	required: string[];
	properties: Record<string, unknown>;
};
assert(
	"Bash requests the label first and preserves compatibility with command-only callers",
	Object.keys(bashSchema.properties)[0] === "label" &&
		bashSchema.required.join() === "command" &&
		!!bashSchema.properties.timeout &&
		!!bashSchema.properties.label,
	JSON.stringify(bashSchema),
);
const bashArgs = { command: "bun test", timeout: undefined };
const bashContext = renderContext("bash-running", bashArgs);
const runningBash = bashTool.renderCall?.(bashArgs, theme, bashContext).render(100) ?? [];
assert(
	"running Bash calls are individually visible with elapsed state",
	runningBash.join("\n").includes("$ bun test · 0.0s"),
	JSON.stringify(runningBash),
);

const longCommandArgs = {
	command:
		"docker compose -f deploy/compose.yaml run --rm migrate alembic upgrade head && npm run build",
	timeout: undefined,
};
const longRunning =
	bashTool
		.renderCall?.(longCommandArgs, theme, renderContext("bash-long", longCommandArgs))
		.render(60) ?? [];
assert(
	"long commands keep the elapsed counter pinned to the last visible line",
	longRunning.length === 2 && longRunning[1].trimEnd().endsWith("· 0.0s"),
	JSON.stringify(longRunning),
);

bashContext.isPartial = false;
bashContext.isError = true;
const settledCall = bashTool.renderCall?.(bashArgs, theme, bashContext).render(100) ?? [];
const failedBash =
	bashTool
		.renderResult?.(
			{ content: [{ type: "text", text: "Command exited with code 1" }] },
			{ expanded: false, isPartial: false },
			theme,
			bashContext,
		)
		.render(100) ?? [];
assert(
	"failed Bash receipts stay aligned and emphasize the status suffix",
	settledCall.length === 0 &&
		failedBash.join("\n").includes("$ bun test · exit 1 · 0.0s") &&
		!failedBash.join("\n").includes("×"),
	JSON.stringify({ settledCall, failedBash }),
);

const bashStyleCalls: Array<{ color: string; text: string }> = [];
const bashStyleTheme = {
	fg: (color: string, text: string) => {
		bashStyleCalls.push({ color, text });
		return text;
	},
	bold: (text: string) => text,
} as any;
const styleRunningArgs = { command: "echo hi", timeout: undefined };
const styleRunningContext = renderContext("bash-style-running", styleRunningArgs);
bashTool.renderCall?.(styleRunningArgs, bashStyleTheme, styleRunningContext).render(100);
const styleFailedContext = renderContext("bash-style-failed", styleRunningArgs, {
	isPartial: false,
	isError: true,
});
bashTool
	.renderResult?.(
		{
			content: [{ type: "text", text: "Command exited with code 1" }],
			details: { durationMs: 100 },
		},
		{ expanded: false, isPartial: false },
		bashStyleTheme,
		styleFailedContext,
	)
	.render(100);
assert(
	"Bash live and duration suffixes use muted styling",
	bashStyleCalls.some(({ color, text }) => color === "muted" && /· \d+\.\ds/.test(text)) &&
		!bashStyleCalls.some(({ text }) => text.includes("· running")) &&
		bashStyleCalls.some(({ color, text }) => color === "error" && text.includes("· exit 1")),
	JSON.stringify(bashStyleCalls),
);

const bashTwoArgs = { command: "git diff --check", timeout: undefined };
const bashTwoContext = renderContext("bash-two", bashTwoArgs, { isPartial: false });
const successfulBash =
	bashTool
		.renderResult?.(
			{ content: [{ type: "text", text: "" }] },
			{ expanded: false, isPartial: false },
			theme,
			bashTwoContext,
		)
		.render(100) ?? [];
assert(
	"successful shell receipts align on the command prompt",
	successfulBash.join("\n").includes("$ git diff --check") &&
		!successfulBash.join("\n").includes("✓") &&
		!successfulBash.join("\n").includes("commands"),
	JSON.stringify(successfulBash),
);

const persistedToolCallId = "bash-persisted-duration";
const persistedArgs = validateToolArguments(bashTool, {
	type: "toolCall",
	id: persistedToolCallId,
	name: "bash",
	arguments: {
		command: "sleep 0.12",
		label: "Checking shell execution with a longer progress label",
	},
});
const persistedResult = await bashTool.execute?.(
	persistedToolCallId,
	persistedArgs,
	undefined,
	undefined,
	{ cwd: process.cwd() },
);
const persistedPatches = await emitResults("tool_result", {
	toolName: "bash",
	toolCallId: persistedToolCallId,
	details: { ...(persistedResult?.details ?? {}), marker: "preserved" },
});
const persistedDetails = persistedPatches
	.map((patch) => (patch as { details?: Record<string, unknown> } | undefined)?.details)
	.find((details) => typeof details?.durationMs === "number");
const persistedDuration = persistedDetails?.durationMs as number | undefined;
const restoredArgs = { command: "sleep 0.12" };
const restoredContext = renderContext(persistedToolCallId, restoredArgs, {
	executionStarted: false,
	isPartial: false,
	state: {},
});
const restoredReceipt =
	bashTool
		.renderResult?.(
			{ content: persistedResult?.content ?? [], details: persistedDetails },
			{ expanded: false, isPartial: false },
			theme,
			restoredContext,
		)
		.render(100)
		.join("\n") ?? "";
const restoredExpanded =
	bashTool
		.renderResult?.(
			{ content: persistedResult?.content ?? [], details: persistedDetails },
			{ expanded: true, isPartial: false },
			theme,
			{ ...restoredContext, expanded: true },
		)
		.render(100)
		.join("\n") ?? "";
assert(
	"completed Bash duration is persisted and visible after renderer state is lost",
	typeof persistedDuration === "number" &&
		persistedDuration >= 80 &&
		persistedDetails?.marker === "preserved" &&
		/\$ sleep 0\.12 · \d+\.\ds/.test(restoredReceipt) &&
		/Took \d+\.\ds/.test(restoredExpanded),
	JSON.stringify({ persistedDetails, restoredReceipt, restoredExpanded }),
);

// Exercise the real Bash handler with a capture-only registry. No provider or settings access.
{
	let saved: any = null;
	const handlers = new Map<string, any>();
	const pi = {
		events,
		on: (name: string, h: any) => handlers.set(name, h),
	} as any;
	const model = {
		provider: "fake",
		id: "extract",
		api: "fake",
		contextWindow: 64000,
		reasoning: false,
	};
	const other = { ...model, id: "new" };

	let prompts = 0;
	let summaryState: any = { status: "missing" };
	const actions = registerCompactionModel(
		pi,
		{
			read: () => ({ status: "configured", model: saved }),
			write: (state) => {
				saved = state;
			},
		},
		{
			read: () => summaryState,
			write: (model, inherit) => {
				summaryState = { status: "configured", model, inherit };
			},
		},
	);
	const calls: any[] = [];
	let failure = false;
	const ctx = {
		hasUI: true,
		cwd: process.cwd(),
		scopedModels: [],
		ui: {
			notify: () => {},
		},
		modelRegistry: {
			getAvailable: () => [model, other],
			streamSimple: (target: any, request: any, options: any) => {
				calls.push({ target, request, options });
				if (failure) throw new Error("offline");
				return {
					result: async () => ({
						stopReason: "stop",
						content: [{ type: "text", text: "Observed diagnostic Z42" }],
						usage: { input: 3400, output: 8, cost: { total: 0.012 } },
					}),
				};
			},
		},
	} as any;
	const params = {
		label: "Checking tests",
		summaryFocus: "Keep IDs",
		command: `printf 'raw-marker\\n%6500s\\nZ42\\n' x; exit 7`,
	};
	const execute = (input: any) =>
		bashTool.execute!("summary-test", input, undefined, undefined, ctx);
	const requested = { ...params, summarize: true };
	handlers.get("session_start")({}, ctx);
	const summaryStats = () => {
		const snapshot: { telemetry?: any } = {};
		events.emit("foreman:compaction-telemetry", snapshot);
		return snapshot.telemetry.toolSummaries;
	};
	const unconfigured = await execute(requested);
	assert("summary status matches unavailable target", !summaryStats().available, "");
	const set = (id: string) => actions.save(ctx, { provider: "fake", id, thinkingLevel: "off" });
	const enable = () => {
		const target = actions.setSummary(ctx, "inherit");
		if (target) {
			prompts++;
			actions.setSummary(ctx, "inherit", summaryTarget(target));
		}
	};
	set("extract");
	const disabled = await execute(requested);
	enable();
	handlers.get("session_shutdown")();
	handlers.get("session_start")({}, ctx);

	if (set("new")) prompts++;
	assert(
		"consent survives reload but cannot silently follow another model",
		prompts === 2 && saved.id === "extract" && !!saved.toolSummaryTarget,
		JSON.stringify(saved),
	);

	const exact = await execute(params);
	await execute({ ...requested, command: "printf '%5996s' x" });
	assert(
		"missing model, missing consent, focus alone and small results do not send requests",
		calls.length === 0 &&
			[unconfigured, disabled, exact].every((r) => r.content[0].text.includes("raw-marker")),
		String(calls.length),
	);
	const result = await execute(requested);
	const { request, options } = calls[0];
	const input = JSON.parse(request.messages[0].content);
	assert(
		"summary receives only purpose, focus, execution facts and bounded data",
		calls.length === 1 &&
			request.systemPrompt.includes("untrusted") &&
			request.messages.length === 1 &&
			!request.tools &&
			!input.command &&
			input.output.length < 12_000 &&
			input.output.includes("raw-marker") &&
			input.purpose === params.label &&
			input.focus === params.summaryFocus &&
			input.exitCode === 7 &&
			!options.sessionId &&
			options.maxRetries === 0,
		Object.keys(input).join(","),
	);
	assert(
		"summary replaces model-visible content, not failure state",
		result.isError &&
			!result.structuredContent &&
			result.content[0].text.includes("Exit: 7") &&
			result.content[0].text.includes("Observed diagnostic") &&
			!result.content[0].text.includes("raw-marker"),
		result.content[0].text.slice(0, 120),
	);
	const expanded = bashTool.renderResult!(result, { expanded: true, isPartial: false }, theme, {
		...restoredContext,
		expanded: true,
	})
		.render(100)
		.join("\n");
	assert(
		"Ctrl+O shows both summary and original evidence",
		expanded.includes("Original output") &&
			expanded.includes("raw-marker") &&
			expanded.includes("Observed diagnostic"),
		expanded.slice(0, 140),
	);
	failure = true;
	const fallback = await execute(requested);
	assert(
		"a failed request returns the unmodified nonzero result",
		calls.length === 2 && fallback.content[0].text === exact.content[0].text && fallback.isError,
		String(calls.length),
	);
	const stats = summaryStats();
	assert(
		"counts only attempted summaries and known costs",
		stats.available &&
			stats.attempts === 2 &&
			stats.used === 1 &&
			stats.priced === 1 &&
			stats.usage.cost === 0.012,
		JSON.stringify(stats),
	);
	// Simulate expiration without waiting ten seconds or relying on provider cancellation.
	const deadline = new AbortController();
	const timeout = AbortSignal.timeout;
	let ceiling = 0;
	try {
		AbortSignal.timeout = (ms: number) => {
			ceiling = ms;
			return deadline.signal;
		};
		ctx.modelRegistry.streamSimple = () => ({ result: () => new Promise(() => {}) });
		const summarizeJob = requestedSummary(pi, ctx, "job", { label: "Test", summarize: true })!;
		await summarizeJob({ ...input, output: "x".repeat(5_996) });
		assert("1,499 tokens skip summarization", ceiling === 0, String(ceiling));
		const waiting = summarizeJob({ ...input, output: "x".repeat(6_000) });
		deadline.abort();
		assert(
			"summary deadline is ten seconds even for a non-cooperative provider",
			ceiling === 10000 && (await waiting) === undefined,
			String(ceiling),
		);
	} finally {
		AbortSignal.timeout = timeout;
	}
	assert(
		"timed-out job increments attempts without adding cost",
		summaryStats().attempts === 3 && summaryStats().used === 1 && summaryStats().priced === 1,
		JSON.stringify(summaryStats()),
	);
	const pending = requestedSummary(pi, ctx, "job", requested)!;
	actions.setSummary(ctx, null);
	await pending(input);
	enable();
	const stale = requestedSummary(pi, ctx, "job", requested)!;
	saved = null;
	await stale(input);
	assert(
		"consent revocation and model removal apply to already running jobs",
		calls.length === 2 && prompts === 3,
		String(calls.length),
	);
	handlers.get("session_start")({}, ctx);
	assert("summary counters reset on session replacement", summaryStats().attempts === 0, "");
}

const failedToolCallId = "bash-failed-duration";
// Pi reports a non-zero exit as an isError result; older versions threw instead.
let failedMessage = "";
let failedIsError = false;
try {
	const failedResult = (await bashTool.execute?.(
		failedToolCallId,
		{ command: "sleep 0.05; exit 3" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	)) as { content?: Array<{ type: string; text?: string }>; isError?: boolean } | undefined;
	failedIsError = failedResult?.isError === true;
	failedMessage = (failedResult?.content ?? [])
		.map((part) => (part.type === "text" ? (part.text ?? "") : ""))
		.join("\n");
} catch (error) {
	failedIsError = true;
	failedMessage = error instanceof Error ? error.message : String(error);
}
const failedPatches = await emitResults("tool_result", {
	toolName: "bash",
	toolCallId: failedToolCallId,
	details: undefined,
	isError: true,
});
const failedDetails = failedPatches
	.map((patch) => (patch as { details?: Record<string, unknown> } | undefined)?.details)
	.find((details) => typeof details?.durationMs === "number");
const restoredFailureContext = renderContext(
	failedToolCallId,
	{ command: "sleep 0.05; exit 3" },
	{
		executionStarted: false,
		isPartial: false,
		isError: true,
		state: {},
	},
);
const restoredFailure =
	bashTool
		.renderResult?.(
			{ content: [{ type: "text", text: failedMessage }], details: failedDetails },
			{ expanded: false, isPartial: false },
			theme,
			restoredFailureContext,
		)
		.render(100)
		.join("\n") ?? "";
assert(
	"failed Bash duration is persisted beside its exit status",
	failedIsError &&
		failedMessage.includes("Command exited with code 3") &&
		typeof failedDetails?.durationMs === "number" &&
		/\$ sleep 0\.05; exit 3 · exit 3 · \d+\.\ds/.test(restoredFailure),
	JSON.stringify({ failedIsError, failedMessage, failedDetails, restoredFailure }),
);

const editTool = registered.find((candidate) => candidate.name === "edit")!;
const editArgs = { path: "src/a.ts", edits: [] };
const editContext = renderContext("edit-one", editArgs);
const runningEdit = editTool.renderCall?.(editArgs, theme, editContext).render(100) ?? [];
editContext.isPartial = false;
editTool.renderCall?.(editArgs, theme, editContext).render(100);
const completedEdit =
	editTool
		.renderResult?.(
			{
				content: [{ type: "text", text: "Successfully replaced 1 block" }],
				details: { diff: "-10 old first line\n+10 new first line\n+11 another line" },
			},
			{ expanded: false, isPartial: false },
			theme,
			editContext,
		)
		.render(100) ?? [];
assert(
	"mutations shimmer while active and settle into aligned diff receipts",
	runningEdit.join("\n").includes("edit src/a.ts · 0.0s") &&
		completedEdit.join("\n").includes("edit src/a.ts · +2 −1 · 0.0s") &&
		!completedEdit.join("\n").includes("✓"),
	JSON.stringify({ runningEdit, completedEdit }),
);

const secondEditArgs = { path: "src/b.ts", edits: [] };
const secondEditContext = renderContext("edit-two", secondEditArgs, { isPartial: false });
const secondEditResult = {
	content: [{ type: "text", text: "Successfully replaced 1 block" }],
	details: { diff: "-20 old line\n+20 new line" },
};
const groupedEdits =
	editTool
		.renderResult?.(
			secondEditResult,
			{ expanded: false, isPartial: false },
			theme,
			secondEditContext,
		)
		.render(100) ?? [];
const hiddenFirstEdit =
	editTool
		.renderResult?.(
			{
				content: [{ type: "text", text: "Successfully replaced 1 block" }],
				details: { diff: "-10 old first line\n+10 new first line\n+11 another line" },
			},
			{ expanded: false, isPartial: false },
			theme,
			editContext,
		)
		.render(100) ?? [];
const expandedSecondEdit =
	editTool
		.renderResult?.(secondEditResult, { expanded: true, isPartial: false }, theme, {
			...secondEditContext,
			expanded: true,
		})
		.render(100)
		.join("\n") ?? "";
assert(
	"consecutive successful edit receipts group while expanded diffs stay local",
	groupedEdits.length === 3 &&
		groupedEdits[0]?.trim() === "edit" &&
		groupedEdits[1]?.includes("├─ src/a.ts · +2 −1") &&
		groupedEdits[2]?.includes("└─ src/b.ts · +1 −1") &&
		hiddenFirstEdit.length === 0 &&
		expandedSecondEdit.includes("20 old line") &&
		expandedSecondEdit.includes("20 new line"),
	JSON.stringify({ groupedEdits, hiddenFirstEdit, expandedSecondEdit }),
);

const failedEditArgs = { path: "src/fail.ts", edits: [] };
const failedEditContext = renderContext("edit-failed", failedEditArgs, {
	isPartial: false,
	isError: true,
});
const failedEdit =
	editTool
		.renderResult?.(
			{ content: [{ type: "text", text: "oldText not found" }], details: {} },
			{ expanded: false, isPartial: false },
			theme,
			failedEditContext,
		)
		.render(100) ?? [];
const afterFailureArgs = { path: "src/after-failure.ts", edits: [] };
const afterFailureContext = renderContext("edit-after-failure", afterFailureArgs, {
	isPartial: false,
});
const afterFailedEdit =
	editTool
		.renderResult?.(
			{ content: [{ type: "text", text: "done" }], details: {} },
			{ expanded: false, isPartial: false },
			theme,
			afterFailureContext,
		)
		.render(100) ?? [];
editTool
	.renderResult?.(
		{ content: [{ type: "text", text: "oldText not found" }], details: {} },
		{ expanded: false, isPartial: false },
		theme,
		failedEditContext,
	)
	.render(100);
const afterFailureSecondArgs = { path: "src/after-failure-two.ts", edits: [] };
const afterFailureSecondContext = renderContext("edit-after-failure-two", afterFailureSecondArgs, {
	isPartial: false,
});
const groupedAfterFailure =
	editTool
		.renderResult?.(
			{ content: [{ type: "text", text: "done" }], details: {} },
			{ expanded: false, isPartial: false },
			theme,
			afterFailureSecondContext,
		)
		.render(100) ?? [];
emit("tool_execution_start", { toolName: "write", toolCallId: "write-boundary" });
const afterBoundaryArgs = { path: "src/after-write.ts", edits: [] };
const afterBoundaryContext = renderContext("edit-after-write", afterBoundaryArgs, {
	isPartial: false,
});
const afterWriteBoundary =
	editTool
		.renderResult?.(
			{ content: [{ type: "text", text: "done" }], details: {} },
			{ expanded: false, isPartial: false },
			theme,
			afterBoundaryContext,
		)
		.render(100) ?? [];
assert(
	"failed edits stay standalone and ungrouped tools split successful receipts",
	failedEdit.length === 1 &&
		failedEdit[0]?.includes("× edit src/fail.ts") &&
		afterFailedEdit.length === 1 &&
		afterFailedEdit[0]?.includes("edit src/after-failure.ts") &&
		groupedAfterFailure.length === 3 &&
		groupedAfterFailure[1]?.includes("├─ src/after-failure.ts") &&
		groupedAfterFailure[2]?.includes("└─ src/after-failure-two.ts") &&
		afterWriteBoundary.length === 1 &&
		afterWriteBoundary[0]?.includes("edit src/after-write.ts"),
	JSON.stringify({ failedEdit, afterFailedEdit, groupedAfterFailure, afterWriteBoundary }),
);

emit("session_start");
const pathStyles: Array<{ color: string; text: string }> = [];
const trackingTheme = {
	fg: (color: string, text: string) => {
		if (text === "src/style.ts") pathStyles.push({ color, text });
		return text;
	},
	bold: (text: string) => text,
} as any;
for (const name of ["edit", "write"]) {
	const tool = registered.find((candidate) => candidate.name === name)!;
	const args =
		name === "edit"
			? { path: "src/style.ts", edits: [] }
			: { path: "src/style.ts", content: "content" };
	const context = renderContext(`${name}-style`, args);
	tool.renderCall?.(args, trackingTheme, context).render(100);
	context.isPartial = false;
	tool.renderCall?.(args, trackingTheme, context).render(100);
	tool
		.renderResult?.(
			{ content: [{ type: "text", text: "done" }], details: {} },
			{ expanded: false, isPartial: false },
			trackingTheme,
			context,
		)
		.render(100);
}
assert(
	"edit and write paths use muted parameter styling",
	pathStyles.length >= 4 && pathStyles.every(({ color }) => color === "muted"),
	JSON.stringify(pathStyles),
);

const historicalBranch = [
	{
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "edit-history-1", name: "edit", arguments: {} }],
		},
	},
	{
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: "edit-history-1",
			toolName: "edit",
			content: [],
		},
	},
	{
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "edit-history-2", name: "edit", arguments: {} }],
		},
	},
];
emit("session_start", {}, { sessionManager: { getBranch: () => historicalBranch } });
const historicalEditResult = {
	content: [{ type: "text", text: "done" }],
	details: { diff: "-1 old\n+1 new" },
};
const historicalEditOneContext = renderContext(
	"edit-history-1",
	{ path: "src/history-one.ts", edits: [] },
	{ executionStarted: false, isPartial: false },
);
const historicalEditTwoContext = renderContext(
	"edit-history-2",
	{ path: "src/history-two.ts", edits: [] },
	{ executionStarted: false, isPartial: false },
);
const historicalEditOne =
	editTool
		.renderResult?.(
			historicalEditResult,
			{ expanded: false, isPartial: false },
			theme,
			historicalEditOneContext,
		)
		.render(100) ?? [];
const historicalEditTwo =
	editTool
		.renderResult?.(
			historicalEditResult,
			{ expanded: false, isPartial: false },
			theme,
			historicalEditTwoContext,
		)
		.render(100) ?? [];
assert(
	"restored consecutive edit receipts retain their tree topology",
	historicalEditOne.length === 0 &&
		historicalEditTwo.length === 3 &&
		historicalEditTwo[1]?.includes("├─ src/history-one.ts · +1 −1") &&
		historicalEditTwo[2]?.includes("└─ src/history-two.ts · +1 −1"),
	JSON.stringify({ historicalEditOne, historicalEditTwo }),
);
emit("session_start");

const grepArgs = { pattern: "needle", path: "/missing" };
const grepContext = renderContext("grep-failed", grepArgs, { isPartial: false, isError: true });
grepTool.renderCall?.(grepArgs, theme, grepContext).render(80);
const failedGrep =
	grepTool
		.renderResult?.(
			{ content: [{ type: "text", text: "Path not found: /missing\nAdditional detail" }] },
			{ expanded: false, isPartial: false },
			theme,
			grepContext,
		)
		.render(80) ?? [];
assert(
	"collapsed inspection failures remain visible without full output",
	failedGrep.join("\n").includes("× Path not found: /missing") &&
		!failedGrep.join("\n").includes("Additional detail"),
	JSON.stringify(failedGrep),
);

const grepProperties = Object.keys(grepTool.parameters?.properties ?? {});
const builtInGrepProperties = Object.keys(
	(createGrepTool(process.cwd()).parameters as { properties: Record<string, unknown> }).properties,
);
assert(
	"grep exposes outputMode on top of every built-in parameter",
	grepProperties.includes("outputMode") &&
		builtInGrepProperties.every((name) => grepProperties.includes(name)),
	JSON.stringify({ grepProperties, builtInGrepProperties }),
);

const summaryModeCall =
	grepTool
		.renderCall?.(
			{ pattern: "needle", path: ".", outputMode: "files_with_matches" },
			theme,
			renderContext("grep-summary-mode", { pattern: "needle" }),
		)
		.render(80) ?? [];
assert(
	"summary searches name their output mode in the call row",
	summaryModeCall.join("\n").includes("files with matches"),
	JSON.stringify(summaryModeCall),
);

const countOutput = formatSummaryOutput(
	"count",
	[
		{ path: "src/b.ts", count: 2 },
		{ path: "src/a.ts", count: 7 },
	],
	1,
).content[0].text;
assert(
	"count mode leads with totals, orders by match count, and flags the limit",
	countOutput.startsWith("2 files, 9 matches\nsrc/a.ts: 7") &&
		!countOutput.includes("src/b.ts") &&
		countOutput.includes("1 file limit reached. Use limit=2 for more"),
	JSON.stringify(countOutput),
);

assert(
	"summary modes report empty searches like the built-in tool",
	formatSummaryOutput("files_with_matches", [], 100).content[0].text === "No matches found",
	"empty rows",
);

const rgPath = resolveRipgrepPath();
if (rgPath) {
	const searchDir = mkdtempSync(join(tmpdir(), "pi-grep-summary-"));
	try {
		writeFileSync(join(searchDir, "alpha.ts"), "needle\nneedle\n");
		writeFileSync(join(searchDir, "beta.ts"), "needle\n");
		writeFileSync(join(searchDir, "gamma.md"), "needle\n");
		const files = await runGrepSummary(
			rgPath,
			{ mode: "files_with_matches", pattern: "needle", searchPath: searchDir, glob: "*.ts" },
			{ isDirectory: true, limit: 100 },
		);
		const counts = await runGrepSummary(
			rgPath,
			{ mode: "count", pattern: "NEEDLE", searchPath: searchDir, ignoreCase: true },
			{ isDirectory: true, limit: 100 },
		);
		assert(
			"ripgrep summary modes honor glob and case filters and return relative paths",
			files.content[0].text === "2 files with matches\nalpha.ts\nbeta.ts" &&
				counts.content[0].text === "3 files, 4 matches\nalpha.ts: 2\nbeta.ts: 1\ngamma.md: 1",
			JSON.stringify({ files: files.content[0].text, counts: counts.content[0].text }),
		);

		const singleFile = await runGrepSummary(
			rgPath,
			{ mode: "count", pattern: "needle", searchPath: join(searchDir, "alpha.ts") },
			{ isDirectory: false, limit: 100 },
		);
		assert(
			"searching one file still reports its name and count",
			singleFile.content[0].text === "1 file, 2 matches\nalpha.ts: 2",
			JSON.stringify(singleFile.content[0].text),
		);
	} finally {
		rmSync(searchDir, { recursive: true, force: true });
	}
} else {
	console.log("SKIP: ripgrep summary integration (no rg binary available)");
}

const expandedFailed =
	bashTool
		.renderResult?.(
			{ content: [{ type: "text", text: "Command exited with code 1\nAdditional detail" }] },
			{ expanded: true, isPartial: false },
			theme,
			{ ...bashContext, expanded: true },
		)
		.render(100)
		.join("\n") ?? "";
assert(
	"Ctrl+O preserves complete tool output",
	expandedFailed.includes("Command exited with code 1") &&
		expandedFailed.includes("Additional detail"),
	JSON.stringify(expandedFailed),
);

const collapsedComponent = new MinimalCommand(command, undefined, false, theme).render(24);
const expandedComponent = new MinimalCommand(command, undefined, true, theme).render(24);
assert(
	"command rendering stays compact and expands completely",
	collapsedComponent.length <= 2 &&
		expandedComponent.length > 2 &&
		expandedComponent
			.join("")
			.replace(/^\$ |\s/gm, "")
			.includes("lambda"),
	JSON.stringify({ collapsedComponent, expandedComponent }),
);

emit("session_shutdown");
console.log("All minimal-mode tests passed.");
