/**
 * Render tests for both TUI dashboards.
 *
 * The other suites cover key handling but never call render(). A throw or an undefined
 * line in render() would pass every one of them and still crash the user's TUI on
 * /subagent. These cases exercise the layouts that actually break: long
 * stderr-bearing errors, unbroken long strings, and the narrow/wide split.
 *
 * Exercise the same conversation component opened by Down/Enter and /subagent.
 *
 * Run: npm run test:extensions
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * The extensions import pi's bundled deps (typebox), which this repo has no
 * node_modules for. Re-exec once with NODE_PATH pointed at pi's install.
 * Mirrors the shim in index.test.ts.
 */
function ensurePiModulePath(): void {
	if (process.env.PI_DASHBOARD_TEST_READY === "1") return;
	// Inside this repository, pi and typebox resolve from the local install.
	try {
		import.meta.resolve("@earendil-works/pi-coding-agent");
		import.meta.resolve("@earendil-works/pi-tui");
		import.meta.resolve("typebox");
		return;
	} catch {
		// Fall back to the global pi install below.
	}
	const candidates: string[] = [];
	const require = createRequire(import.meta.url);
	try {
		candidates.push(path.dirname(require.resolve("@earendil-works/pi-coding-agent/package.json")));
	} catch {
		// continue
	}
	try {
		const npmRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf8" }).stdout?.trim();
		if (npmRoot) candidates.push(path.join(npmRoot, "@earendil-works/pi-coding-agent"));
	} catch {
		// continue
	}
	const piRoot = candidates.find(
		(candidate) =>
			fs.existsSync(path.join(candidate, "package.json")) &&
			fs.existsSync(path.join(candidate, "node_modules", "typebox")),
	);
	if (!piRoot) {
		console.error("FAIL: cannot locate @earendil-works/pi-coding-agent with typebox");
		process.exit(1);
	}
	const nodePath = [path.join(piRoot, "node_modules"), process.env.NODE_PATH]
		.filter(Boolean)
		.join(path.delimiter);
	const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
		stdio: "inherit",
		env: { ...process.env, NODE_PATH: nodePath, PI_DASHBOARD_TEST_READY: "1" },
	});
	process.exit(result.status ?? 1);
}

ensurePiModulePath();

const { CustomEditor, initTheme } = await import("@earendil-works/pi-coding-agent");
const { compositeTuiLine, setCapabilityOverrides, visibleWidth } =
	await import("@earendil-works/pi-tui");
initTheme("dark");
const { SubagentDashboard, SubagentThreadView } = await import("." + "/index.ts");
const { buildThreadGroups, formatCompactUsage } = await import("." + "/ui.ts");
const { ChildActivity } = await import("." + "/child-activity.ts");
const { frameChildTranscript } = await import("." + "/child-chrome.ts");
const { WORKING_FRAMES } = await import(".." + "/announce-step.ts");
const { getProcessAnimationDiagnostics } = await import(".." + "/lib/animation-coordinator.ts");
const { compactActivityModel, getActivityList, scrollActivityTitle } = await import(
	".." + "/lib/active-activity.ts"
);
type SubagentDetails = import("./index.ts").SubagentDetails;
type SubagentResultView = import("./index.ts").SubagentResultView;
type SubagentThreadGroup = import("./ui.ts").SubagentThreadGroup;
type ThreadInteraction = import("./ui.ts").ThreadInteraction;

let failures = 0;

function check(name: string, ok: boolean, detail = ""): void {
	console.log(`${ok ? "PASS" : "FAIL"}: ${name}${ok || !detail ? "" : ` -- ${detail}`}`);
	if (!ok) failures++;
}

const fakeTui = {
	terminal: { rows: 30, columns: 120 },
	requestRender() {},
	invalidate() {},
} as any;
const fakeTheme = {
	fg: (_key: string, text: string) => text,
	bg: (_key: string, text: string) => text,
	bold: (text: string) => text,
} as any;

