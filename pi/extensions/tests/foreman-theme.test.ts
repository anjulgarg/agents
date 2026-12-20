import check from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { visibleWidth } from "@earendil-works/pi-tui";
import foremanTheme, {
	computeSessionUsage,
	contextRailPercent,
	createFooter,
	formatCacheHitRate,
	formatSessionCost,
	findEditorRuleIndex,
	formatEditorTopBorder,
	formatExtensionStatuses,
	formatGitBranch,
	formatModelStatus,
	getMemoizedSessionName,
	isBareSlashCommandContext,
	isEmptySlashArgumentContext,
	isSlashCommandNamePrefix,
	piLogo,
	readGitContext,
	splitContextRail,
} from "../foreman-theme.ts";

import {
	codexAccountFingerprint,
	readSharedQuota,
	serveSharedQuota,
} from "../lib/foreman-quota.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function assert(name: string, condition: boolean, details: string): void {
	if (!condition) throw new Error(`FAIL: ${name}\n${details}`);
	console.log(`PASS: ${name}`);
}

const quotaListeners = new Map<string, (data: unknown) => void>();
const quotaBus = {
	events: {
		on: (name: string, fn: (data: unknown) => void) => {
			quotaListeners.set(name, fn);
			return () => quotaListeners.delete(name);
		},
		emit: (name: string, data: unknown) => quotaListeners.get(name)?.(data),
	},
} as any;
const quotaAccount = codexAccountFingerprint("fixture-account")!;
const stopSharing = serveSharedQuota(quotaBus, () => ({
	provider: "openai-codex",
	account: quotaAccount,
	quota: { fiveHourRemaining: 64 },
}));
assert(
	"child quota is shared only for a verified matching provider and account",
	readSharedQuota(quotaBus, "openai-codex", quotaAccount)?.fiveHourRemaining === 64 &&
		readSharedQuota(quotaBus, "openai-codex", codexAccountFingerprint("other-account")) ===
			undefined &&
		readSharedQuota(quotaBus, "openai-codex", undefined) === undefined &&
		readSharedQuota(quotaBus, "other-provider", quotaAccount) === undefined,
	"only passive display values should cross the event bus",
);
stopSharing();

assert(
	"empty slash-argument context requires trailing whitespace and no args",
	isEmptySlashArgumentContext("/git:branch ") &&
		isEmptySlashArgumentContext("/git:worktree   ") &&
		!isEmptySlashArgumentContext("/git:worktree") &&
		!isEmptySlashArgumentContext("/git:worktree feat") &&
		!isEmptySlashArgumentContext("not a command"),
	"isEmptySlashArgumentContext",
);
assert(
	"bare slash-command context is a completed name with no trailing space",
	isBareSlashCommandContext("/git:branch") &&
		!isBareSlashCommandContext("/git:branch ") &&
		!isBareSlashCommandContext("/git:branch main"),
	"isBareSlashCommandContext",
);
assert(
	"slash command-name prefixes stop at the first space",
	isSlashCommandNamePrefix("/git:br") &&
		isSlashCommandNamePrefix("/model") &&
		!isSlashCommandNamePrefix("main") &&
		!isSlashCommandNamePrefix("/git:branch "),
	"isSlashCommandNamePrefix",
);

assert(
	"uses one compact icon before the branch",
	formatGitBranch("main", false) === " main" &&
		formatGitBranch("feature/test", true) === "󰙅 feature/test",
	`${formatGitBranch("main", false)} | ${formatGitBranch("feature/test", true)}`,
);
assert(
	"formats model and thinking as compact lowercase text",
	formatModelStatus("GPT-5.6 Sol", "medium") === "gpt-5.6 sol medium",
	formatModelStatus("GPT-5.6 Sol", "medium"),
);
assert(
	"places the Fast mode lightning icon left of the model name",
	formatModelStatus("GPT-5.6 Sol", "medium", true) === "⚡ gpt-5.6 sol medium",
	formatModelStatus("GPT-5.6 Sol", "medium", true),
);
assert(
	"removes OpenRouter's redundant catalog prefix",
	formatModelStatus("DeepSeek: DeepSeek V4 Flash 0731", "xhigh", false, "openrouter") ===
		"deepseek v4 flash 0731 xhigh",
	formatModelStatus("DeepSeek: DeepSeek V4 Flash 0731", "xhigh", false, "openrouter"),
);
assert(
	"preserves colons for non-OpenRouter model names",
	formatModelStatus("Provider: Model", "high", false, "custom") === "provider: model high",
	formatModelStatus("Provider: Model", "high", false, "custom"),
);
const logo = piLogo({ fg: (_color: string, text: string) => text } as any);
assert(
	"aligns the Pi logo with the standard one-column header gutter",
	logo.length === 3 &&
		logo.every((line) => line.startsWith(" ")) &&
		logo.every((line) => visibleWidth(line) === 9),
	JSON.stringify(logo),
);
const titledBorder = formatEditorTopBorder(60, "publish-command-extension");
assert(
	"renders the current session title in the editor top border",
	titledBorder.length === 60 && titledBorder.endsWith(" publish-command-extension ──"),
	titledBorder,
);

