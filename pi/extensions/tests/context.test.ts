/**
 * Run: npm run test:extensions
 */

import {
	allocateBarWidths,
	buildContextBreakdown,
	CATEGORY_PASTEL_COLORS,
	buildToolCallLabelMap,
	classifyMessages,
	ContextViewComponent,
	estimateSystemBreakdown,
	estimateTextTokens,
	estimateToolDefinitionTokens,
	filterActiveTools,
	formatTokenCount,
	getActiveContextMessages,
	labelFromToolArgs,
	renderCapacityBar,
	scaleCategoryTokensToUsed,
	truncateContextLabel,
	topNWithRemainder,
} from "../context.ts";
import contextExtension, { collectDiagnostics, diagnosticRows } from "../context.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCompactionModel } from "../lib/compaction-model.ts";
import {
	diagnosticHints,
	parseSavings,
	RequestProfiler,
	summarizeBranchUsage,
	summarizeTiming,
	summarizeToolOutput,
} from "../lib/context-diagnostics.ts";
import { createModelPreferenceStore } from "../model-preference.ts";

function assert(name: string, condition: boolean, details: string): void {
	if (!condition) throw new Error(`FAIL: ${name}\n${details}`);
	console.log(`PASS: ${name}`);
}

function stripAnsi(value: string): string {
	return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as any;

// --- classification and estimates ---

const messages = [
	{
		role: "user",
		content: "Hello world",
		timestamp: 1,
	},
	{
		role: "assistant",
		content: [
			{ type: "text", text: "Sure" },
			{
				type: "toolCall",
				id: "call_1",
				name: "bash",
				arguments: { command: "ls -la src" },
			},
			{
				type: "toolCall",
				id: "call_2",
				name: "read",
				arguments: { path: "/tmp/big.txt" },
			},
		],
		api: "openai-completions",
		provider: "openai",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 2,
	},
	{
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "bash",
		content: [{ type: "text", text: "a".repeat(400) }],
		isError: false,
		timestamp: 3,
	},
	{
		role: "toolResult",
		toolCallId: "call_2",
		toolName: "read",
		content: [{ type: "text", text: "b".repeat(40) }],
		isError: false,
		timestamp: 4,
	},
	{
		role: "user",
		content: "thanks",
		timestamp: 5,
	},
] as any[];

const classified = classifyMessages(messages);
assert(
	"classifies conversation vs tool results and counts turns",
	classified.conversation.turnCount === 2 &&
		classified.toolResults.length === 2 &&
		classified.conversation.total > 0 &&
		classified.toolResults[0].tokens > classified.toolResults[1].tokens,
	JSON.stringify(classified),
);

const mixedMessages = [
	{ role: "system", content: "s".repeat(8000), timestamp: 0 },
	{ role: "system", content: "", sections: { rules: "r".repeat(4000) }, timestamp: 1 },
	{ role: "user", content: "u".repeat(8), timestamp: 2 },
	{
		...messages[1],
		content: [
			{ type: "text", text: "t".repeat(12) },
			{ type: "thinking", thinking: "h".repeat(16) },
			{ type: "toolCall", id: "call_1", name: "bash", arguments: {} },
		],
	},
	{ role: "custom", display: false, content: "h".repeat(20) },
	{ role: "custom", display: true, content: "v".repeat(16) },
	{ role: "compactionSummary", summary: "s".repeat(24) },
	{ role: "branchSummary", summary: "s".repeat(4) },
	{ role: "bashExecution", excludeFromContext: true, command: "ls", output: "b".repeat(1000) },
	messages[2],
];
const mixed = classifyMessages(mixedMessages);
assert(
	"conversation splits visible chat, tool arguments and hidden context without counting system or results",
	mixed.conversation.chat === 9 &&
		mixed.conversation.toolInputs === 2 &&
		mixed.conversation.hidden === 16 &&
		mixed.conversation.total === 27 &&
		mixed.conversation.turnCount === 5 &&
		mixed.toolResults[0].tokens === 100,
	JSON.stringify(mixed),
);
const withoutReportedUsage = buildContextBreakdown({
	systemPrompt: "s".repeat(80),
	allTools: [],
	activeToolNames: [],
	messages: mixedMessages,
});
assert(
	"fallback usage counts the effective system estimate once, not the stored system patches",
	withoutReportedUsage.system.total === 20 && withoutReportedUsage.usedTokens === 147,
	JSON.stringify(withoutReportedUsage),
);

const labels = buildToolCallLabelMap(messages);
assert(
	"labels tool results from assistant call arguments",
	labels.get("call_1") === "bash ls -la src" && labels.get("call_2") === "read /tmp/big.txt",
	JSON.stringify([...labels.entries()]),
);

assert(
	"labelFromToolArgs falls back safely",
	labelFromToolArgs("grep", undefined) === "grep" &&
		labelFromToolArgs("grep", { pattern: "TODO" }) === "grep TODO" &&
		labelFromToolArgs("x", { nested: { a: 1 } }) === "x",
	"fallback labels",
);

const longToolPath =
	"/repo/.cache/generated/vendor/node_modules/@scope/package/deep/components/something.tsx";
const longToolLabel = labelFromToolArgs("read", { path: longToolPath });
assert(
	"tool labels preserve full filenames until render time",
	longToolLabel === `read ${longToolPath}`,
	longToolLabel,
);
const widePathLabel = truncateContextLabel(longToolLabel, 70);
const narrowPathLabel = truncateContextLabel(longToolLabel, 40);
assert(
	"path labels preserve filenames and nearest directories after a leading ellipsis",
	widePathLabel.startsWith("read ...") &&
		narrowPathLabel.startsWith("read ...") &&
		widePathLabel.endsWith("something.tsx") &&
		narrowPathLabel.endsWith("something.tsx") &&
		visibleWidth(widePathLabel) === 70 &&
		visibleWidth(narrowPathLabel) === 40,
	JSON.stringify({ widePathLabel, narrowPathLabel }),
);

const system = estimateSystemBreakdown("BASE".repeat(100) + "\n" + "CTX".repeat(50), {
	cwd: "/tmp",
	contextFiles: [{ path: "AGENTS.md", content: "CTX".repeat(50) }],
	skills: [
		{
			name: "demo",
			description: "skill",
			filePath: "",
			baseDir: "",
			sourceInfo: {} as any,
			disableModelInvocation: false,
		},
	],
	appendSystemPrompt: "APPEND",
	promptGuidelines: ["Be brief"],
});
assert(
	"system breakdown includes meaningful option rows",
	system.total > 0 &&
		system.rows.some((r) => r.label === "Context files") &&
		system.rows.some((r) => r.label === "Skills") &&
		system.rows.some((r) => r.label === "Appended") &&
		system.rows.some((r) => r.label === "Guidelines") &&
		system.rows.some((r) => r.label === "Base prompt" || r.label === "Custom prompt"),
	JSON.stringify(system),
);

assert(
	"estimateTextTokens matches chars/4",
	estimateTextTokens("abcd") === 1 && estimateTextTokens("abcde") === 2,
	"token heuristic",
);

// --- top-five sorting / aggregation ---

const ranked = topNWithRemainder(
	[
		{ label: "a", tokens: 10 },
		{ label: "b", tokens: 50 },
		{ label: "c", tokens: 5 },
		{ label: "d", tokens: 40 },
		{ label: "e", tokens: 30 },
		{ label: "f", tokens: 20 },
		{ label: "g", tokens: 1 },
	],
	5,
);
assert(
	"top five sorts descending and aggregates remainder",
	ranked.top.map((t) => t.label).join(",") === "b,d,e,f,a" &&
		ranked.remainderCount === 2 &&
		ranked.remainderTokens === 6,
	JSON.stringify(ranked),
);

const toolDefinition = {
	name: "bash",
	description: "Run a shell command",
	parameters: { type: "object", properties: { command: { type: "string" } } },
};
const toolTokens = estimateToolDefinitionTokens({
	...toolDefinition,
	promptGuidelines: ["Prefer rg over grep"],
} as any);
assert("tool definition estimate is positive", toolTokens > 0, String(toolTokens));
assert(
	"tool definition excludes system-prompt guidelines",
	toolTokens === estimateToolDefinitionTokens(toolDefinition as any),
	String(toolTokens),
);

// --- active-tool filtering ---

const active = filterActiveTools(
	[
		{ name: "bash", description: "a" },
		{ name: "read", description: "b" },
		{ name: "sleep", description: "c" },
	] as any[],
	["bash", "read"],
);
assert(
	"filters to active tools only",
	active.map((t) => t.name).join(",") === "bash,read",
	JSON.stringify(active),
);

const breakdown = buildContextBreakdown({
	modelId: "gpt-test",
	contextWindow: 100_000,
	usage: { tokens: 12_000, percent: 12, contextWindow: 100_000 },
	systemPrompt: "You are helpful. " + "x".repeat(200),
	systemPromptOptions: {
		cwd: "/repo",
		contextFiles: [{ path: "README.md", content: "hi" }],
	},
	allTools: [
		{
			name: "bash",
			description: "shell " + "y".repeat(100),
			parameters: {},
			promptGuidelines: ["g"],
		},
		{ name: "read", description: "read", parameters: {} },
		{ name: "inactive", description: "z".repeat(5000), parameters: {} },
	] as any[],
	activeToolNames: ["bash", "read"],
	messages,
});
assert(
	"breakdown ignores inactive tools and uses usage for overall",
	breakdown.tools.activeCount === 2 &&
		!breakdown.tools.rows.some((r) => r.label === "inactive") &&
		breakdown.usedTokens === 12_000 &&
		breakdown.usedFromUsage === true &&
		breakdown.toolResults.callCount === 2 &&
		breakdown.conversation.turnCount === 2,
	JSON.stringify(breakdown),
);

// --- proportional colored bar / width safety ---

const widths = allocateBarWidths(
	{ system: 100, tools: 1, conversation: 1000, toolResults: 0 },
	10_000,
	40,
);
assert(
	"bar widths sum to requested width",
	widths.system + widths.tools + widths.conversation + widths.toolResults + widths.remaining === 40,
	JSON.stringify(widths),
);
assert(
	"tiny non-zero category remains distinguishable",
	widths.tools >= 1 && widths.toolResults === 0,
	JSON.stringify(widths),
);

const narrow = allocateBarWidths({ system: 1, tools: 1, conversation: 1, toolResults: 1 }, 100, 3);
assert(
	"narrow bar never overflows width",
	narrow.system + narrow.tools + narrow.conversation + narrow.toolResults + narrow.remaining === 3,
	JSON.stringify(narrow),
);

const lowEstimateSections = { system: 100, tools: 50, conversation: 200, toolResults: 50 }; // sum 400
const scaledTo12k = scaleCategoryTokensToUsed(lowEstimateSections, 12_000);
const scaledSum =
	scaledTo12k.system + scaledTo12k.tools + scaledTo12k.conversation + scaledTo12k.toolResults;
assert(
	"scales section mix to overall used while preserving ratios",
	Math.abs(scaledSum - 12_000) < 1e-6 &&
		Math.abs(scaledTo12k.system / scaledTo12k.tools - 2) < 1e-6 &&
		Math.abs(scaledTo12k.conversation / scaledTo12k.tools - 4) < 1e-6,
	JSON.stringify(scaledTo12k),
);

const barWidth = 100;
const matched = allocateBarWidths(lowEstimateSections, 100_000, barWidth, 12_000);
const colored = matched.system + matched.tools + matched.conversation + matched.toolResults;
assert(
	"12% overall usage yields ~12% colored bar even when estimates are much lower",
	colored === 12 &&
		colored + matched.remaining === barWidth &&
		matched.system > 0 &&
		matched.tools > 0 &&
		matched.conversation > 0 &&
		matched.toolResults > 0,
	JSON.stringify({ matched, colored }),
);

const fallback = allocateBarWidths(lowEstimateSections, 100_000, barWidth, null);
const fallbackColored =
	fallback.system + fallback.tools + fallback.conversation + fallback.toolResults;
assert(
	"unknown usage falls back to estimated section sum for bar fill",
	fallbackColored < colored && fallbackColored + fallback.remaining === barWidth,
	JSON.stringify({ fallback, fallbackColored, colored }),
);

const bar = renderCapacityBar(
	theme,
	{ system: 10, tools: 10, conversation: 10, toolResults: 10 },
	100,
	20,
	40,
);
assert(
	"rendered bar fits width and uses four distinct pastel colors",
	visibleWidth(bar) <= 20 &&
		bar.includes("█") &&
		new Set(Object.values(CATEGORY_PASTEL_COLORS)).size === 4 &&
		Object.values(CATEGORY_PASTEL_COLORS).every((color) => bar.includes(`\x1b[38;5;${color}m`)),
	JSON.stringify({ bar, colors: CATEGORY_PASTEL_COLORS, width: visibleWidth(bar) }),
);

assert(
	"formatTokenCount marks estimates",
	formatTokenCount(1500, true).startsWith("≈") && !formatTokenCount(200_000, false).includes("≈"),
	`${formatTokenCount(1500, true)} ${formatTokenCount(200_000, false)}`,
);

// --- compaction-aware context source ---

const sessionManager = SessionManager.inMemory("/repo");
sessionManager.appendMessage({ role: "user", content: "OLD", timestamp: 1 });
const kept = sessionManager.appendMessage({ role: "user", content: "BEFORE EDIT", timestamp: 2 });
sessionManager.appendCompaction("SUMMARY", kept, 1000);
sessionManager.appendContextEdit(kept, { content: "UPDATED" });
const omitted = sessionManager.appendCustomMessageEntry("fixture", "OMITTED", false);
sessionManager.appendContextEdit(omitted, null);
const activeMessages = getActiveContextMessages(sessionManager);
assert(
	"projects compaction and branch-local context edits without counting replaced or omitted text",
	activeMessages.length === 2 &&
		activeMessages[0].role === "compactionSummary" &&
		activeMessages[1].role === "user" &&
		activeMessages[1].content === "UPDATED",
	JSON.stringify(activeMessages),
);

// --- command registration / closing behavior ---

let registered:
	{ description: string; handler: (args: string, ctx: any) => Promise<void> } | undefined;
const notifications: Array<{ message: string; type?: string }> = [];
let customFactory: any;
let customOptions: any;
let closed = false;

const contextHandlers = new Map<string, (event: any, ctx?: any) => unknown>();
contextExtension({
	registerCommand: (name: string, cmd: any) => {
		if (name === "context") registered = cmd;
	},
	on: (name: string, handler: any) => contextHandlers.set(name, handler),
	getAllTools: () => [],
	getActiveTools: () => [],
} as any);

assert("registers /context command", Boolean(registered), "missing command");

await registered!.handler("", {
	mode: "rpc",
	ui: {
		notify: (message: string, type?: string) => notifications.push({ message, type }),
		custom: async () => undefined,
	},
	model: undefined,
	getContextUsage: () => undefined,
	getSystemPrompt: () => "",
	getSystemPromptOptions: () => ({ cwd: "/tmp" }),
	sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
});
assert(
	"non-TUI mode shows error notification",
	notifications.some((n) => n.type === "error" && n.message.includes("/context")),
	JSON.stringify(notifications),
);

await registered!.handler("", {
	mode: "tui",
	ui: {
		notify: () => undefined,
		custom: async (_fn: any, options: any) => {
			customFactory = _fn;
			customOptions = options;
			const component = _fn(
				{ terminal: { rows: 8 }, requestRender: () => undefined },
				theme,
				undefined,
				() => {
					closed = true;
				},
			);
			component.handleInput("\x1b"); // escape
			return undefined;
		},
	},
	model: { id: "m", contextWindow: 1000 },
	getContextUsage: () => ({ tokens: 10, percent: 1, contextWindow: 1000 }),
	getSystemPrompt: () => "sys",
	getSystemPromptOptions: () => ({ cwd: "/tmp" }),
	sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
});
assert(
	"TUI custom view uses a full-screen overlay and closes on Escape",
	closed &&
		Boolean(customFactory) &&
		customOptions?.overlay === true &&
		customOptions.overlayOptions.width === "100%" &&
		customOptions.overlayOptions.maxHeight === "100%",
	JSON.stringify({ closed, customOptions }),
);

closed = false;
const view = new ContextViewComponent(
	buildContextBreakdown({
		modelId: "m",
		contextWindow: 1000,
		usage: { tokens: null, percent: null },
		systemPrompt: "",
		allTools: [],
		activeToolNames: [],
		messages: [],
	}),
	theme,
	() => {
		closed = true;
	},
);
view.handleInput("\x03"); // ctrl+c
assert("view closes on Ctrl+C", closed, "ctrl+c");

const rendered = new ContextViewComponent(breakdown, theme, () => undefined).render(60);
assert(
	"rendered full-screen view uses standard chrome and one padded footer row",
	rendered.every((line) => visibleWidth(line) === 60) &&
		rendered.at(-1)?.trim() === "" &&
		rendered.at(-2)?.includes("Ctrl+C") === true &&
		rendered.at(-3)?.trim() !== "",
	rendered.join("\n"),
);
assert(
	"rendered lines fit width and include hierarchy",
	rendered.every((line) => visibleWidth(line) <= 60) &&
		rendered.some((l) => l.includes("Context")) &&
		rendered.some((l) => l.includes("SYSTEM")) &&
		rendered.some((l) => l.includes("TOOLS")) &&
		rendered.some((l) => l.includes("CONVERSATION")) &&
		rendered.some((l) => l.includes("Visible chat") && l.includes("≈6")) &&
		rendered.some((l) => l.includes("Tool inputs") && l.includes("≈14")) &&
		rendered.some((l) => l.includes("Hidden context") && l.includes("≈0")) &&
		rendered.some((l) => l.includes("TOOL RESULTS")) &&
		rendered.some((l) => l.includes("Free")) &&
		rendered.some((l) => l.includes("Esc")),
	rendered.join("\n"),
);
const toolsTitleLine = rendered.find((line) => line.includes("TOOLS"));
const toolRowLine = rendered.find((line) => line.includes("bash"));
assert(
	"context section rows align with their titles",
	Boolean(toolsTitleLine && toolRowLine) &&
		stripAnsi(toolsTitleLine!).indexOf("TOOLS") === stripAnsi(toolRowLine!).indexOf("bash"),
	JSON.stringify({ toolsTitleLine, toolRowLine }),
);

const longLabelBreakdown = {
	...breakdown,
	toolResults: {
		...breakdown.toolResults,
		callCount: 1,
		rows: [{ label: longToolLabel, tokens: 1234 }],
		remainderCount: 0,
		remainderTokens: 0,
	},
};
const wideLongLabel = new ContextViewComponent(longLabelBreakdown, theme, () => undefined)
	.render(80)
	.find((line) => line.includes("read ..."));
const narrowLongLabel = new ContextViewComponent(longLabelBreakdown, theme, () => undefined)
	.render(50)
	.find((line) => line.includes("read ..."));
assert(
	"context rows use available width and prefix truncated paths with three dots",
	Boolean(wideLongLabel && narrowLongLabel) &&
		wideLongLabel!.includes("read ...") &&
		narrowLongLabel!.includes("read ...") &&
		wideLongLabel!.includes("something.tsx") &&
		narrowLongLabel!.includes("something.tsx") &&
		visibleWidth(wideLongLabel!) === 80 &&
		visibleWidth(narrowLongLabel!) === 50,
	JSON.stringify({ wideLongLabel, narrowLongLabel }),
);
assert(
	"context header truncates without an ellipsis",
	!rendered.find((line) => line.includes("Context"))?.endsWith("..."),
	rendered.join("\n"),
);

const emptyRendered = new ContextViewComponent(
	buildContextBreakdown({
		allTools: [],
		activeToolNames: [],
		messages: [],
	}),
	theme,
	() => undefined,
).render(40);
assert(
	"handles no model / empty session",
	emptyRendered.some((l) => l.includes("No model")) &&
		emptyRendered.every((l) => visibleWidth(l) <= 40),
	emptyRendered.join("\n"),
);

const tinyRendered = new ContextViewComponent(breakdown, theme, () => undefined, {
	terminal: { rows: 3 },
	requestRender: () => undefined,
} as any).render(20);
assert(
	"handles narrow terminals and tiny heights",
	tinyRendered.length === 3 && tinyRendered.every((line) => visibleWidth(line) === 20),
	tinyRendered.map((line) => `${visibleWidth(line)}:${line}`).join("\n"),
);

function bus() {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(name: string, fn: (data: unknown) => void) {
			const set = listeners.get(name) ?? new Set();
			set.add(fn);
			listeners.set(name, set);
			return () => set.delete(fn);
		},
		emit(name: string, data: unknown) {
			for (const fn of listeners.get(name) ?? []) fn(data);
		},
	};
}