/** Strip ANSI SGR sequences for semantic assertions. */
const stripAnsi = (line: string): string => line.replace(/\x1b\[[\d;]*m/g, "");

/** render() must return a string[] with no holes, at any width. */
function renders(label: string, render: (width: number) => string[]): void {
	for (const width of [60, 120]) {
		const layout = width < 100 ? "narrow" : "wide";
		try {
			const lines = render(width);
			const ok =
				Array.isArray(lines) &&
				lines.every(
					(line) =>
						typeof line === "string" &&
						visibleWidth(line) === width &&
						line.startsWith(" ") &&
						line.endsWith(" "),
				);
			check(`${label} @${layout}(${width})`, ok, `got ${JSON.stringify(lines?.slice(0, 1))}`);
		} catch (error) {
			check(
				`${label} @${layout}(${width})`,
				false,
				`threw: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

function subagentTask(overrides: Partial<SubagentResultView> = {}): SubagentResultView {
	return {
		index: 0,
		taskId: "t1",
		task: "Do a thing",
		model: "openai-codex/gpt-5.6-luna",
		thinking: "low",
		workspace: "shared",
		cwd: "/tmp/x",
		done: false,
		output: "",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 },
		status: "running",
		...overrides,
	} as SubagentResultView;
}

function subagentRuns(results: SubagentResultView[]): SubagentDetails[] {
	return results.length === 0 ? [] : [{ runId: "r1", startedAt: Date.now(), results }];
}

function makeSubagentDashboard(runs: SubagentDetails[], tui = fakeTui): any {
	return new SubagentDashboard(
		tui,
		fakeTheme,
		() => runs,
		() => () => {},
		() => {},
		() => {},
	);
}

interface ThreadOptions {
	tui?: any;
	theme?: any;
	onDone?: () => void;
	initialTaskId?: string;
	interaction?: Partial<ThreadInteraction>;
}

function makeThread(results: SubagentResultView[], options?: ThreadOptions): any {
	return makeThreadFromRuns(subagentRuns(results), options);
}

function makeThreadFromRuns(runs: SubagentDetails[], options: ThreadOptions = {}): any {
	return new SubagentThreadView(
		options.tui ?? fakeTui,
		options.theme ?? fakeTheme,
		() => runs,
		() => () => {},
		options.onDone ?? (() => {}),
		{
			states: new Map(),
			sessionState: () => "idle",
			send: async () => {},
			...options.interaction,
		},
		options.initialTaskId,
	);
}

function assistantMessage(parts: any[], timestamp = 1): any {
	return {
		role: "assistant",
		content: parts,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		api: "openai-responses",
		provider: "openai",
		model: "test",
		timestamp,
	};
}

function toolResultMessage(
	toolCallId: string,
	toolName: string,
	text: string,
	isError = false,
	timestamp = 2,
): any {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp,
	};
}

function toolCallPart(id: string, name: string, args: Record<string, unknown>): any {
	return { type: "toolCall", id, name, arguments: args };
}

// A startup-failed child produces exactly this: exit code + a long ANSI-stripped tail.
const LONG_ERROR = `exited 1 (${"Error: Failed to load extension /home/u/.pi/agent/extensions/subagent/index.ts: does not export a valid factory function. ".repeat(5)})`;
const LONG_UNBROKEN = "x".repeat(300);
const COMPACT_USAGE = {
	input: 100_000,
	output: 100_000,
	cacheRead: 100_000,
	cacheWrite: 17_000,
	cost: 0.0045,
	turns: 18,
};

function testPresetActivity(): void {
	check(
		"activity: compact model strips one provider segment and preserves unrelated IDs",
		compactActivityModel("openai-codex/gpt-6.2-sol", "max") === "gpt-6.2 sol max" &&
			compactActivityModel("openrouter/vendor/custom-model-v2", "low") ===
				"vendor/custom-model-v2 low",
	);
	check(
		"activity: clipped title never breaks emoji, wide characters or combining marks",
		scrollActivityTitle("A👩🏽‍💻界", 4, 20_000) === "👩🏽‍💻界" &&
			scrollActivityTitle("A界e\u0301", 3, 20_000) === "界e\u0301",
	);

	const editor = Object.assign(Object.create(CustomEditor.prototype), {
		getText: () => "",
		isShowingAutocomplete: () => false,
	});
	const list = getActivityList({
		events: { emit() {}, on: () => () => {} },
		on() {},
	} as any);
	list.attach(
		{ ...fakeTui, getFocusedComponent: () => editor, hasOverlay: () => false },
		fakeTheme,
	);
	let input: (data: string) => unknown = () => {};
	const originalNow = Date.now;
	let now = 120_000;
	Date.now = () => now;
	try {
		const agent = {
			id: "scout",
			presetName: "Scout",
			label: "任務 👩🏽‍💻 e\u0301\nExamine the workspace and verify END",
			model: "openai-codex/gpt-6.2-sol",
			thinking: "max",
			status: "running",
			startedAt: now - 20_000,
			tokens: "ꜛ1k ꜜ2k",
			open() {},
		};
		list.update("subagent", [agent, { ...agent, id: "other", presetName: "Review" }], {
			onTerminalInput: (handler: typeof input) => {
				input = handler;
				return () => {};
			},
		} as any);
		check(
			"activity: preset, normalized title, model, counts and time share one row",
			/Scout · 任務 👩🏽‍💻 e\u0301 Examine.*gpt-6\.2 sol max  ·  ꜛ1k ꜜ2k  ·  20s  $/.test(
				list.render(110)[0],
			),
		);
		const render = () => list.render(48);
		const title = (line: string) => line.slice(2, line.indexOf("  ꜛ")).trimEnd();
		const initialRows = render();
		input("\x1b[B");
		const initialSelection = render();
		now += 600;
		check(
			"activity: narrow rows keep counts and title starts during the selection pause",
			initialSelection[0].startsWith("› Scout · 任務") &&
				title(initialSelection[0]) === title(initialRows[0]) &&
				render()[0] === initialSelection[0] &&
				!initialSelection[0].includes("gpt-") &&
				initialSelection[0].endsWith("ꜛ1k ꜜ2k  ·  20s  "),
			initialSelection[0],
		);
		now += 1_400;
		const moving = render();
		now += 12_000;
		const end = render();
		now += 9_000;
		const held = render();
		check(
			"activity: only the selected title scrolls, holds its end, and pins preset and stats",
			title(moving[0]) !== title(initialSelection[0]) &&
				title(end[0]).startsWith("Scout · ") &&
				title(end[0]).endsWith("verify END") &&
				title(held[0]) === title(end[0]) &&
				title(held[1]) === title(initialRows[1]) &&
				held[0].endsWith("ꜛ1k ꜜ2k  ·  43s  ") &&
				[...moving, ...held].every((line) => visibleWidth(line) === 48),
			held.join("\n"),
		);
		input("\x1b[B");
		input("\x1b[A");
		check(
			"activity: reselecting the same row resets the title even without an intervening render",
			title(render()[0]) === title(initialSelection[0]),
		);
	} finally {
		Date.now = originalNow;
		list.dispose();
	}

	const preset = subagentTask({
		presetName: "Scout",
		sessionName: "Review routes",
		model: "openai-codex/gpt-6.2-sol",
		thinking: "max",
	});
	const dashboard = makeSubagentDashboard(subagentRuns([preset]));
	const dashboardRow = dashboard.render(80).find((line: string) => line.includes("Scout · ")) ?? "";
	check(
		"dashboard: preset, task title and compact metadata share one row",
		/Scout · Review routes.*gpt-6\.2 sol max  ·  ꜛ1 ꜜ1  ·  \d+s/.test(dashboardRow),
		dashboardRow,
	);
	const unnamed = makeSubagentDashboard(subagentRuns([{ ...preset, sessionName: undefined }]));
	check(
		"dashboard: unnamed preset omits the generic task title",
		unnamed.render(68).some((line: string) => /#1 Scout\s{2,}gpt-6\.2/.test(line)),
	);
	dashboard.dispose();
	unnamed.dispose();
	const thread = makeThread([preset]);
	check(
		"thread: preset precedes the dynamic editor title",
		thread
			.render(120)
			.some((line: string) => line.includes("Subagent 1/1 · Scout · Review routes")),
	);
	thread.dispose();
	const unnamedThread = makeThread([{ ...preset, sessionName: undefined }]);
	check(
		"thread: unnamed preset leaves only its name by the position",
		unnamedThread.render(120).some((line: string) => line.includes("Subagent 1/1 · Scout ──")),
	);
	unnamedThread.dispose();
}

function testSubagentDashboard(): void {
	renders("subagent: empty state", (w) => makeSubagentDashboard(subagentRuns([])).render(w));
	renders("subagent: running task", (w) =>
		makeSubagentDashboard(subagentRuns([subagentTask()])).render(w),
	);
	renders("subagent: done task with output", (w) =>
		makeSubagentDashboard(
			subagentRuns([
				subagentTask({ done: true, status: "done", output: "All finished.\nTwo lines." }),
			]),
		).render(w),
	);
	renders("subagent: failed task with long stderr error", (w) =>
		makeSubagentDashboard(
			subagentRuns([subagentTask({ done: true, status: "failed", error: LONG_ERROR })]),
		).render(w),
	);
	renders("subagent: unbroken 300-char task text", (w) =>
		makeSubagentDashboard(subagentRuns([subagentTask({ task: LONG_UNBROKEN })])).render(w),
	);

	// Detail/transcript view (tab focuses it) must render too.
	const focused = makeSubagentDashboard(
		subagentRuns([subagentTask({ done: true, status: "done", output: "out" })]),
	);
	focused.handleInput("\t");
	renders("subagent: transcript-focused view", (w) => focused.render(w));

	// Consistency contract: the kill key is advertised when a running task is selected.
	const running = makeSubagentDashboard(subagentRuns([subagentTask()]));
	check(
		"subagent: footer advertises 'k kill running'",
		running.render(120).join("\n").includes("k kill running"),
	);

	let returnedToParent = 0;
	const thread = makeThread(
		[
			subagentTask({
				sessionName: "review-auth",
				task: "Short task\nPrivate assignment instructions",
				messages: [
					{ role: "user", content: "Short task\nPrivate assignment instructions", timestamp: 0 },
					assistantMessage([{ type: "text", text: "Inspecting the current implementation." }]),
				],
				contextUsage: { tokens: 5_000, contextWindow: 20_000, percent: 25 },
			}),
		],
		{ onDone: () => returnedToParent++ },
	);
	const threadLines = thread.render(120);
	const titleIndex = threadLines.findIndex((line: string) =>
		line.includes("Subagent 1/1 · review-auth"),
	);
	const taskIndex = threadLines.findIndex((line: string) =>
		line.includes("Private assignment instructions"),
	);
	check(
		"thread: one assignment, no pinned dashboard header or welcome logo",
		threadLines.length === 30 &&
			taskIndex >= 0 &&
			taskIndex < titleIndex &&
			!threadLines[0].includes("Subagent") &&
			!threadLines.join("\n").includes("Pi Coding Agent") &&
			threadLines.join("\n").split("Private assignment instructions").length === 2,
	);
	check(
		"thread: full-width Foreman editor with a lower context gauge and status under it",
		stripAnsi(threadLines[titleIndex] ?? "").startsWith("─") &&
			stripAnsi(threadLines[titleIndex + 2] ?? "") === "━".repeat(30) + "─".repeat(90) &&
			threadLines[titleIndex + 3]?.includes("5k/20k (25%)") &&
			!threadLines.join("\n").includes("Tab editor"),
		threadLines.slice(titleIndex).join("\n"),
	);
	thread.handleInput("\x1b");
	check("thread: Esc returns to the parent", returnedToParent === 1);

	// ---------- thread: transient provider failures stay silent during recovery ----------
	const transientFailure = {
		...assistantMessage([]),
		stopReason: "error",
		errorMessage: "Azure OpenAI API error (503): service unavailable",
	};
	const recoveringThreadOutput = makeThread([subagentTask({ messages: [transientFailure] as any })])
		.render(120)
		.map(stripAnsi)
		.join("\n");
	check(
		"subagent thread: transient provider failures are hidden while recovery is active",
		!recoveringThreadOutput.includes("Azure OpenAI API error (503)"),
		recoveringThreadOutput,
	);
	const failedThreadOutput = makeThread([
		subagentTask({
			done: true,
			status: "failed",
			error: "provider error after automatic recovery attempts: service unavailable",
			messages: [transientFailure] as any,
		}),
	])
		.render(120)
		.map(stripAnsi)
		.join("\n");
	check(
		"subagent thread: final provider failure remains visible",
		failedThreadOutput.includes("provider error after automatic recovery attempts"),
		failedThreadOutput,
	);

	let killedTask = "";
	let killedAll = 0;
	const killable = makeThread([subagentTask()], {
		interaction: {
			killTask: (runId, taskId) => {
				killedTask = `${runId}:${taskId}`;
			},
			killAll: () => killedAll++,
		},
	});
	const killScreen = () => killable.render(120).join("\n");
	killable.handleInput("k");
	killable.handleInput("K");
	killable.handleInput("\t");
	check(
		"thread: controls explain shortcuts while preserving the visible editor draft",
		killScreen().includes("Tab editor · Esc parent") &&
			killScreen().includes("k kill") &&
			killScreen().includes("Shift+K kill all") &&
			killScreen().includes("kK") &&
			!killedTask &&
			!killedAll,
	);
	killable.handleInput("k");
	check(
		"thread: selected kill requires confirmation",
		killedTask === "" && killScreen().includes("k again to KILL this agent"),
	);
	killable.handleInput("\x1b");
	check("thread: Esc cancels the confirmation", !killScreen().includes("again to KILL"));
	killable.handleInput("k");
	killable.handleInput("k");
	check("thread: confirmed k kills selected agent", killedTask === "r1:t1", killedTask);
	const kittyShiftK = "\x1b[107;2u";
	killable.handleInput(kittyShiftK);
	check(
		"thread: Kitty Shift+K kill-all requires confirmation",
		killedAll === 0 && killScreen().includes("Shift+K again to KILL ALL agents"),
	);
	killable.handleInput(kittyShiftK);
	check("thread: confirmed Shift+K kills all agents", killedAll === 1, String(killedAll));

	const persistentGroups = buildThreadGroups([
		{
			runId: "persistent-first",
			startedAt: 10,
			results: [
				subagentTask({
					taskId: "persistent-task-1",
					mode: "persistent",
					sessionId: "persistent-session",
					done: true,
					status: "done",
				}),
			],
		},
		{
			runId: "persistent-resume",
			startedAt: 20,
			results: [
				subagentTask({
					taskId: "persistent-task-2",
					mode: "persistent",
					sessionId: "persistent-session",
				}),
			],
		},
	]);
	check(
		"subagent thread: resumed persistent invocations remain one thread",
		persistentGroups.length === 1 &&
			persistentGroups[0]?.key === "session:persistent-session" &&
			persistentGroups[0]?.items.length === 1 &&
			persistentGroups[0]?.items[0]?.result.taskId === "persistent-task-2",
		JSON.stringify(persistentGroups),
	);

	const concurrentStandaloneRuns: SubagentDetails[] = [
		{
			runId: "terminal-history",
			startedAt: 1,
			results: [subagentTask({ taskId: "history-task", done: true, status: "done" })],
		},
		{
			runId: "active-first",
			startedAt: 10,
			results: [subagentTask({ taskId: "active-first-task" })],
		},
		{
			runId: "active-second",
			startedAt: 20,
			results: [subagentTask({ taskId: "active-second-task" })],
		},
	];
	const concurrentGroups: SubagentThreadGroup[] = buildThreadGroups(concurrentStandaloneRuns);
	const activeStandaloneGroup = concurrentGroups.find((group) => group.key === "standalone:active");
	check(
		"subagent thread: concurrent standalone runs form one active group",
		activeStandaloneGroup?.items.map((item) => item.result.taskId).join(",") ===
			"active-first-task,active-second-task" &&
			!concurrentGroups.some(
				(group) => group.key === "run:active-first" || group.key === "run:active-second",
			),
		JSON.stringify(concurrentGroups),
	);
	check(
		"subagent thread: terminal standalone run remains history",
		concurrentGroups.some(
			(group) =>
				group.key === "run:terminal-history" &&
				group.items.length === 1 &&
				group.items[0]?.result.taskId === "history-task",
		),
		JSON.stringify(concurrentGroups),
	);
	const concurrentView = makeThreadFromRuns(concurrentStandaloneRuns, {
		initialTaskId: "active-first-task",
	});
	const concurrentScreen = () => concurrentView.render(120).join("\n");
	check(
		"thread: initial selection includes position across visible conversations",
		concurrentScreen().includes("Subagent 2/3"),
	);
	concurrentView.handleInput("\x1b[C");
	check("thread: Right switches on an empty editor", concurrentScreen().includes("Subagent 3/3"));
	concurrentView.handleInput("\x1b[C");
	check(
		"thread: empty-editor navigation still reaches terminal history",
		concurrentScreen().includes("Subagent 1/3"),
	);

	const mixedActiveGroups: SubagentThreadGroup[] = buildThreadGroups([
		{
			runId: "mixed-active",
			startedAt: 30,
			results: [
				subagentTask({ taskId: "mixed-done", index: 0, done: true, status: "done" }),
				subagentTask({ taskId: "mixed-running", index: 1 }),
			],
		},
		{
			runId: "other-active",
			startedAt: 40,
			results: [subagentTask({ taskId: "other-running" })],
		},
	]);
	const mixedActiveGroup = mixedActiveGroups.find((group) => group.key === "standalone:active");
	check(
		"subagent thread: mixed active run keeps completed tasks in aggregate",
		mixedActiveGroup?.items.map((item) => item.result.taskId).join(",") ===
			"mixed-done,mixed-running,other-running" &&
			!mixedActiveGroups.some((group) => group.key === "run:mixed-active"),
		JSON.stringify(mixedActiveGroups),
	);

	const fast = new ChildActivity();
	fast.observe({ type: "agent_start" }, 100);
	fast.run.pause(200);
	fast.run.pause(300);
	fast.run.resume(500);
	check(
		"nested prompts keep the working clock frozen",
		fast.run.paused && fast.run.elapsed(800) === 100,
	);
	fast.run.resume(900);
	check("overlapping prompts are excluded only once", fast.run.elapsed(1000) === 200);
	const frames: string[] = [];
	const fastView = makeThread([subagentTask({})], {
		tui: {
			...fakeTui,
			renderNow() {
				frames.push(fastView.render(120).join("\n"));
			},
		},
		interaction: { activity: () => fast },
	});
	fastView.focused = true;
	fastView.render(120);
	const fastCall = (toolCallId: string) => {
		fast.observe({
			type: "tool_execution_start",
			toolCallId,
			toolName: "bash",
			args: { command: "echo quick-preview" },
		});
		fast.observe({ type: "tool_execution_end", toolCallId, toolName: "bash", isError: false });
	};
	fastCall("quick");
	check(
		"focused child paints a buffered command before completion",
		frames.length === 1 && frames[0]!.includes("quick-preview"),
		frames.join("\n"),
	);
	fast.run.pause();
	check("dialog hides child working line", !fastView.render(120).join("\n").includes("Working…"));
	fast.run.resume();
	fastView.dispose();
	fastCall("hidden");
	check("disposed child leaves no preview callback", !fast.paintPreview && frames.length === 1);
	const activity = new ChildActivity();
	activity.observe({ type: "agent_start" }, Date.now() - 12_000);
	activity.observe({
		type: "tool_execution_start",
		toolCallId: "step",
		toolName: "announce_step",
		args: { step: "Inspecting project files" },
	});
	activity.observe({
		type: "tool_execution_start",
		toolCallId: "action",
		toolName: "read",
		args: { path: "/src/tooling.ts" },
	});
	const assistant = assistantMessage([{ type: "thinking", thinking: "Internal deliberation" }]);
	Object.assign(assistant.usage, { input: 2, cacheRead: 8 });
	const uiTask = subagentTask({
		task: "Original assignment\nTRANSCRIPT_START",
		cwd: "/work/isolated-child",
		usage: { ...COMPACT_USAGE, cost: 0.12 },
		mode: "persistent",
		sessionId: "hidden-session-id",
		messages: [
			assistant,
			...Array.from({ length: 60 }, (_, i) =>
				assistantMessage([{ type: "text", text: `Transcript row ${i}` }], i + 10),
			),
			assistant,
		],
		uiState: {
			statuses: {
				working: "Working... (12s)",
				lint: "lint clean",
				mcp: "MCP: 0/1 servers",
				"token-speed": "40 tok/s",
			},
			widgets: {
				above: { lines: ["Above widget"], placement: "aboveEditor" },
				below: { lines: ["Below widget"], placement: "belowEditor" },
			},
			notifications: [{ message: "Check generated output", type: "warning" }],
		},
	});
	const announced = makeThread([uiTask], {
		interaction: {
			activity: () => activity,
			git: () => ({ branch: "feature/isolated", isLinkedWorktree: true }),
			modelName: () => "GPT-5.6 Luna",
			hideThinking: true,
		},
	});
	const announcedLines = announced.render(120);
	const announcedOutput = announcedLines.join("\n");
	const announcedWorking = announcedLines.findIndex((line: string) =>
		line.includes(`${WORKING_FRAMES[0]} Working…`),
	);
	const locate = (text: string) => announcedLines.findIndex((line: string) => line.includes(text));
	const edit = locate("Subagent 1/1");
	check(
		"thread: pins parent animation, elapsed time and compact action above editor",
		announcedWorking > locate("Transcript row 59") &&
			locate("● Reading tooling.ts") < announcedWorking &&
			locate("╰─  Read   /src/tooling.ts") > 0 &&
			announcedWorking < edit &&
			announcedLines[announcedWorking]?.startsWith(" ") &&
			/\(1[2-4]s · ↓ 0 tokens · ↑ 0 tokens · low effort\)/.test(
				announcedLines[announcedWorking] ?? "",
			),
		announcedOutput,
	);
	check(
		"thread: widgets flank the editor and notifications remain in transcript",
		locate("Above widget") > announcedWorking &&
			locate("Above widget") < edit &&
			locate("Below widget") > edit &&
			locate("Below widget") < locate("lint clean") &&
			locate("Check generated output") >= 0 &&
			locate("Check generated output") < announcedWorking,
		announcedOutput,
	);
	check(
		"thread: colored footer uses child branch, cwd, model, cache, cost and speed",
		announcedOutput.includes("󰙅 feature/isolated") &&
			announcedOutput.includes("/work/isolated-child") &&
			announcedOutput.includes("\x1b[38;5;183mgpt-5.6 luna low") &&
			announcedOutput.includes("ch 80.0%") &&
			announcedOutput.includes("$0.12") &&
			locate("40 tok/s") > edit &&
			!announcedOutput.includes("MCP:") &&
			!announcedOutput.includes("↻ 18") &&
			!announcedOutput.includes("hidden-session-id") &&
			!announcedOutput.includes("Internal deliberation"),
		announcedOutput,
	);
	announced.handleInput("\x0f");
	check(
		"thread: Ctrl+O displays mode and cumulative token details",
		announced.render(120).join("\n").includes("persistent · ↻ 18 · ⇅ 317k · $0.1200"),
	);
	announced.handleInput("\x1b[5~");
	const pageUp = announced.render(120).join("\n");
	check(
		"thread: PageUp moves only the transcript and keeps live status pinned",
		!pageUp.includes("Transcript row 59") && pageUp.includes("Working…"),
	);
	announced.handleMouse({ type: "wheel", wheelDelta: -100, y: 0 });
	const atTop = announced.render(120).join("\n");
	check(
		"thread: fullscreen wheel reaches assignment and respects hidden thinking",
		atTop.includes("TRANSCRIPT_START") && !atTop.includes("Internal deliberation"),
	);
	uiTask.messages!.push(assistantMessage([{ type: "text", text: "New streaming output" }], 100));
	check(
		"thread: new output does not steal a scrolled viewport",
		!announced.render(120).join("\n").includes("New streaming output"),
	);
	announced.handleMouse({ type: "wheel", wheelDelta: 1000, y: 0 });
	check(
		"thread: wheel to tail follows new output",
		announced.render(120).join("\n").includes("New streaming output"),
	);
	uiTask.messages!.push(assistantMessage([{ type: "text", text: "Followed output" }], 101));
	check(
		"thread: tail stays attached while responses grow",
		announced.render(120).join("\n").includes("Followed output"),
	);

	const unknown = makeThread([
		subagentTask({ contextUsage: { tokens: null, percent: null, contextWindow: 258_000 } }),
	]);
	const unknownScreen = unknown.render(40).join("\n");
	check(
		"thread: unknown child context gets no invented percent or rail",
		unknownScreen.includes("unknown/258k") && !unknownScreen.includes("━"),
		unknownScreen,
	);
	const short = makeThread([subagentTask()], {
		tui: { ...fakeTui, terminal: { rows: 4, columns: 18 } },
	});
	for (let i = 0; i < 12; i++) short.handleInput("\n");
	for (const char of "TAIL") short.handleInput(char);
	short.handleInput("\t");
	const shortScreen = short.render(18);
	check(
		"thread: short viewport keeps draft and both editor borders",
		shortScreen.length === 4 &&
			shortScreen.some((line: string) => line.includes("TAIL")) &&
			shortScreen.filter((line: string) => stripAnsi(line).startsWith("─")).length === 2,
		shortScreen.join("\n"),
	);
	const kittyImage = "\x1b_Ga=T,c=3,r=2,i=42;AAAA\x1b\\";
	check(
		"thread: Kitty placement must fit fully above the pinned editor",
		frameChildTranscript([kittyImage, ""], 0, 2, 10)[0]!.includes(kittyImage) &&
			!frameChildTranscript([kittyImage, ""], 0, 1, 10)[0]!.includes(kittyImage),
	);

	setCapabilityOverrides({ images: "kitty" });
	try {
		const imageTask = subagentTask({
			messages: [
				assistantMessage([toolCallPart("image", "read", { path: "/tmp/pixel.png" })]),
				{
					...toolResultMessage("image", "read", "image"),
					content: [
						{
							type: "image",
							mimeType: "image/png",
							data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nrWQAAAAASUVORK5CYII=",
						},
					],
				},
			],
		});
		const imagesOn = makeThread([imageTask], {
			interaction: { showImages: true, imageWidthCells: 10 },
		});
		const imagesOff = makeThread([imageTask], { interaction: { showImages: false } });
		const placement = imagesOn.render(120).find((line: string) => line.includes("\x1b_G"));
		check(
			"thread: Pi overlay composition honors enabled, in-bounds Kitty images",
			Boolean(placement && compositeTuiLine("", placement, 0, 120, 120).includes("\x1b_G")) &&
				imagesOn.render(120).includes(placement) &&
				!imagesOff.render(120).join("\n").includes("\x1b_G"),
		);
		imagesOn.dispose();
		imagesOff.dispose();
	} finally {
		setCapabilityOverrides({});
	}

	// ---------- thread: shared parent minimal grouping ----------
	const tallTui = {
		terminal: { rows: 80, columns: 120 },
		requestRender() {},
		invalidate() {},
	} as any;
	const groupingMessages: any[] = [
		{ role: "user", content: "Check files", timestamp: 1 },
		assistantMessage([
			toolCallPart("g1", "read", { path: "/tmp/one.ts" }),
			toolCallPart("g2", "announce_step", { step: "Inspecting files" }),
			toolCallPart("g3", "read", { path: "/tmp/two.ts" }),
			toolCallPart("g4", "read", { path: "/tmp/three.ts" }),
		]),
		toolResultMessage("g1", "read", "ONE_CONTENT"),
		toolResultMessage("g2", "announce_step", "Step announced."),
		toolResultMessage("g3", "read", "TWO_CONTENT"),
		toolResultMessage("g4", "read", "THREE_CONTENT"),
		assistantMessage([{ type: "text", text: "Visible prose separates tool waves." }], 3),
		assistantMessage(
			[
				toolCallPart("g5", "grep", { pattern: "foo", path: "/tmp" }),
				toolCallPart("g6", "grep", { pattern: "bar", path: "/tmp" }),
				toolCallPart("g7", "bash", { command: "npm test" }),
				toolCallPart("g8", "write", { path: "/tmp/out.ts", content: "a\nb\nc\n" }),
			],
			4,
		),
		toolResultMessage("g5", "grep", "foo:1"),
		toolResultMessage("g6", "grep", "NO MATCHES", true),
		toolResultMessage("g7", "bash", "tests passed"),
		toolResultMessage("g8", "write", "Wrote 3 lines"),
		{
			...assistantMessage([{ type: "text", text: "Finished." }], 2001),
			foremanPausedMs: 1000,
			durationMs: 2000,
			stopReason: "stop",
		},
	];
	const groupingView = makeThread([subagentTask({ messages: groupingMessages })], { tui: tallTui });
	const groupedCollapsed = groupingView
		.render(120)
		.map((line: string) => stripAnsi(line).trim())
		.join("\n");
	check(
		"thread: one history line per step separates prose and retains compact errors",
		!groupedCollapsed.includes("⎿") &&
			groupedCollapsed.split("Read 3 files").length === 2 &&
			groupedCollapsed.split("Searched code twice").length === 2 &&
			/Read 3 files[\s\S]*Visible prose separates tool waves\.[\s\S]*Searched code twice, ran 1 shell command, wrote 1 file · 1 failed/.test(
				groupedCollapsed,
			) &&
			/Finished\.[\s\S]*✻ Worked for 3s/.test(groupedCollapsed) &&
			groupedCollapsed.includes("× grep /tmp · NO MATCHES") &&
			!/one\.ts|two\.ts|npm test|out\.ts|announce_step|ONE_CONTENT|foo:1/.test(groupedCollapsed),
		groupedCollapsed,
	);
	groupingView.handleInput("\x0f");
	const groupedExpanded = groupingView
		.render(120)
		.map((line: string) => stripAnsi(line).trim())
		.join("\n");
	check(
		"thread: ctrl+o reveals per-call read output",
		groupedExpanded.includes("Working... (3s · 7 tools · 1 file · ↓ 4 tokens)") &&
			!groupedExpanded.includes("Read 3 files") &&
			groupedExpanded.includes("ONE_CONTENT") &&
			groupedExpanded.includes("TWO_CONTENT") &&
			groupedExpanded.includes("THREE_CONTENT") &&
			groupedExpanded.includes("npm test") &&
			!groupedExpanded.includes("Step announced"),
		JSON.stringify(groupedExpanded.slice(-650)),
	);

	// ---------- thread: repeated renders never duplicate topology ----------
	const stabilityView = makeThread([subagentTask({ messages: groupingMessages })], {
		tui: tallTui,
	});
	const firstRender = stabilityView.render(120).join("\n");
	const secondRender = stabilityView.render(120).join("\n");
	check("thread: repeated renders are identical", firstRender === secondRender);

	// Replay the compact Pi RPC wire format. It has no cumulative assistant snapshots.
	const stream = new ChildActivity();
	stream.observe({ type: "agent_start" });
	const start = () => stream.observe({ type: "message_start", message: assistantMessage([]) });
	const delta = (type: string, fields = {}) =>
		stream.observe({
			type: "message_update",
			usage: { input: 3500, cacheRead: 1500 },
			assistantMessageEvent: { type, contentIndex: 0, ...fields },
		});
	start();
	delta("toolcall_start", { id: "tc", toolName: "bash" });
	delta("toolcall_delta", {
		delta: JSON.stringify({ label: "Inspect workspace", command: "git status" }),
	});
	const preview = () => stream.renderActions(120, fakeTheme).join("\n");
	check(
		"thread: streamed preview shows Bash preparation without partial commands",
		preview().includes("Inspect workspace") &&
			preview().includes("Bash   Writing command…") &&
			!preview().includes("$ git") &&
			stream.tokens.currentSentEstimate === 5000,
		preview(),
	);
	const tool = toolCallPart("tc", "bash", { command: "git status", label: "Inspect workspace" });
	delta("toolcall_end", { toolCall: tool });
	stream.observe({ type: "message_end", message: assistantMessage([tool]) });
	stream.observe({
		type: "tool_execution_start",
		toolCallId: "tc",
		toolName: "bash",
		args: tool.arguments,
	});
	stream.observe({
		type: "tool_execution_end",
		toolCallId: "tc",
		toolName: "bash",
		isError: false,
	});
	check(
		"thread: preview and execution share one finished row",
		preview().includes("Bash   $ git status"),
		preview(),
	);
	start();
	delta("text_start");
	delta("text_delta", { delta: "Answer" });
	check(
		"thread: streamed answer replaces activity",
		preview() === "" &&
			stream.partialAssistant?.content[0]?.type === "text" &&
			stream.partialAssistant.content[0].text === "Answer",
		preview(),
	);
	// ---------- thread: tracker isolation across selected agents ----------
	const readAgent = subagentTask({
		taskId: "agent-a",
		messages: [
			assistantMessage([
				toolCallPart("a1", "read", { path: "/tmp/alpha.ts" }),
				toolCallPart("a2", "read", { path: "/tmp/beta.ts" }),
			]),
			toolResultMessage("a1", "read", "ALPHA"),
			toolResultMessage("a2", "read", "BETA"),
		] as any,
	});
	const writeAgent = subagentTask({
		taskId: "agent-b",
		messages: [
			assistantMessage([toolCallPart("w1", "write", { path: "/tmp/out.ts", content: "x\n" })]),
			toolResultMessage("w1", "write", "Wrote 1 lines"),
		] as any,
	});
	const multiAgent = makeThread([readAgent, writeAgent], { tui: tallTui });
	multiAgent.handleInput("\x0f");
	const agentARender = multiAgent
		.render(120)
		.map((line: string) => stripAnsi(line).trim())
		.join("\n");
	check("thread: agent A expands its own reads", agentARender.includes("ALPHA"));
	multiAgent.handleInput("\x1b[C");
	const agentBRender = multiAgent
		.render(120)
		.map((line: string) => stripAnsi(line).trim())
		.join("\n");
	check(
		"thread: agent B leaks no previous groups",
		!agentBRender.includes("ALPHA") && agentBRender.includes("out.ts"),
		JSON.stringify(agentBRender.slice(0, 400)),
	);
	multiAgent.handleInput("\x1b[D");
	const agentAAgain = multiAgent
		.render(120)
		.map((line: string) => stripAnsi(line).trim())
		.join("\n");
	check("thread: returning to agent A restores grouping", agentAAgain.includes("ALPHA"));

	// ---------- thread: unsupported tools keep generic fallback ----------
	const unsupportedView = makeThread(
		[
			subagentTask({
				done: true,
				status: "done",
				messages: [
					assistantMessage([toolCallPart("u1", "subagent_result", { taskId: "abc-123" })]),
					toolResultMessage("u1", "subagent_result", "RESULT_BODY_TEXT"),
				] as any,
			}),
		],
		{ tui: tallTui },
	);
	unsupportedView.handleInput("\x0f");
	const fallbackOutput = unsupportedView.render(120).map(stripAnsi).join("\n");
	check(
		"thread: unsupported tool uses generic rendering",
		fallbackOutput.includes("subagent_result") &&
			fallbackOutput.includes('"taskId": "abc-123"') &&
			fallbackOutput.includes("RESULT_BODY_TEXT"),
		JSON.stringify(fallbackOutput.slice(0, 400)),
	);

	// ---------- thread: durable plus live message projection ----------
	const mergedView = makeThread(
		[
			subagentTask({
				mode: "persistent",
				sessionId: "persistent-merge-session",
				done: true,
				status: "done",
				messages: [
					assistantMessage([toolCallPart("m1", "read", { path: "/tmp/durable.ts" })]),
					toolResultMessage("m1", "read", "DURABLE_OUTPUT"),
					assistantMessage([{ type: "text", text: "Live partial response..." }], 5),
					assistantMessage([toolCallPart("m2", "grep", { pattern: "live", path: "." })], 6),
				] as any,
			}),
		],
		{ tui: tallTui },
	);
	const mergedOutput = mergedView
		.render(120)
		.map((line: string) => stripAnsi(line).trim())
		.join("\n");
	check(
		"thread: durable history uses the same quiet tool rendering",
		!mergedOutput.includes("durable.ts") && !mergedOutput.includes("DURABLE_OUTPUT"),
		JSON.stringify(mergedOutput.slice(0, 400)),
	);
	check(
		"thread: live partial content renders once",
		(mergedOutput.match(/Live partial response\.\.\./g) ?? []).length === 1,
	);
	check(
		"thread: cumulative usage stays out of the default conversation",
		!mergedOutput.includes("↻ 1") && !mergedOutput.includes("1 turns, 2 tokens"),
	);

	// ---------- thread: disposal clears the animation subscription ----------
	const subscriptionsBefore = getProcessAnimationDiagnostics().subscriptionCount;
	const disposable = makeThread([subagentTask()]);
	const subscriptionsMounted = getProcessAnimationDiagnostics().subscriptionCount;
	disposable.dispose();
	disposable.dispose();
	const subscriptionsDisposed = getProcessAnimationDiagnostics().subscriptionCount;
	check(
		"thread: dispose clears the animation subscription",
		subscriptionsMounted === subscriptionsBefore + 1 &&
			subscriptionsDisposed === subscriptionsBefore,
	);

	// ---------- dashboard narrow-width wrapped-footer ----------
	const narrowDashTui = {
		terminal: { rows: 30, columns: 40 },
		requestRender() {},
		invalidate() {},
	} as any;
	const dashboardOutput = [
		...Array.from({ length: 24 }, (_, index) => `Dashboard output ${index + 1}`),
		"DASHBOARD_TAIL_MARKER",
	].join("\n");
	const narrowDash = makeSubagentDashboard(
		subagentRuns([
			subagentTask({
				done: true,
				status: "done",
				output: dashboardOutput,
			}),
		]),
		narrowDashTui,
	);
	narrowDash.handleInput("\t");
	narrowDash.handleInput("\x1b[F");
	const narrowDashLines = narrowDash.render(40);
	check(
		"narrow dashboard: final transcript marker survives wrapped footer hints",
		narrowDashLines.some((line: string) => line.includes("DASHBOARD_TAIL_MARKER")),
	);
	const narrowDashWide = narrowDash.render(120);
	check(
		"narrow dashboard: final transcript marker remains visible at wide width",
		narrowDashWide.some((line: string) => line.includes("DASHBOARD_TAIL_MARKER")),
	);

	// ---------- exact-width full-screen frames ----------
	for (const width of [1, 7, 40, 60, 120]) {
		const dashboardLines = makeSubagentDashboard(subagentRuns([subagentTask()])).render(width);
		check(
			`subagent dashboard: exact-width full-screen frame @${width}`,
			dashboardLines.length === fakeTui.terminal.rows &&
				dashboardLines.every((line: string) => visibleWidth(line) === width),
			JSON.stringify(dashboardLines.slice(-3)),
		);
		check(
			`subagent dashboard: one trailing blank footer row @${width}`,
			dashboardLines.at(-1)?.trim() === "" && dashboardLines.at(-2)?.trim() !== "",
		);
		const threadFrame = thread.render(width);
		check(
			`subagent thread: exact-width full-screen frame @${width}`,
			threadFrame.length === fakeTui.terminal.rows &&
				threadFrame.every((line: string) => visibleWidth(line) === width),
			JSON.stringify(threadFrame.slice(-3)),
		);
	}
	const tinyTui = { terminal: { rows: 4, columns: 7 }, requestRender() {}, invalidate() {} } as any;
	const tinyDashboard = makeSubagentDashboard(subagentRuns([subagentTask()]), tinyTui).render(7);
	check(
		"subagent dashboard: tiny terminal remains framed",
		tinyDashboard.length === 4 && tinyDashboard.every((line: string) => visibleWidth(line) === 7),
		JSON.stringify(tinyDashboard),
	);

	check(
		"thread: detail totals round without overflow",
		formatCompactUsage(COMPACT_USAGE) === "↻ 18 · ⇅ 317k · $0.0045" &&
			formatCompactUsage({ ...COMPACT_USAGE, input: 5_300_000 }).includes("⇅ 5.5m"),
	);
}

testPresetActivity();
testSubagentDashboard();

console.log(
	failures === 0 ? "\nAll dashboard render tests passed" : `\n${failures} render test(s) FAILED`,
);
process.exit(failures === 0 ? 0 : 1);