// ---- Editor context rail tests ----

const rule = "─".repeat(20);
const empty = splitContextRail(rule, 0);
const quarter = splitContextRail(rule, 25);
const halfCell = splitContextRail(rule, 12.5);
const full = splitContextRail(rule, 100);
assert(
	"the rail fills in proportion and keeps the rule exactly as wide",
	empty.filled === "" &&
		empty.free.length === 20 &&
		quarter.filled === "━".repeat(5) &&
		quarter.free.length === 15 &&
		full.filled === "━".repeat(20) &&
		full.free === "" &&
		[empty, quarter, halfCell, full].every(
			(split) => visibleWidth(split.filled + split.free) === 20,
		),
	JSON.stringify({ empty, quarter, halfCell, full }),
);
assert(
	"a part-spent column renders as a half rule instead of rounding away",
	halfCell.filled === "━━╸" && halfCell.free.length === 17,
	JSON.stringify(halfCell),
);

const overflowRule = `─── ↓ 3 more ${"─".repeat(20)}`;
const overflow = splitContextRail(overflowRule, 30);
assert(
	"filling an overflow rule promotes its rules without eating the indicator",
	overflow.filled.startsWith("━━━") &&
		`${overflow.filled}${overflow.free}`.includes("↓ 3 more") &&
		visibleWidth(overflow.filled + overflow.free) === visibleWidth(overflowRule),
	JSON.stringify(overflow),
);

assert(
	"the rule is found above trailing autocomplete rows and never at the top border",
	findEditorRuleIndex(["─────", " > hi", "─────", " /model", " /help"]) === 2 &&
		findEditorRuleIndex(["─────", " > hi", `─── ↓ 2 more ──`]) === 2 &&
		findEditorRuleIndex(["─────", " > hi"]) === -1,
	JSON.stringify([
		findEditorRuleIndex(["─────", " > hi", "─────", " /model", " /help"]),
		findEditorRuleIndex(["─────", " > hi", "─── ↓ 2 more ──"]),
		findEditorRuleIndex(["─────", " > hi"]),
	]),
);

const railCtx = (tokens: number | undefined, contextWindow?: number) =>
	({
		getContextUsage: () =>
			tokens === undefined
				? undefined
				: { tokens, percent: contextWindow ? (tokens / contextWindow) * 100 : null },
		model: contextWindow ? { contextWindow } : undefined,
	}) as any;
assert(
	"the rail reads real usage and stays absent without a model or usage",
	contextRailPercent(railCtx(34_000, 272_000))?.toFixed(1) === "12.5" &&
		contextRailPercent(railCtx(undefined)) === undefined &&
		contextRailPercent(railCtx(34_000)) === undefined,
	JSON.stringify([
		contextRailPercent(railCtx(34_000, 272_000)),
		contextRailPercent(railCtx(34_000)),
	]),
);

const noop = (): any => undefined;
const alwaysFalse = () => false;
const emptyString = () => "";

// ---- Memoized context usage tests ----

let lookupCount = 0;
const memoCtx: any = {
	cwd: "/home/test",
	model: { name: "gpt-4", id: "gpt-4", provider: "openai", contextWindow: 272_000 },
	getContextUsage: () => {
		lookupCount++;
		return { tokens: 34_000, percent: 12.5 };
	},
};
const memoFooter = createFooter(
	memoCtx,
	makeFooterData([], null),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	noop,
	noop,
	noop,
);
memoFooter.render(120);
contextRailPercent(memoCtx);
memoFooter.render(120);
contextRailPercent(memoCtx);
assert(
	"footer and editor context renders share one lookup inside the TTL",
	lookupCount === 1,
	`getContextUsage calls: ${lookupCount}`,
);
memoFooter.dispose();