const usage = (input: number, cacheRead: number, output: number, cost = 0, billed = false) => ({
	input,
	output,
	cacheRead,
	cacheWrite: 0,
	totalTokens: input + cacheRead + output,
	cost: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: cost,
		totalFromProvider: billed,
	},
});
const assistantEntry = (usage: unknown) => ({
	type: "message",
	message: { role: "assistant", provider: "p", model: "m", usage },
});
const toolResult = (id: string, toolName: string, text: string, extra: object = {}) => ({
	role: "toolResult",
	toolCallId: id,
	toolName,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 1,
	...extra,
});

async function diagnosticsTests(): Promise<void> {
	// --- tool output by tool and summary savings ---
	assert("parses summary savings labels", parseSavings("~12.3k → 300 tokens") === 12_000, "");
	assert("rejects unknown savings labels", parseSavings("about half") === undefined, "");
	const big = "x".repeat(16_000); // ≈4k tokens
	const summarized = toolResult("s1", "bash", "short summary", {
		details: { originalOutput: "y".repeat(40_000), summarySavings: "~10k → 4 tokens" },
	});
	const stats = summarizeToolOutput([
		{ role: "assistant", content: [{ type: "toolCall", name: "bash", id: "a", arguments: {} }] },
		toolResult("a", "bash", big),
		toolResult("b", "read", "r".repeat(400)),
		toolResult("c", "read", "r".repeat(400)),
		summarized,
		toolResult("j", "job_result", "done", {
			details: { summary: { savings: "~5k → 100 tokens" } },
		}),
		toolResult("e", "bash", "z".repeat(40_000), {
			isError: true,
			details: { originalOutput: "q".repeat(80_000) },
		}),
		{ role: "user", content: "not a tool", timestamp: 1 },
	] as any);
	assert(
		"aggregates tool output by tool, largest first",
		stats.rows[0].tool === "bash" &&
			stats.rows[0].calls === 3 &&
			stats.rows.find((r) => r.tool === "read")?.calls === 2 &&
			stats.totalTokens === stats.rows.reduce((a, r) => a + r.tokens, 0),
		JSON.stringify(stats),
	);
	assert(
		"summary savings use originalOutput, else the savings label, and skip errors",
		stats.summaries.outputs === 2 &&
			stats.summaries.savedTokens ===
				10_000 - Math.ceil(("short summary".length + 0) / 4) + 4_900 &&
			stats.largeBash.total === 2 &&
			stats.largeBash.summarized === 1 &&
			stats.largeBash.skipped === 1,
		JSON.stringify(stats.summaries),
	);

	const requested = summarizeToolOutput([
		{
			role: "assistant",
			content: [{ type: "toolCall", name: "bash", id: "exact", arguments: { summarize: true } }],
		},
		toolResult("exact", "bash", "x".repeat(6_000)),
		toolResult("small", "bash", "x".repeat(5_996)),
		toolResult("unknown", "bash", big),
	] as any);
	assert(
		"unknown calls aren't classified as skipped or failed",
		requested.largeBash.total === 2 &&
			requested.largeBash.requestedWithoutSummary === 1 &&
			requested.largeBash.skipped === 0,
		JSON.stringify(requested),
	);

	// --- branch usage: input-weighted cache rate, uncached requests, recorded auxiliary ---
	const branch = [
		{ type: "message", message: { role: "assistant", usage: usage(1000, 0, 50, 0.01) } },
		{ type: "message", message: { role: "user" } },
		{ type: "message", message: { role: "assistant", usage: usage(100, 900, 20, 0.002) } },
		{ type: "message", message: { role: "assistant", usage: usage(800, 0, 10, 0.008) } },
		{ type: "message", message: { role: "assistant", usage: usage(0, 0, 0) } },
		{ type: "compaction", usage: usage(500, 0, 100, 0.005, true) },
		{ type: "branch_summary", usage: usage(200, 0, 40, 0.001, true) },
	];
	const branchUsage = summarizeBranchUsage(branch);
	assert(
		"cache rate is input-weighted; uncached counts every prompt request, first included",
		branchUsage.conversation.requests === 3 &&
			branchUsage.cache.promptTokens === 2800 &&
			Math.abs(branchUsage.cache.rate! - 900 / 2800) < 1e-9 &&
			branchUsage.cache.promptRequests === 3 &&
			branchUsage.cache.uncached === 2,
		JSON.stringify(branchUsage.cache),
	);
	assert(
		"conversation and recorded summary usage are separate, billed flag honest",
		Math.abs(branchUsage.conversation.cost - 0.02) < 1e-9 &&
			!branchUsage.conversation.billed &&
			branchUsage.recordedAuxiliary.requests === 2 &&
			branchUsage.recordedAuxiliary.billed,
		JSON.stringify(branchUsage),
	);
	assert("no usage reports no rate", summarizeBranchUsage([]).cache.rate === null, "");

	// --- prompt pricing uses the recorded buckets and each request's own uncached rate ---
	const withReads = assistantEntry({
		input: 100,
		cacheRead: 800,
		cacheWrite: 100,
		cacheWrite1h: 100,
		output: 10,
		cost: {
			input: 0.01,
			cacheRead: 0.008,
			cacheWrite: 0.02,
			output: 0.05,
			total: 0.2,
			totalFromProvider: true,
		},
	});
	const withWrites = assistantEntry({
		input: 200,
		cacheRead: 0,
		cacheWrite: 100,
		cost: { input: 0.1, cacheWrite: 0.08, total: 0.2, totalFromProvider: true },
	});
	const mixedPrices = summarizeBranchUsage([withReads, withWrites]);
	const { promptCost, savings } = mixedPrices.cache;
	assert(
		"prices mixed-rate requests separately, including reads and writes but not output or billed totals",
		mixedPrices.cache.promptTokens === 1300 &&
			mixedPrices.cache.uncached === 1 &&
			mixedPrices.conversation.billed &&
			Math.abs(promptCost.input! - 0.11) < 1e-9 &&
			promptCost.cacheRead === 0.008 &&
			Math.abs(promptCost.cacheWrite! - 0.1) < 1e-9 &&
			savings.requests === 2 &&
			Math.abs(savings.withoutCache - 0.25) < 1e-9 &&
			Math.abs(savings.net - 0.032) < 1e-9,
		JSON.stringify(mixedPrices),
	);
	const unpriced = summarizeBranchUsage([
		assistantEntry({
			input: 100,
			cacheRead: 900,
			cacheWrite: 0,
			cost: { input: 0, total: 0.02, totalFromProvider: true },
		}),
		assistantEntry({
			input: 100,
			cacheRead: 0,
			cacheWrite: 50,
			cost: { input: 0.01, cacheWrite: 0 },
		}),
	]);
	assert(
		"missing and zero prices are unknown even with a billed total or other priced tokens",
		unpriced.cache.promptRequests === 2 &&
			unpriced.cache.rate === 900 / 1150 &&
			unpriced.cache.promptCost.input === null &&
			unpriced.cache.promptCost.cacheRead === null &&
			unpriced.cache.promptCost.cacheWrite === null &&
			unpriced.cache.savings.requests === 0,
		JSON.stringify(unpriced.cache),
	);
	const partlyComparable = summarizeBranchUsage([
		withReads,
		assistantEntry({ input: 0, cacheRead: 100, cacheWrite: 0, cost: { cacheRead: 0.001 } }),
	]);
	assert(
		"fully cached prompts contribute costs but cannot borrow an uncached rate from another request",
		partlyComparable.cache.promptRequests === 2 &&
			Math.abs(partlyComparable.cache.promptCost.cacheRead! - 0.009) < 1e-9 &&
			partlyComparable.cache.savings.requests === 1 &&
			Math.abs(partlyComparable.cache.savings.withoutCache - 0.1) < 1e-9,
		JSON.stringify(partlyComparable.cache),
	);

	const olderUncached = assistantEntry({
		input: 9000,
		cacheRead: 0,
		cacheWrite: 0,
		cost: { input: 0.09 },
	});
	const windowEntries = [
		olderUncached,
		olderUncached,
		...Array.from({ length: 9 }, () => withReads),
		assistantEntry({ input: 100, cacheRead: 0, cacheWrite: 400 }), // Eligible, but unpriced.
		assistantEntry(usage(0, 0, 10)), // Output-only.
		assistantEntry(usage(0, 0, 0)),
		assistantEntry(undefined),
		assistantEntry({ input: 100, cacheWrite: 0 }), // Incomplete prompt counters.
		{ type: "message", message: { role: "toolResult", usage: withReads.message.usage } },
		{ type: "compaction", usage: withReads.message.usage },
		{ type: "branch_summary", usage: withReads.message.usage },
		{ type: "usage", kind: "cache_warm", usage: withReads.message.usage },
	];
	const windowed = summarizeBranchUsage(windowEntries);
	assert(
		"recent cache stats use the last ten eligible requests, not the last ten entries or priced requests",
		windowed.cache.promptRequests === 12 &&
			windowed.cache.uncached === 3 &&
			windowed.cache.rate === 7200 / 27_500 &&
			windowed.cache.savings.requests === 11 &&
			windowed.recentCache.promptRequests === 10 &&
			windowed.recentCache.uncached === 1 &&
			windowed.recentCache.rate === 7200 / 9500 &&
			windowed.recentCache.savings.requests === 9 &&
			windowed.recordedAuxiliary.requests === 2,
		JSON.stringify(windowed),
	);

	// --- request timing with honest boundaries ---
	let now = 0;
	const profiler = new RequestProfiler(() => now);
	const assistant = (stopReason = "stop", output = 100, reasoning?: number) => ({
		role: "assistant",
		provider: "p",
		model: "m",
		stopReason,
		usage: { ...usage(10, 0, output), ...(reasoning === undefined ? {} : { reasoning }) },
	});
	// Retry inside one message keeps the latest dispatch.
	profiler.onRequest();
	now = 100;
	profiler.onRequest();
	now = 300;
	profiler.onMessageStart(assistant() as any);
	profiler.onMessageUpdate(assistant() as any, { type: "start" });
	now = 1100;
	profiler.onMessageUpdate(assistant() as any, { type: "text_delta" });
	now = 3100;
	profiler.onMessageEnd(assistant("stop", 100) as any);
	// Hidden reasoning is excluded from the streamed rate.
	profiler.onRequest();
	now = 3600;
	profiler.onMessageStart(assistant() as any);
	profiler.onMessageUpdate(assistant() as any, { type: "text_delta" });
	now = 4600;
	profiler.onMessageEnd(assistant("stop", 150, 100) as any);
	// Aborted, never-streamed and unfinished requests are not timed.
	profiler.onRequest();
	profiler.onMessageStart(assistant() as any);
	profiler.onMessageUpdate(assistant() as any, { type: "text_delta" });
	profiler.onMessageEnd(assistant("aborted") as any);
	profiler.onRequest();
	profiler.onMessageStart(assistant() as any);
	profiler.onMessageEnd(assistant("stop") as any);
	profiler.onRequest();
	profiler.onMessageStart(assistant() as any);
	profiler.onAgentEnd();
	profiler.onMessageEnd(assistant("stop") as any);
	profiler.onMessageEnd({ role: "user" } as any);
	const samples = profiler.samples;
	assert(
		"first token runs from latest dispatch to first delta; rate from streamed tokens",
		samples.length === 4 &&
			samples[0].firstTokenMs === 1000 &&
			samples[0].tokensPerSecond === 50 &&
			samples[1].firstTokenMs === 500 &&
			samples[1].tokensPerSecond === 50 &&
			samples[2].outcome === "aborted" &&
			samples[2].firstTokenMs === undefined &&
			samples[3].firstTokenMs === undefined,
		JSON.stringify(samples),
	);
	const timing = summarizeTiming(samples);
	assert(
		"timing summary uses medians and counts aborted requests",
		timing.timed === 2 &&
			timing.medianFirstTokenMs === 750 &&
			timing.lastFirstTokenMs === 500 &&
			timing.medianTokensPerSecond === 50 &&
			timing.aborted === 1,
		JSON.stringify(timing),
	);
	for (let i = 0; i < 60; i++) {
		profiler.onMessageStart(assistant() as any);
		profiler.onMessageEnd(assistant() as any);
	}
	assert("profiler keeps a bounded window", profiler.samples.length === 50, "");
	profiler.reset();
	assert("profiler resets", profiler.samples.length === 0, "");

	// --- rendering: preserved sections, wide and narrow layouts, scrolling ---
	const diagnostics = {
		toolOutput: stats,
		usage: branchUsage,
		timing,
		percent: 85,
		// Provider usage can differ from the raw estimate; the share uses the estimate.
		usedTokens: 6000,
		estimatedTokens: 20_000,
		compaction: {
			strategy: "adaptive",
			toolSummaries: {
				available: true,
				attempts: 2,
				used: 1,
				priced: 1,
				usage: { ...branchUsage.conversation, cost: 0.04, billed: false },
			},
			checkpoint: "ready" as const,
			checkpointsStarted: 2,
			checkpointsFailed: 0,
			hits: 1,
			misses: 0,
			discarded: 1,
			unusedCheckpointUsage: {
				requests: 1,
				input: 3000,
				output: 300,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0.03,
				billed: false,
			},
		},
	};
	const hints = diagnosticHints(diagnostics);
	assert(
		"hints are grounded and capped",
		hints.length === 3 &&
			hints[0].includes("85% full") &&
			hints.some((h) => /^Tool output is 71% of context/.test(h)) &&
			hints.some((h) => h.includes("summarize: true")),
		JSON.stringify(hints),
	);
	assert(
		"tool output share never exceeds 100%",
		diagnosticHints({ ...diagnostics, percent: null, estimatedTokens: 100 }).some((h) =>
			h.startsWith("Tool output is 100% of context"),
		),
		"",
	);
	const rows = Object.fromEntries(diagnosticRows(diagnostics));
	assert(
		"adoption and partial pricing are labeled separately",
		rows["Large Bash"].join(" ") === "1/2 summarized 1 not requested" &&
			rows["Summary calls"].join(" ").includes("1 fell back ~$0.04 (1/2 priced)"),
		JSON.stringify(rows),
	);
	const unavailable = diagnosticHints({
		...diagnostics,
		compaction: {
			...diagnostics.compaction,
			toolSummaries: { ...diagnostics.compaction.toolSummaries, available: false },
		},
	});
	assert(
		"only suggest settings for unavailable summaries",
		unavailable.some((h) => h.includes("/foreman:settings")) &&
			!diagnosticHints({ ...diagnostics, compaction: undefined }).some((h) =>
				h.includes("/foreman:settings"),
			),
		JSON.stringify(unavailable),
	);
	assert(
		"rows report cache, timing, checkpoints and unused checkpoint spend",
		rows.Cache[0] === "Branch: 32% read" &&
			rows["Cache recent"][0] === "Last 3: 32% read" &&
			rows["First token"].join(" · ") ===
				"0.8s median · last 0.5s · 2 timed in the last 50 requests · 1 aborted" &&
			rows.Cache.includes("2/3 uncached") &&
			rows.Compaction.join(" · ") ===
				"adaptive · checkpoint ready · 1 hit · 0 misses · 1 discarded" &&
			rows.Usage.some((u) => u.startsWith("unused checkpoints ≈3k in ~$0.03")),
		JSON.stringify(rows),
	);
	const rowsFor = (usage: typeof branchUsage) =>
		Object.fromEntries(diagnosticRows({ ...diagnostics, usage }));
	const pricedRows = rowsFor(mixedPrices);
	assert(
		"prompt costs and savings stay estimated even when request totals were billed",
		pricedRows["Prompt est."].join(" · ") ===
			"Uncached ~$0.11 · Cache read ~$0.0080 · Cache write ~$0.10" &&
			pricedRows["Savings est."].includes("Branch: 13% less (~$0.03)") &&
			pricedRows.Usage.includes("$0.40 conversation"),
		JSON.stringify(pricedRows),
	);
	const writeRows = rowsFor(summarizeBranchUsage([withWrites]));
	const unpricedRows = rowsFor(unpriced);
	assert(
		"distinguishes extra spend, absent token buckets, and unknown prices",
		writeRows["Savings est."].includes("Branch: 20% more (~$0.03)") &&
			writeRows["Prompt est."].includes("Cache read none") &&
			unpricedRows["Prompt est."].every((row) => row.endsWith("unknown")) &&
			unpricedRows["Savings est."][0] === "comparison unavailable",
		JSON.stringify({ writeRows, unpricedRows }),
	);
	const tinyPriceRows = rowsFor(
		summarizeBranchUsage([
			assistantEntry({ input: 1, cacheRead: 0, cacheWrite: 0, cost: { input: 0.000001 } }),
		]),
	);
	assert(
		"small positive cost does not round to zero, but a comparable uncached request has no net savings",
		tinyPriceRows["Prompt est."].includes("Uncached <$0.0001") &&
			tinyPriceRows["Savings est."].includes("Branch: no net change"),
		JSON.stringify(tinyPriceRows),
	);
	for (const width of [100, 60, 42, 34]) {
		const lines = new ContextViewComponent(breakdown, theme, () => undefined, undefined, {
			...diagnostics,
			usage: windowed,
		}).render(width);
		assert(
			`diagnostics fit width ${width} and show both cache scopes and pricing coverage`,
			lines.every((line) => visibleWidth(line) === width) &&
				lines.some((l) => l.includes("TOOL RESULTS")) &&
				lines.some((l) => l.includes("DIAGNOSTICS")) &&
				lines.some((l) => l.includes("Branch: 26% read")) &&
				lines.some((l) => l.includes("Last 10: 76% read")) &&
				lines.some((l) => l.includes("Branch: 52% less (~$0.56)")) &&
				lines.some((l) => l.includes("Recent: 62% less (~$0.56)")) &&
				lines.some((l) => l.includes("Branch: 11/12 compared")) &&
				lines.some((l) => l.includes("Recent: 9/10 compared")),
			lines.join("\n"),
		);
	}
	const scrolled = new ContextViewComponent(
		breakdown,
		theme,
		() => undefined,
		{
			terminal: { rows: 12 },
			requestRender: () => undefined,
		} as any,
		diagnostics,
	);
	const top = scrolled.render(70);
	scrolled.handleInput("\x1b[F"); // End
	const bottom = scrolled.render(70);
	assert(
		"keyboard scrolling reaches the diagnostics",
		!top.some((l) => l.includes("Usage")) && bottom.some((l) => l.includes("→")),
		bottom.join("\n"),
	);
	assert(
		"missing data is reported, not invented",
		diagnosticRows({
			toolOutput: summarizeToolOutput([]),
			usage: summarizeBranchUsage([
				assistantEntry(usage(0, 0, 0)),
				assistantEntry(usage(0, 0, 10)),
			]),
			timing: summarizeTiming([]),
			percent: null,
			usedTokens: null,
			estimatedTokens: 0,
		})
			.map(([, v]) => v.join(" · "))
			.join("|") ===
			"none in context|none in context|no reported prompt usage|no requests since load|telemetry unavailable|no cost reported",
		"",
	);

	// --- extension wiring: events feed the profiler; /context opens with diagnostics ---
	let clock = 0;
	const realNow = performance.now;
	performance.now = () => clock;
	try {
		const msg = assistant("stop", 80);
		contextHandlers.get("session_start")!({});
		assert(
			"before_provider_request leaves the payload unchanged",
			contextHandlers.get("before_provider_request")!({ payload: { a: 1 } }) === undefined,
			"",
		);
		clock = 2000;
		contextHandlers.get("message_start")!({ message: msg });
		contextHandlers.get("message_update")!({
			message: msg,
			assistantMessageEvent: { type: "text_delta" },
		});
		clock = 3000;
		contextHandlers.get("message_end")!({ message: msg });
	} finally {
		performance.now = realNow;
	}
	let opened: string[] = [];
	const events = bus();
	await registered!.handler("", {
		mode: "tui",
		ui: {
			notify: () => undefined,
			custom: async (factory: any) => {
				const component = factory(
					{ terminal: { rows: 80 }, requestRender: () => undefined },
					theme,
					undefined,
					() => undefined,
				);
				opened = component.render(90);
			},
		},
		model: { id: "m", contextWindow: 1000 },
		getContextUsage: () => ({ tokens: 10, percent: 1, contextWindow: 1000 }),
		getSystemPrompt: () => "sys",
		getSystemPromptOptions: () => ({ cwd: "/tmp" }),
		sessionManager: {
			buildSessionProjection: () => ({ messages: [] }),
			getBranch: () => windowEntries,
		},
	});
	assert(
		"/context shows timing from events and cache estimates from branch entries",
		opened.some((l) => l.includes("2.0s median")) &&
			opened.some((l) => l.includes("Last 10: 76% read")) &&
			opened.some((l) => l.includes("Branch: 52% less (~$0.56)")),
		opened.join("\n"),
	);
	contextHandlers.get("session_start")!({});
	const reset = collectDiagnostics(
		{ events } as any,
		{ sessionManager: {} } as any,
		[],
		{ percent: null, usedTokens: null },
		new RequestProfiler(),
	);
	assert(
		"diagnostics tolerate missing branch access and absent compaction extension",
		reset.compaction === undefined && reset.usage.cache.rate === null,
		JSON.stringify(reset),
	);

	await compactionTelemetryTests();
}

