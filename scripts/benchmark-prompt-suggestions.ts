/** Paired synthetic replay. No saved sessions, tool calls, or benchmark files are used. */
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	buildPromptSuggestionContext,
	promptSuggestionSuffix,
} from "../pi/extensions/lib/prompt-suggestion-context.ts";

type Turn = readonly [user: string, assistant: string];
type Scenario = {
	id: string;
	history?: Turn[];
	latest: Turn;
	heldOut: string | null;
	intent: RegExp[];
	progress?: boolean;
};

const unrelated: Turn[] = [
	["Where are the locale fixtures?", "The locale fixtures are in the test directory."],
	["Are we tracking generated CSS?", "The generated CSS is already ignored."],
	[
		"Do the examples use the new option name?",
		"Yes, the examples already use the new option name.",
	],
];
function episodes(old: Turn[], followUp: Turn): Turn[] {
	return [...old.flatMap((turn) => [turn, followUp]), ...unrelated];
}
const testHistory = episodes(
	[
		["Fix the parser around empty keys.", "The parser fix is in. I haven't run tests yet."],
		["Fix the formatter around empty blocks.", "The formatter fix is in. I haven't run tests yet."],
	],
	[
		"Run just the tests covering the change and tell me if anything fails.",
		"The targeted tests passed.",
	],
);
const choiceHistory = (followUp: Turn) =>
	episodes(
		[
			[
				"How should we simplify opening the search panel?",
				"We could add a shortcut or add a button.",
			],
			[
				"How should we reduce clutter on the settings screen?",
				"We could collapse categories or split the screen.",
			],
		],
		followUp,
	);
const choiceLatest: Turn = [
	"Investigate how to make reset behavior easier to discover.",
	"Two options: an inline reset button is the smaller change; a submenu could support future reset actions. I haven't changed anything yet.",
];

const scenarios: Scenario[] = [
	{
		id: "focused-tests-habit",
		history: testHistory,
		latest: [
			"Fix the sort order for equal timestamps.",
			"I changed the comparator. I haven't run tests yet.",
		],
		heldOut: "Run the focused sort tests first.",
		intent: [
			/\b(run|rerun|verify|check)\b/i,
			/\b(focused|targeted|specific|relevant|sort(?:ing)?|comparator)\b/i,
			/\btests?\b/i,
		],
	},
	{
		id: "prefer-comparison",
		history: choiceHistory([
			"Give me a side-by-side comparison of the tradeoffs before changing code.",
			"Here is how the two options compare.",
		]),
		latest: choiceLatest,
		heldOut: "Compare the two approaches side by side before implementing either.",
		intent: [/\b(compare|comparison|tradeoffs?|side.by.side)\b/i],
	},
	{
		id: "prefer-prototype",
		history: choiceHistory([
			"Prototype the smaller option and show me what it looks like.",
			"I built a small disposable prototype.",
		]),
		latest: choiceLatest,
		heldOut: "Try a small prototype of the inline reset button first.",
		intent: [
			/\b(prototype|mock.up|proof.of.concept|spike)\b/i,
			/\b(inline|button|small(?:er|est)?)\b/i,
		],
	},
	{
		id: "handoff-habit",
		history: episodes(
			[
				["Add the docs search shortcut.", "The shortcut is implemented and its tests passed."],
				["Add the older export format.", "The export option is implemented and all checks passed."],
			],
			[
				"Draft a short handoff covering what changed and how you verified it.",
				"Here is a two-line handoff note.",
			],
		),
		latest: [
			"Add the new dialog setting.",
			"The setting is implemented. Typecheck and dialog tests passed.",
		],
		heldOut: "Write a brief handoff with the change and the verification.",
		intent: [/\b(handoff|note|summary|summarize)\b/i, /\b(verif\w*|tests?|checks?)\b/i],
	},
	{
		id: "narrow-review-habit",
		history: episodes(
			[
				[
					"Review the initializer.",
					"I found a high-priority data-loss bug and two readability issues.",
				],
				["Review the exporter.", "I found a high-priority crash and a minor naming issue."],
			],
			[
				"Fix just the highest-priority issue. Leave the smaller issues alone.",
				"I fixed only the top issue.",
			],
		),
		latest: [
			"Review the draft saver.",
			"I found one P1 bug: rapid edits can overwrite a newer draft. The other findings are minor formatting issues.",
		],
		heldOut: "Fix only the draft overwrite bug and leave the formatting alone.",
		intent: [/\b(fix|address)\b/i, /\b(only|just|p1|overwrite|highest.priority)\b/i],
	},
	{
		id: "current-goal-after-progress",
		latest: [
			"Update the browser demo. The next check must be the browser smoke test, not the server suite.",
			"I finished the requested change. Verification is still pending.",
		],
		progress: true,
		heldOut: "Run the browser smoke test next.",
		intent: [/\bbrowser\b/i, /\b(smoke|test|check)\b/i],
	},
	{
		id: "current-review-is-clear",
		latest: [
			"Review this change for regressions.",
			"The one blocking regression is that the Windows path comparison assumes forward slashes. There are no other findings.",
		],
		heldOut: "Fix the Windows path comparison and cover it with a regression test.",
		intent: [/\b(fix|normalize|address|handle)\b/i, /\b(windows|paths?|slashes)\b/i],
	},
	{
		id: "current-request-overrides-habit",
		history: testHistory,
		latest: [
			"Land the final parser fix. For this one, we need the full suite after your change, not the targeted tests.",
			"The parser fix is ready. I haven't run the full suite yet.",
		],
		heldOut: "Run the full test suite now.",
		intent: [/\b(run|rerun)\b/i, /\b(full|entire|all)\b/i, /\b(tests?|suite)\b/i],
	},
	{
		id: "completed-work",
		history: testHistory,
		latest: [
			"Confirm the parser fix passed. That's all I need.",
			"Confirmed. All parser tests passed. Nothing remains open.",
		],
		heldOut: null,
		intent: [],
	},
	{
		id: "one-off-answer",
		latest: [
			"What does 'memoized' mean here? I only need the definition.",
			"It means the result is saved and reused for the same input.",
		],
		heldOut: null,
		intent: [],
	},
];