const fixedFooterCtx: any = {
	cwd: "/home/test",
	model: { name: "gpt-4", id: "gpt-4", provider: "openai", contextWindow: 272_000 },
	getContextUsage: () => ({ tokens: 34_000, percent: 12.5 }),
};
const fixedFooter = createFooter(
	fixedFooterCtx,
	makeFooterData([], null),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	noop,
	noop,
	noop,
);
const fixedFooterString = fixedFooter.render(120).join("");
assert(
	"fixed usage keeps the current rendered footer string",
	fixedFooterString ===
		"\x1b[38;5;78mauto\x1b[39m · " +
			"\x1b[38;5;117m/home/test\x1b[39m · " +
			"\x1b[38;5;183mgpt-4 \x1b[39m · " +
			"\x1b[38;5;117m34k/272k (13%)\x1b[39m",
	fixedFooterString,
);
fixedFooter.dispose();

let modelLookupCount = 0;
const modelCtx: any = {
	model: { name: "first", id: "first", provider: "openai", contextWindow: 100_000 },
	getContextUsage: () => {
		modelLookupCount++;
		return modelCtx.model.id === "first"
			? { tokens: 10_000, percent: 10 }
			: { tokens: 20_000, percent: 20 };
	},
};
const firstModelPercent = contextRailPercent(modelCtx);
modelCtx.model = { ...modelCtx.model, name: "second", id: "second" };
const secondModelPercent = contextRailPercent(modelCtx);
assert(
	"a changed model is reflected without waiting for the TTL",
	firstModelPercent === 10 && secondModelPercent === 20 && modelLookupCount === 2,
	JSON.stringify({ firstModelPercent, secondModelPercent, modelLookupCount }),
);

let windowLookupCount = 0;
const windowCtx: any = {
	model: { name: "gpt-4", id: "gpt-4", provider: "openai", contextWindow: 100_000 },
	getContextUsage: () => {
		windowLookupCount++;
		return windowCtx.model.contextWindow === 100_000
			? { tokens: 10_000, percent: 10 }
			: { tokens: 20_000, percent: 20 };
	},
};
const firstWindowPercent = contextRailPercent(windowCtx);
windowCtx.model.contextWindow = 200_000;
const secondWindowPercent = contextRailPercent(windowCtx);
assert(
	"a changed context window is reflected without waiting for the TTL",
	firstWindowPercent === 10 && secondWindowPercent === 20 && windowLookupCount === 2,
	JSON.stringify({ firstWindowPercent, secondWindowPercent, windowLookupCount }),
);

const handlers = new Map<string, (event: any, ctx: any) => unknown>();
foremanTheme({
	events: { on: () => noop, emit: noop },
	on: (event: string, handler: (event: any, ctx: any) => unknown) => {
		handlers.set(event, handler);
	},
	registerCommand: () => {},
	registerTool: () => {},
	getThinkingLevel: () => "medium",
} as any);
const invalidationEvents = [
	"message_end",
	"agent_end",
	"agent_settled",
	"session_compact",
	"session_start",
	"model_select",
];
let eventLookupCount = 0;
const eventCtx: any = {
	mode: "cli",
	model: { name: "gpt-4", id: "gpt-4", provider: "openai", contextWindow: 100_000 },
	getContextUsage: () => {
		eventLookupCount++;
		return { tokens: 10_000, percent: 10 };
	},
};
contextRailPercent(eventCtx);
for (const event of invalidationEvents) {
	handlers.get(event)?.({}, eventCtx);
	contextRailPercent(eventCtx);
}
assert(
	"required lifecycle events invalidate context usage immediately",
	invalidationEvents.every((event) => handlers.has(event)) &&
		eventLookupCount === 1 + invalidationEvents.length,
	JSON.stringify({ events: [...handlers.keys()], eventLookupCount }),
);