async function compactionTelemetryTests(): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pi-context-telemetry-"));
	try {
		const store = createModelPreferenceStore(join(dir, "compaction-model.json"));
		store.write({
			provider: "openai-codex",
			id: "gpt-6.2-sol",
			thinkingLevel: "low",
			speed: "standard",
		});
		const model = {
			provider: "openai-codex",
			id: "gpt-6.2-sol",
			name: "Sol",
			reasoning: true,
			contextWindow: 272_000,
			maxTokens: 128_000,
		};
		const manager = SessionManager.inMemory("/tmp/foreman-telemetry");
		manager.appendMessage({ role: "user", content: "work", timestamp: 1 } as any);
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "x",
			provider: "x",
			model: "x",
			usage: usage(1, 0, 1),
			stopReason: "stop",
			timestamp: 1,
		} as any);
		const handlers = new Map<string, any>();
		const events = bus();
		let gate: Promise<void> | undefined;
		const pi = {
			events,
			appendEntry: (type: string, data?: unknown) => manager.appendCustomEntry(type, data),
			getThinkingLevel: () => "off",
			getSettings: () => ({}),
			registerCommand: (name: string, command: unknown) => handlers.set(name, command),
			on: (name: string, handler: unknown) => handlers.set(name, handler),
		};
		const actions = registerCompactionModel(
			pi as any,
			store,
			createModelPreferenceStore(join(dir, "summary.json")),
		);
		const ctx: any = {
			model,
			cwd: "/tmp",
			scopedModels: [{ model }],
			sessionManager: manager,
			ui: { notify: () => undefined },
			isIdle: () => true,
			hasPendingMessages: () => false,
			getContextUsage: () => ({ tokens: 250_000, contextWindow: 272_000, percent: 92 }),
			modelRegistry: {
				getAvailable: () => [model],
				streamSimple: () => ({
					result: async () => (
						await gate,
						{
							stopReason: "stop",
							content: [{ type: "text", text: "CHECKPOINT" }],
							usage: usage(2000, 0, 200, 0.02),
						}
					),
				}),
			},
		};
		const read = () => {
			const request: { telemetry?: any } = {};
			collectDiagnostics(
				{ events } as any,
				{ sessionManager: manager } as any,
				[],
				{ percent: null, usedTokens: null },
				new RequestProfiler(),
			);
			events.emit("foreman:compaction-telemetry", request);
			return request.telemetry;
		};
		const settle = async () => {
			handlers.get("agent_settled")({ aborted: false }, ctx);
			await new Promise((resolve) => setTimeout(resolve, 5));
		};
		assert("no telemetry before the session starts", read() === undefined, "");
		handlers.get("session_start")({}, ctx);
		actions.setStrategy("adaptive");
		assert("telemetry answers once started", read()?.checkpoint === "none", JSON.stringify(read()));
		await settle();
		assert(
			"a single turn is never checkpointed alone",
			read().checkpointsStarted === 0,
			JSON.stringify(read()),
		);
		manager.appendMessage({ role: "user", content: "x".repeat(82_000), timestamp: 2 } as any);
		await settle();
		assert(
			"checkpoint lifecycle reports ready",
			read().checkpoint === "ready" && read().checkpointsStarted === 1,
			JSON.stringify(read()),
		);
		handlers.get("session_tree")({}, ctx);
		let t = read();
		assert(
			"a discarded ready checkpoint counts as unused spend",
			t.checkpoint === "none" &&
				t.discarded === 1 &&
				t.unusedCheckpointUsage.requests === 1 &&
				t.unusedCheckpointUsage.input === 2000,
			JSON.stringify(t),
		);
		await settle();
		const compactEvent = () => ({
			reason: "threshold",
			signal: new AbortController().signal,
			branchEntries: manager.getBranch(),
			preparation: {
				firstKeptEntryId: manager.getBranch().at(-1)!.id,
				messagesToSummarize: [{ role: "user", content: "x", timestamp: 1 }],
				turnPrefixMessages: [],
				isSplitTurn: false,
				tokensBefore: 1,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
			},
		});
		const compactWritten = (compaction: any) =>
			handlers.get("session_compact")(
				{ compactionEntry: { details: compaction.details }, fromExtension: true },
				ctx,
			);
		const hit = await handlers.get("session_before_compact")(compactEvent(), ctx);
		assert("a proposed checkpoint is not yet a hit", read().hits === 0, JSON.stringify(read()));
		compactWritten(hit.compaction);
		const miss = await handlers.get("session_before_compact")(compactEvent(), ctx);
		compactWritten(miss.compaction);
		t = read();
		assert(
			"hits count on write, misses and unused spend once",
			hit.compaction.details.foremanCheckpoint === true &&
				miss.compaction.details.foremanCheckpoint === undefined &&
				t.hits === 1 &&
				t.misses === 1 &&
				t.discarded === 1 &&
				t.unusedCheckpointUsage.requests === 1,
			JSON.stringify(t),
		);
		await settle();
		const failed = await handlers.get("session_before_compact")(compactEvent(), ctx);
		handlers.get("session_compact_failed")({}, ctx);
		t = read();
		assert(
			"a proposal Pi failed to write is a miss with unused spend",
			failed.compaction.details.foremanCheckpoint === true &&
				t.hits === 1 &&
				t.misses === 2 &&
				t.discarded === 2 &&
				t.unusedCheckpointUsage.requests === 2,
			JSON.stringify(t),
		);
		// A late result from a retired session is never charged to the new one.
		handlers.get("session_compact")({ compactionEntry: {}, fromExtension: false }, ctx);
		let release!: () => void;
		gate = new Promise<void>((resolve) => (release = resolve));
		await settle();
		assert("generating state is reported", read().checkpoint === "generating", "");
		handlers.get("session_start")({}, ctx);
		actions.setStrategy("adaptive");
		release();
		await new Promise((resolve) => setTimeout(resolve, 5));
		t = read();
		assert(
			"late result stays with the retired session",
			t.discarded === 0 && t.unusedCheckpointUsage.requests === 0 && t.checkpointsFailed === 0,
			JSON.stringify(t),
		);
		gate = undefined;
		handlers.get("session_shutdown")({}, ctx);
		assert("shutdown stops answering", read() === undefined, "");
		handlers.get("session_start")({}, ctx);
		actions.setStrategy("adaptive");
		assert("a new session starts from zero", read().hits === 0 && read().discarded === 0, "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

await diagnosticsTests();
console.log("\nAll context tests passed.");