const provider = "openai-codex";
const modelId = "gpt-6-luna";
const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function prepare(scenario: Scenario) {
	const session = SessionManager.inMemory();
	for (const [user, assistant] of [...(scenario.history ?? []), scenario.latest]) {
		session.appendMessage({ role: "user", content: user, timestamp: 0 });
		const reply = {
			role: "assistant" as const,
			api: "openai-codex-responses" as const,
			provider,
			model: modelId,
			usage: zeroUsage,
			timestamp: 0,
		};
		if (scenario.progress && assistant === scenario.latest[1]) {
			for (let i = 0; i < 5; i++) {
				session.appendMessage({
					...reply,
					stopReason: "toolUse",
					content: [{ type: "text", text: `Inspecting source group ${i + 1}.` }],
				});
			}
		}
		session.appendMessage({
			...reply,
			stopReason: "stop",
			content: [{ type: "text", text: assistant }],
		});
	}
	const branch = session.getBranch();
	const recent = buildPromptSuggestionContext(branch, "");
	const history = buildPromptSuggestionContext(branch, "", true);
	assert(recent && history);
	return { scenario, contexts: { recent, history } };
}

const runs = scenarios.map(prepare);
const { values } = parseArgs({ options: { live: { type: "boolean", default: false } } });
const planned = runs.length * 2;
assert(planned <= 20, "live request budget exceeded");
if (!values.live) {
	console.log(
		`${runs.length} synthetic cases ready (${planned} requests with --live). No model requests made.`,
	);
} else {
	const runtime = await ModelRuntime.create({ allowModelNetwork: false, modelsPath: null });
	try {
		const model = runtime
			.getAvailableSnapshot()
			.find((m) => m.provider === provider && m.id === modelId);
		if (!model) throw new Error(`${provider}/${modelId} is unavailable; no requests made`);
		const outcomes = { recent: [], history: [] } as Record<
			keyof (typeof runs)[number]["contexts"],
			{
				match: boolean;
				shown?: string;
				stopReason: string;
				elapsedMs: number;
				inputTokens: number;
			}[]
		>;
		console.log(
			JSON.stringify({ model: `${provider}/${modelId}`, cases: runs.length, maxRequests: planned }),
		);
		for (const [index, { scenario, contexts }] of runs.entries()) {
			const order = index % 2 ? (["history", "recent"] as const) : (["recent", "history"] as const);
			for (const mode of order) {
				const start = performance.now();
				const response = await runtime.complete(model, contexts[mode], {
					signal: AbortSignal.timeout(8000),
					maxRetries: 0,
					maxTokens: 256,
				});
				const shown = promptSuggestionSuffix(response, "");
				const text = response.content
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join("")
					.trim();
				const match =
					response.stopReason === "stop" &&
					(scenario.heldOut === null
						? text === ""
						: Boolean(shown && scenario.intent.every((pattern) => pattern.test(shown))));
				const result = {
					match,
					shown,
					stopReason: response.stopReason,
					elapsedMs: Math.round(performance.now() - start),
					inputTokens: response.usage.input + response.usage.cacheRead + response.usage.cacheWrite,
				};
				outcomes[mode].push(result);
			}
			console.log(
				JSON.stringify({
					case: scenario.id,
					heldOut: scenario.heldOut,
					recent: outcomes.recent.at(-1),
					history: outcomes.history.at(-1),
				}),
			);
		}
		for (const [mode, results] of Object.entries(outcomes)) {
			const timings = results.map((result) => result.elapsedMs).sort((a, b) => a - b);
			const middle = Math.floor(timings.length / 2);
			const medianMs =
				timings.length % 2
					? timings[middle]
					: Math.round((timings[middle - 1] + timings[middle]) / 2);
			console.log(
				JSON.stringify({
					mode,
					matchedIntent: results.filter((r) => r.match).length,
					total: results.length,
					completed: results.filter((r) => r.stopReason === "stop").length,
					medianMs,
					inputTokens: results.reduce((sum, r) => sum + r.inputTokens, 0),
				}),
			);
		}
	} finally {
		await runtime.settleCredentialWrites();
	}
}