let sessionNameReads = 0;
const readSessionName = (): string | undefined => {
	sessionNameReads++;
	return "session title";
};
const memoizedTitle = getMemoizedSessionName(readSessionName);
getMemoizedSessionName(readSessionName);
getMemoizedSessionName(readSessionName);
assert(
	"repeated editor renders share one session-name lookup inside the TTL",
	memoizedTitle === "session title" && sessionNameReads === 1,
	`session name reads: ${sessionNameReads}`,
);

for (const event of invalidationEvents) {
	handlers.get(event)?.({}, eventCtx);
	getMemoizedSessionName(readSessionName);
}
assert(
	"required lifecycle events invalidate the memoized session name",
	sessionNameReads === 1 + invalidationEvents.length,
	`session name reads: ${sessionNameReads}`,
);

const root = mkdtempSync(join(tmpdir(), "pi-footer-git-"));
const linked = join(root, "linked");
try {
	git(root, ["init", "-q", "-b", "main"]);
	git(root, ["config", "user.name", "Pi Test"]);
	git(root, ["config", "user.email", "pi@example.invalid"]);
	git(root, ["commit", "--allow-empty", "-qm", "initial"]);

	const primary = readGitContext(root);
	assert(
		"primary checkout shows its branch without a worktree marker",
		primary.branch === "main" && !primary.isLinkedWorktree,
		JSON.stringify(primary),
	);

	git(root, ["worktree", "add", "-qb", "feature/footer-icons", linked]);
	const worktree = readGitContext(linked);
	assert(
		"linked worktree reports its branch and worktree state",
		worktree.branch === "feature/footer-icons" && worktree.isLinkedWorktree,
		JSON.stringify(worktree),
	);

	const outside = readGitContext(tmpdir());
	assert(
		"non-repository paths have no git indicators",
		outside.branch === undefined && !outside.isLinkedWorktree,
		JSON.stringify(outside),
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}

// ---- Extension status footer inclusion tests ----

// Create a minimal context stub sufficient for createFooter.
const stubCtx: any = {
	cwd: "/home/test",
	model: { name: "gpt-4", id: "gpt-4", provider: "openai" },
	getContextUsage: () => undefined,
};

function makeFooterData(statuses: [string, string][], branch: string | null = "main"): any {
	return {
		getGitBranch: () => branch,
		getExtensionStatuses: () => new Map(statuses),
		getAvailableProviderCount: () => 1,
		onBranchChange: () => () => {},
	};
}

for (const busy of [false, true]) {
	const footer = createFooter(
		stubCtx,
		makeFooterData([["foreman-jobs", "2 jobs · /jobs"]]),
		alwaysFalse,
		emptyString,
		alwaysFalse,
		noop,
		noop,
		noop,
		() => (busy ? ["Active subagent"] : []),
	);
	const rendered = footer.render(140).join(" ");
	assert(
		"footer renders active rows without the legacy job count or Down hint",
		rendered.includes("Active subagent") === busy &&
			!rendered.includes("2 jobs") &&
			!rendered.includes("↓ to manage"),
		rendered,
	);
	footer.dispose();
}

const footer1 = createFooter(
	stubCtx,
	makeFooterData([
		["token-speed", "42.3 tok/s"],
		["model", "gpt-4"],
	]),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	noop,
	noop,
	noop,
);
const rendered1 = footer1.render(120);
const joined1 = rendered1.join(" ");
const normalizedStatuses = formatExtensionStatuses(
	new Map([
		["z-status", "  second\nline  "],
		["a-status", "first\tstatus"],
	]),
);
assert(
	"normalizes extension statuses to one line in key order",
	normalizedStatuses.join("|") === "first status|second line",
	JSON.stringify(normalizedStatuses),
);
assert(
	"token-speed status appears in footer when set",
	joined1.includes("42.3 tok/s"),
	JSON.stringify(rendered1),
);
assert(
	"model extension status appears in footer",
	joined1.includes("gpt-4"),
	JSON.stringify(rendered1),
);

// Ordering: sorted by key. "model" < "token-speed" lexicographically.
const modelIdx = joined1.indexOf("gpt-4");
const speedIdx = joined1.indexOf("42.3 tok/s");
assert(
	"extension statuses appear sorted by key (model before token-speed)",
	modelIdx >= 0 && speedIdx >= 0 && modelIdx < speedIdx,
	`model at ${modelIdx}, speed at ${speedIdx}: ${JSON.stringify(rendered1)}`,
);

// No statuses registered: footer still renders without crash.
const footer2 = createFooter(
	stubCtx,
	makeFooterData([]),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	noop,
	noop,
	noop,
);
const rendered2 = footer2.render(120);
assert(
	"footer renders without crashing when no extension statuses are set",
	Array.isArray(rendered2) &&
		rendered2.length > 0 &&
		rendered2.some((l) => l.includes("/home/test")),
	JSON.stringify(rendered2),
);

// FooterData with extension statuses that are undefined/falsy are skipped.
const footer3 = createFooter(
	stubCtx,
	makeFooterData([
		["empty", ""],
		["token-speed", "99.9 tok/s"],
	]),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	noop,
	noop,
	noop,
);
const rendered3Lines = footer3.render(120);
assert(
	"empty extension status values are excluded from footer",
	!rendered3Lines.some((l) => l.includes("empty")),
	JSON.stringify(rendered3Lines),
);
assert(
	"non-empty extension status still appears when empty ones exist",
	rendered3Lines.some((l) => l.includes("99.9 tok/s")),
	JSON.stringify(rendered3Lines),
);

// MCP status key must be excluded from footer; other statuses remain sorted/rendered.
const footer5 = createFooter(
	stubCtx,
	makeFooterData([
		["mcp", "MCP: 0/1 servers"],
		["model", "gpt-4"],
		["token-speed", "42.3 tok/s"],
	]),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	noop,
	noop,
	noop,
);
const rendered5Line = footer5.render(120).join(" ");
const mcpText = "MCP: 0/1 servers";
const mcpFragments = ["MCP:", "0/1", "servers"];
assert(
	"MCP server status is excluded from the footer",
	!rendered5Line.includes(mcpText) && mcpFragments.every((f) => !rendered5Line.includes(f)),
	`MCP text found in: ${JSON.stringify(rendered5Line)}`,
);
assert(
	"model extension status still appears alongside token-speed when MCP is excluded",
	rendered5Line.includes("gpt-4") && rendered5Line.includes("42.3 tok/s"),
	JSON.stringify(rendered5Line),
);
const modelIdx5 = rendered5Line.indexOf("gpt-4");
const speedIdx5 = rendered5Line.indexOf("42.3 tok/s");
assert(
	"non-MCP extension statuses remain sorted by key (model before token-speed)",
	modelIdx5 >= 0 && speedIdx5 >= 0 && modelIdx5 < speedIdx5,
	`model at ${modelIdx5}, speed at ${speedIdx5}: ${JSON.stringify(rendered5Line)}`,
);

// Three statuses: verify lexicographic order a < b < c.
const footer4 = createFooter(
	stubCtx,
	makeFooterData([
		["z-status", "last"],
		["a-status", "first"],
		["m-status", "middle"],
	]),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	noop,
	noop,
	noop,
);
const rendered4Line = footer4.render(120).join(" ");
const aIdx = rendered4Line.indexOf("first");
const mIdx = rendered4Line.indexOf("middle");
const zIdx = rendered4Line.indexOf("last");
assert(
	"three extension statuses appear in lexicographic key order",
	aIdx >= 0 && mIdx >= 0 && zIdx >= 0 && aIdx < mIdx && mIdx < zIdx,
	`a=${aIdx} m=${mIdx} z=${zIdx}: ${JSON.stringify(rendered4Line)}`,
);

// ---- Session usage footer segment tests ----

function assistantEntry(
	input: number,
	cacheRead: number,
	cacheWrite: number,
	output: number,
	cost: number,
): any {
	return {
		type: "message",
		message: {
			role: "assistant",
			usage: { input, cacheRead, cacheWrite, output, cost: { total: cost } },
		},
	};
}

const usageEntries: any[] = [
	assistantEntry(1000, 0, 4000, 200, 0.05),
	{ type: "message", message: { role: "user", content: "hi" } },
	assistantEntry(200, 8000, 0, 300, 0.02),
	{
		type: "message",
		message: {
			role: "toolResult",
			usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50, cost: { total: 0.01 } },
		},
	},
	{
		type: "compaction",
		usage: { input: 400, cacheRead: 0, cacheWrite: 0, output: 100, cost: { total: 0.02 } },
	},
];

const sessionUsage = computeSessionUsage(usageEntries);
assert(
	"session usage totals assistant, tool result, and compaction entries",
	sessionUsage.input === 1700 &&
		sessionUsage.cacheRead === 8000 &&
		sessionUsage.cacheWrite === 4000 &&
		sessionUsage.output === 650 &&
		Math.abs(sessionUsage.cost - 0.1) < 1e-9,
	JSON.stringify(sessionUsage),
);

assert(
	"cache hit rate matches Pi CH% for the latest assistant response",
	formatCacheHitRate(sessionUsage) === "ch 97.6%",
	String(formatCacheHitRate(sessionUsage)),
);
assert(
	"cache hit rate is hidden until the session has cache traffic",
	formatCacheHitRate({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }) === undefined,
	"empty session reported a cache hit rate",
);
const latestCacheMiss = computeSessionUsage([
	assistantEntry(100, 900, 0, 10, 0),
	assistantEntry(1000, 0, 0, 10, 0),
]);
assert(
	"latest assistant cache miss is not masked by earlier session hits",
	formatCacheHitRate(latestCacheMiss) === "ch 0.0%",
	String(formatCacheHitRate(latestCacheMiss)),
);
assert(
	"session cost is rounded to two decimal places",
	formatSessionCost({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.1234 }) ===
		"$0.12" &&
		formatSessionCost({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 12.345 }) ===
			"$12.35",
	`${formatSessionCost({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.1234 })} ${formatSessionCost({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 12.345 })}`,
);
assert(
	"session cost is hidden for subscription-backed models that report no cost",
	formatSessionCost({ input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0 }) === undefined,
	"zero cost produced a footer segment",
);

const usageCtx: any = {
	cwd: "/home/test",
	model: { name: "gpt-4", id: "gpt-4", provider: "openai", contextWindow: 272_000 },
	getContextUsage: () => ({ tokens: 34_000, percent: 12.5 }),
	sessionManager: { getEntries: () => usageEntries },
};
const usageFooter = createFooter(
	usageCtx,
	makeFooterData([], null),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	noop,
	noop,
	noop,
);
const usageLine = usageFooter.render(200).join("");
assert(
	"footer shows Pi CH% and session cost in distinct pastel colors after context",
	usageLine.includes("\x1b[38;5;122mch 97.6%\x1b[39m") &&
		usageLine.includes("\x1b[38;5;211m$0.10\x1b[39m") &&
		usageLine.indexOf("34k/272k") < usageLine.indexOf("ch 97.6%") &&
		usageLine.indexOf("ch 97.6%") < usageLine.indexOf("$0.10"),
	usageLine,
);

const quotaCtx: any = {
	cwd: "/home/test",
	model: { name: "gpt-5.6", id: "gpt-5.6", provider: "openai-codex", contextWindow: 272_000 },
	getContextUsage: () => ({ tokens: 34_000, percent: 12.5 }),
	sessionManager: { getEntries: () => usageEntries },
};
const quotaFooter = createFooter(
	quotaCtx,
	makeFooterData([], null),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	() => ({ fiveHourRemaining: 55, weeklyRemaining: 88 }),
	noop,
	noop,
);
const quotaLine = quotaFooter.render(200).join("");
assert(
	"footer orders quota before cache, cost, and extension statuses",
	quotaLine.includes("5h 55%") &&
		quotaLine.includes("7d 88%") &&
		quotaLine.indexOf("5h 55%") < quotaLine.indexOf("7d 88%") &&
		quotaLine.indexOf("7d 88%") < quotaLine.indexOf("ch 97.6%") &&
		quotaLine.indexOf("ch 97.6%") < quotaLine.indexOf("$0.10"),
	quotaLine,
);
quotaFooter.dispose();

const usageNarrowLines = usageFooter.render(28);
const usageNarrow = usageNarrowLines.join("\n");
assert(
	"cache hit rate and session cost wrap onto further lines instead of truncating",
	usageNarrowLines.length > 1 &&
		usageNarrowLines.every((line: string) => visibleWidth(line) <= 28) &&
		usageNarrow.includes("ch 97.6%") &&
		usageNarrow.includes("$0.10"),
	JSON.stringify(usageNarrowLines),
);
usageFooter.dispose();

const emptyUsageCtx: any = {
	cwd: "/home/test",
	model: { name: "gpt-4", id: "gpt-4", provider: "openai", contextWindow: 272_000 },
	getContextUsage: () => ({ tokens: 0, percent: 0 }),
	sessionManager: { getEntries: () => [] },
};
const emptyUsageFooter = createFooter(
	emptyUsageCtx,
	makeFooterData([], null),
	alwaysFalse,
	emptyString,
	alwaysFalse,
	noop,
	noop,
	noop,
);
const emptyUsageLine = emptyUsageFooter.render(200).join("");
assert(
	"fresh session omits both usage segments",
	!emptyUsageLine.includes("cache") && !emptyUsageLine.includes("$"),
	emptyUsageLine,
);
emptyUsageFooter.dispose();

// Real editor input and rendering, with no live provider or settings access.
{
	const { getKeybindings, CURSOR_MARKER } = await import("@earendil-works/pi-tui");
	const { stripVTControlCharacters } = await import("node:util");
	const { PiEditor } = await import("../foreman-theme.ts");
	const { PromptSuggestions } = await import("../lib/prompt-suggestions.ts");
	const model = { provider: "openai-codex", id: "quick", reasoning: false };
	const pref = {
		provider: model.provider,
		id: model.id,
		thinkingLevel: "off" as const,
		speed: "fast" as const,
	};
	let setting: import("../model-preference.ts").ModelPreferenceStoreReadResult = {
		status: "missing",
	};
	const store = { read: () => setting, write: noop };
	const utility = { read: () => ({ status: "configured" as const, model: pref }), write: noop };
	const branch: any[] = [];
	const calls: any[] = [];
	let reply = "Run the tests";
	let delayed: Promise<void> | undefined;
	let busy = false;
	let queued = false;
	const mock = {
		model,
		sessionManager: { getBranch: () => branch },
		isIdle: () => !busy,
		hasPendingMessages: () => queued,
		modelRegistry: {
			find: (_: string, id: string) => (id === model.id ? model : undefined),
			complete: async (target: any, body: any, options: any) => {
				calls.push({ target, body, options });
				const text = reply;
				await delayed;
				return { stopReason: "stop", content: [{ type: "text", text }] };
			},
		},
	} as any;
	const editor = new PiEditor(
		{ terminal: { rows: 24 }, requestRender: noop } as any,
		{ borderColor: (s: string) => s, selectList: {} as any },
		getKeybindings() as any,
		() => undefined,
		() => undefined,
		mock,
		(draft) => new PromptSuggestions(mock, draft, noop, store, utility, 5),
	);
	editor.focused = true;
	const submitted: string[] = [];
	editor.onSubmit = (text) => submitted.push(text);
	const wait = () => new Promise((resolve) => setTimeout(resolve, 20));
	const suggest = async () => {
		editor.suggestions.schedule();
		await wait();
	};
	const type = (text: string) => {
		for (const c of text) editor.handleInput(c);
	};
	const visible = (width = 80) => {
		const lines = editor.render(width);
		check(lines.every((line) => visibleWidth(line) <= width));
		return stripVTControlCharacters(
			lines
				.slice(1, -1)
				.join("")
				.replaceAll(CURSOR_MARKER, "")
				.replace(/\x1b_pi:\/?fc\x07/g, ""),
		).trimEnd();
	};
	await suggest();
	check.equal(calls.length, 0);
	type("Unapproved draft");
	await wait();
	check.equal(calls.length, 0, "default-on follow-ups do not imply consent for unsent drafts");
	editor.setText("");
	queued = true;
	editor.suggestions.showFollowUp(reply);
	check.equal(visible(), "", "queued messages prevent display");
	queued = false;
	editor.suggestions.showFollowUp(reply);
	check.equal(visible(), reply, "default-on follow-ups need no utility model");
	setting = { status: "configured", model: null, inherit: true };
	await suggest();
	check.equal(calls.length, 0, "an empty session makes no prediction request");
	branch.push(
		{ type: "message", message: { role: "user", content: "Fix parser" } },
		{ type: "message", message: { role: "toolResult", content: "SECRET_TOOL" } },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SECRET_THINKING" },
					{ type: "text", text: "Fixed parser" },
				],
			},
		},
	);
	await suggest();
	check.equal(calls.length, 0, "an existing session makes no empty-editor request either");
	editor.suggestions.showFollowUp(reply);
	check.equal(editor.getText(), "");
	check.equal(visible(), reply);
	check.equal(visible(7), reply);
	type("x");
	check.equal(visible(), "x");
	editor.handleInput("\x7f");
	check.equal(editor.getText(), "");
	check.equal(visible(), reply, "deleting a draft immediately restores the same suggestion");
	await wait();
	check.equal(calls.length, 0, "restoring a suggestion needs no new model request");
	editor.handleInput("\t");
	check.equal(editor.getText(), reply);
	check.deepEqual(submitted, []);
	editor.handleInput("\r");
	check.deepEqual(submitted, [reply]);
	reply = "Review these changes";
	type("Review");
	check.equal(calls.length, 0, "typing still waits for a pause");
	await wait();
	check.equal(calls.length, 1, "debounce edits");
	check.equal(calls[0].options.onPayload({}).service_tier, "priority");
	check.doesNotMatch(JSON.stringify(calls[0].body), /SECRET/);
	check.equal(visible(), reply);
	editor.handleInput("\r");
	check.equal(submitted.at(-1), "Review", "Enter excludes ghost text");
	type("Review");
	await wait();
	editor.handleInput("\x1b");
	check.equal(visible(), "Review");
	type(" t");
	await wait();
	editor.handleInput("\t");
	check.equal(editor.getText(), reply);
	check.equal(submitted.length, 2);
	editor.setText("");
	const previous = calls.length;
	for (const input of ["/help", "!ls", "check @file", "read ./file", "line\nbreak"]) {
		editor.setText(input);
		await suggest();
	}
	check.equal(calls.length, previous);
	editor.setText("");
	busy = true;
	await suggest();
	busy = false;
	check.equal(calls.length, previous);
	let finish!: () => void;
	delayed = new Promise<void>((resolve) => {
		finish = resolve;
	});
	type("R");
	await wait();
	const pending = calls.at(-1);
	type("x");
	check(pending.options.signal.aborted);
	finish();
	delayed = undefined;
	await wait();
	check.equal(editor.suggestions.suffix, undefined, "ignore stale or mismatching text");
	editor.setText("");
	setting = { status: "configured", model: { ...pref, id: "missing" } };
	const count = calls.length;
	type("Check");
	await wait();
	check.equal(calls.length, count, "no draft fallback for a missing model");
	editor.suggestions.showFollowUp("Check tests");
	check.equal(editor.suggestions.suffix, undefined, "drafts take priority over a follow-up");
	editor.setText("");
	setting = { status: "configured", model: pref };
	reply = "Check tests";
	editor.suggestions.showFollowUp(reply);
	check.equal(visible(), reply);
	const emptyReply = reply;
	const callsBeforeEditing = calls.length;
	reply = "Check these changes";
	delayed = new Promise<void>((resolve) => {
		finish = resolve;
	});
	type("Check");
	await wait();
	check.equal(calls.length, callsBeforeEditing + 1);
	const continuation = calls.at(-1);
	editor.handleInput("\x15"); // Ctrl+U deletes the whole draft.
	check.equal(visible(), emptyReply);
	check(continuation.options.signal.aborted);
	finish();
	delayed = undefined;
	await wait();
	check.equal(visible(), emptyReply, "a late continuation cannot replace the restored suggestion");
	check.equal(calls.length, callsBeforeEditing + 1);
	editor.handleInput("\x1b");
	type("x");
	editor.handleInput("\x7f");
	check.equal(visible(), "", "an explicitly dismissed suggestion stays dismissed");
	editor.suggestions.showFollowUp(emptyReply);
	editor.handleInput("\t");
	editor.handleInput("\x15");
	check.equal(visible(), "", "an accepted empty-editor suggestion is not replayed");
	editor.suggestions.showFollowUp(emptyReply);
	type("x");
	editor.handleInput("\r");
	check.equal(submitted.at(-1), "x");
	check.equal(visible(), "", "submission does not restore the previous suggestion");
	editor.suggestions.showFollowUp(emptyReply);
	type("x");
	editor.suggestions.schedule(); // Conversation or model settings changed.
	editor.handleInput("\x7f");
	check.equal(visible(), "", "a context refresh invalidates the previous suggestion");
	console.log("PASS: prompt suggestions, restore, debounce, rejection, Tab and Enter");
}
