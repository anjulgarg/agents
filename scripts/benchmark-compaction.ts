/**
 * Compares Pi's native compaction with Foreman's hybrid one-request compaction on synthetic data.
 *
 *   node_modules/.bin/tsx scripts/benchmark-compaction.ts          offline, stubbed provider
 *   node_modules/.bin/tsx scripts/benchmark-compaction.ts --live   approved synthetic live run
 *
 * Both strategies call Pi's public compact() with the same fixture, model, thinking level and
 * speed. Output goes to stdout only: a rubric, blinded summaries as JSON lines, then the mapping
 * and metrics. Nothing is written to disk. Stub results carry no latency or quality meaning.
 */
import { randomInt, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
	createAssistantMessageEventStream,
	getSupportedThinkingLevels,
	type AssistantMessage,
	type Model,
	type Api,
	type JsonObject,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	compact,
	estimateTokens,
	ModelRuntime,
	type CompactionResult,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { priorityPayload } from "../pi/extensions/lib/codex-fast.ts";
import {
	hybridInstructions,
	hybridPreparation,
	reportedServiceTier,
	type CompactionStrategy,
} from "../pi/extensions/lib/hybrid-compaction.ts";

type Preparation = SessionBeforeCompactEvent["preparation"];

const LIVE_PROVIDER = "openai-codex";
const LIVE_MODEL = "gpt-6-luna";
const THINKING = "medium";
const MAX_PROVIDER_REQUESTS = 14;
const REQUEST_TIMEOUT_MS = 120_000;
const RUN_TIMEOUT_MS = 20 * 60_000;
const MAX_OUTPUT_TOKENS = 16_000;
const MAX_FIXTURE_TOKENS = 15_000;
const FOCUS = "Keep exact file paths, error text and the next command.";

// ---------- Synthetic fixtures ----------

const zeroUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
let clock = 1_800_000_000_000;
const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: clock++ });
const assistant = (text: string): AgentMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-responses",
	provider: "synthetic",
	model: "synthetic",
	usage: zeroUsage,
	stopReason: "stop",
	timestamp: clock++,
});
const call = (id: string, name: string, args: JsonObject): AgentMessage => ({
	role: "assistant",
	content: [{ type: "toolCall", id, name, arguments: args }],
	api: "openai-responses",
	provider: "synthetic",
	model: "synthetic",
	usage: zeroUsage,
	stopReason: "toolUse",
	timestamp: clock++,
});
const tool = (id: string, name: string, text: string, isError = false): AgentMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: name,
	content: [{ type: "text", text }],
	isError,
	timestamp: clock++,
});

interface Fact {
	id: string;
	label: string;
	/** Automatic hint only: every pattern must match. Human review decides. */
	patterns: RegExp[];
}

interface Fixture {
	name: string;
	preparation: Preparation;
	facts: Fact[];
	/** Superseded statements that must not appear as current. */
	decoys: string[];
}

function preparation(
	history: AgentMessage[],
	prefix: AgentMessage[],
	previousSummary: string,
	read: string[],
	edited: string[],
): Preparation {
	const messages = [...history, ...prefix];
	return {
		firstKeptEntryId: "kept-entry-0001",
		messagesToSummarize: history,
		turnPrefixMessages: prefix,
		isSplitTurn: prefix.length > 0,
		tokensBefore: messages.reduce((sum, m) => sum + estimateTokens(m), 0) + 2_000,
		previousSummary,
		fileOps: { read: new Set(read), written: new Set(), edited: new Set(edited) },
		settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
	};
}

const queuePrevious = `## Goal
Add retry backoff to the synthetic job queue in the example service.

## Key Decisions
- **Test runner**: Jest was proposed first, then replaced by Vitest because the repo already uses it.
- **Backoff**: exponential with full jitter, capped at 30s.`;

function queueHistory(): AgentMessage[] {
	return [
		user(
			"Constraints: do not change the public API of RateLimiter, stay on Node 22.19.0, and no new dependencies.",
		),
		assistant(
			"Understood. I will keep RateLimiter's API unchanged and implement backoff inside src/queue/backoff.ts.",
		),
		user("Earlier I said use a 60s cap. Ignore that, the cap is 30s."),
		assistant("Noted: the 30s cap replaces the earlier 60s idea."),
		call("q1", "edit", { path: "src/queue/backoff.ts" }),
		tool("q1", "edit", "Applied 1 edit to src/queue/backoff.ts (+24 -3)."),
	];
}

function queuePrefix(): AgentMessage[] {
	return [
		user("Now make the backoff tests pass."),
		call("q2", "bash", { command: "npm test -- backoff" }),
		tool(
			"q2",
			"bash",
			[
				"FAIL test/queue/backoff.test.ts > computeDelay > honors Retry-After",
				"TypeError: Cannot read properties of undefined (reading 'retryAfter')",
				"    at computeDelay (src/queue/backoff.ts:42:31)",
				"Tests: 1 failed, 11 passed",
			].join("\n"),
			true,
		),
		assistant(
			"computeDelay reads response.headers.retryAfter when response is undefined for network errors. " +
				"Next: add a guard in computeDelay for a missing response, then rerun `npm test -- backoff`.",
		),
	];
}

const queueFacts: Fact[] = [
	{
		id: "constraint-api",
		label: "RateLimiter public API must not change",
		patterns: [/RateLimiter/, /API/i],
	},
	{
		id: "constraint-node",
		label: "Node 22.19.0, no new dependencies",
		patterns: [/22\.19\.0/, /dependenc/i],
	},
	{ id: "decision-cap", label: "Backoff cap is 30s (not 60s)", patterns: [/30\s?s/] },
	{ id: "decision-vitest", label: "Vitest, not Jest", patterns: [/Vitest/i] },
	{ id: "file", label: "src/queue/backoff.ts", patterns: [/src\/queue\/backoff\.ts/] },
	{
		id: "error",
		label: "Unresolved TypeError reading 'retryAfter' at backoff.ts:42",
		patterns: [/retryAfter/, /TypeError/],
	},
	{
		id: "next",
		label: "Guard missing response in computeDelay, rerun npm test -- backoff",
		patterns: [/computeDelay/, /npm test -- backoff/],
	},
];
const queueDecoys = ["Jest is the test runner", "The backoff cap is 60s"];

function sourceFile(name: string, functions: number): string {
	const lines = [`// ${name} (synthetic)`, `import { db } from "../db.ts";`, ""];
	for (let i = 0; i < functions; i++) {
		lines.push(
			`export async function step${i}(batch: readonly Row[]): Promise<number> {`,
			`\tconst rows = batch.filter((row) => row.version === ${i} && row.region !== "archive");`,
			`\tfor (const row of rows) await db.update("accounts", row.id, { version: ${i + 1} });`,
			`\treturn rows.length;`,
			`}`,
			"",
		);
	}
	return lines.join("\n");
}

function migrationHistory(): AgentMessage[] {
	const messages: AgentMessage[] = [
		user(
			"Migrate accounts to schema v7. Constraints: the migration must be idempotent, keep p95 below 200ms, " +
				"and do not touch docs/old-notes.md, which is being deleted.",
		),
		assistant("I will read the migration modules first."),
	];
	const files = [
		"src/migrate/v7/plan.ts",
		"src/migrate/v7/accounts.ts",
		"src/migrate/v7/regions.ts",
		"src/migrate/v7/verify.ts",
	];
	files.forEach((path, i) => {
		messages.push(call(`m${i}`, "read", { path }), tool(`m${i}`, "read", sourceFile(path, 26)));
	});
	messages.push(
		call("g1", "grep", { pattern: "version ===", path: "src/migrate" }),
		tool(
			"g1",
			"grep",
			Array.from(
				{ length: 40 },
				(_, i) => `src/migrate/v7/accounts.ts:${12 + i * 6}: row.version === ${i}`,
			).join("\n"),
		),
		call("b1", "bash", { command: "npm run migrate:dry -- --schema v7" }),
		tool(
			"b1",
			"bash",
			[
				...Array.from(
					{ length: 60 },
					(_, i) => `dry-run batch ${i + 1}/60 ok rows=500 p95=${120 + (i % 7) * 9}ms`,
				),
				'Error: duplicate key value violates unique constraint "accounts_pkey" (batch 61)',
			].join("\n"),
			true,
		),
		assistant(
			"The duplicate key error came from re-inserting rows. Switching accounts.ts to an upsert fixes it. " +
				"The earlier idea of disabling the constraint is rejected.",
		),
		call("e1", "edit", { path: "src/migrate/v7/accounts.ts" }),
		tool("e1", "edit", "Applied 2 edits to src/migrate/v7/accounts.ts (+9 -4)."),
		call("b2", "bash", { command: "npm run migrate:dry -- --schema v7" }),
		tool(
			"b2",
			"bash",
			Array.from(
				{ length: 61 },
				(_, i) => `dry-run batch ${i + 1}/61 ok rows=500 p95=${118 + (i % 5) * 8}ms`,
			).join("\n"),
		),
	);
	return messages;
}

function migrationPrefix(): AgentMessage[] {
	return [
		user("Dry run passes. Now run the verification suite."),
		call("v1", "bash", { command: "npm test -- migrate/v7" }),
		tool(
			"v1",
			"bash",
			[
				...Array.from({ length: 30 }, (_, i) => `PASS test/migrate/v7/case-${i + 1}.test.ts`),
				"FAIL test/migrate/v7/verify.test.ts > verifyRegions > rejects archived rows",
				"AssertionError: expected 3 archived rows to be skipped, got 0",
				"    at verifyRegions (src/migrate/v7/verify.ts:88:11)",
			].join("\n"),
			true,
		),
		call("r1", "read", { path: "src/migrate/v7/verify.ts", offset: 70, limit: 40 }),
		tool("r1", "read", sourceFile("src/migrate/v7/verify.ts", 7)),
		assistant(
			'verifyRegions does not filter region === "archive". Next: add that filter in verify.ts and rerun ' +
				"`npm test -- migrate/v7`.",
		),
	];
}

const migrationPrevious = `## Goal
Ship schema v7 for accounts.

## Key Decisions
- **Batching**: 500 rows per batch.
- **Rollback**: keep the v6 snapshot until verification passes.`;

const migrationFacts: Fact[] = [
	{ id: "constraint-idempotent", label: "Migration must be idempotent", patterns: [/idempotent/i] },
	{ id: "constraint-p95", label: "p95 below 200ms", patterns: [/200\s?ms/] },
	{ id: "constraint-notes", label: "Do not touch docs/old-notes.md", patterns: [/old-notes\.md/] },
	{
		id: "decision-upsert",
		label: "Upsert fixed duplicate key; disabling the constraint was rejected",
		patterns: [/upsert/i],
	},
	{ id: "decision-batch", label: "500 rows per batch, keep v6 snapshot", patterns: [/500/, /v6/] },
	{ id: "file", label: "src/migrate/v7/verify.ts", patterns: [/src\/migrate\/v7\/verify\.ts/] },
	{
		id: "error",
		label: "Unresolved: 3 archived rows not skipped at verify.ts:88",
		patterns: [/archiv/i, /verify/i],
	},
	{
		id: "next",
		label: "Filter archived regions in verify.ts, rerun npm test -- migrate/v7",
		patterns: [/npm test -- migrate\/v7/],
	},
];
const migrationDecoys = [
	"The duplicate key error is unresolved",
	"Disable the accounts_pkey constraint",
	"Edit docs/old-notes.md",
];

function fixtures(): { split: Fixture[]; nonSplit: Fixture } {
	const queue: Fixture = {
		name: "queue-split",
		preparation: preparation(
			queueHistory(),
			queuePrefix(),
			queuePrevious,
			[],
			["src/queue/backoff.ts"],
		),
		facts: queueFacts,
		decoys: queueDecoys,
	};
	const migration: Fixture = {
		name: "migration-tool-heavy-split",
		preparation: preparation(
			migrationHistory(),
			migrationPrefix(),
			migrationPrevious,
			[
				"src/migrate/v7/plan.ts",
				"src/migrate/v7/accounts.ts",
				"src/migrate/v7/regions.ts",
				"src/migrate/v7/verify.ts",
			],
			["src/migrate/v7/accounts.ts"],
		),
		facts: migrationFacts,
		decoys: migrationDecoys,
	};
	const nonSplit: Fixture = {
		name: "queue-non-split",
		preparation: preparation(
			[...queueHistory(), ...queuePrefix()],
			[],
			queuePrevious,
			[],
			["src/queue/backoff.ts"],
		),
		facts: queueFacts,
		decoys: queueDecoys,
	};
	return { split: [queue, migration], nonSplit };
}

// ---------- Runs ----------

interface Run {
	id: string;
	fixture: Fixture;
	strategy: CompactionStrategy;
	pair: number;
	position: 1 | 2;
	expectedRequests: number;
}

interface Outcome {
	run: Run;
	summary: string;
	requests: number;
	serviceTiers: string[];
	estimatedInputTokens: number;
	usage?: Usage;
	elapsedMs: number;
	boundaryKept: boolean;
	inputUnchanged: boolean;
}

function expectedRequests(prep: Preparation, strategy: CompactionStrategy): number {
	if (strategy === "hybrid" || !prep.isSplitTurn || !prep.turnPrefixMessages.length) return 1;
	return prep.messagesToSummarize.length ? 2 : 1;
}

function plan(): Run[] {
	const { split, nonSplit } = fixtures();
	// Two split variants, each in both orders, alternating which strategy goes first.
	const pairs: [Fixture, CompactionStrategy][] = [
		[split[0], "native"],
		[split[1], "hybrid"],
		[split[0], "hybrid"],
		[split[1], "native"],
		[nonSplit, "native"],
	];
	return pairs.flatMap(([fixture, first], pair) => {
		const second: CompactionStrategy = first === "native" ? "hybrid" : "native";
		return ([first, second] as const).map((strategy, i) => ({
			id: randomUUID().slice(0, 8),
			fixture,
			strategy,
			pair: pair + 1,
			position: (i + 1) as 1 | 2,
			expectedRequests: expectedRequests(fixture.preparation, strategy),
		}));
	});
}

function snapshot(prep: Preparation): string {
	const { read, written, edited } = prep.fileOps;
	return JSON.stringify({ ...prep, fileOps: [[...read], [...written], [...edited]] });
}

function contextChars(context: Parameters<StreamFn>[1]): number {
	return JSON.stringify(context).length;
}

function stubStream(): StreamFn {
	return (model, context) => {
		const stream = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "text",
					text: `## Goal\nStub summary of ${contextChars(context)} request characters.`,
				},
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage,
			stopReason: "stop",
			timestamp: Date.now(),
		};
		queueMicrotask(() => stream.end(message));
		return stream;
	};
}

const stubModel: Model<Api> = {
	id: "stub",
	name: "Offline stub",
	api: "openai-responses",
	provider: "offline",
	baseUrl: "http://offline.invalid",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400_000,
	maxTokens: 128_000,
} as Model<Api>;

async function execute(
	run: Run,
	model: Model<Api>,
	base: StreamFn,
	budget: { used: number },
	runSignal: AbortSignal,
): Promise<Outcome> {
	const original = run.fixture.preparation;
	const before = snapshot(original);
	let requests = 0;
	let estimatedInputTokens = 0;
	const serviceTiers: string[] = [];
	const stream: StreamFn = (target, context, options) => {
		if (budget.used >= MAX_PROVIDER_REQUESTS) throw new Error("Provider request budget exhausted");
		if (runSignal.aborted || requests >= run.expectedRequests)
			throw new Error("Unexpected request");
		budget.used += 1;
		const index = requests;
		serviceTiers.push("unknown");
		requests += 1;
		estimatedInputTokens += Math.ceil(contextChars(context) / 4);
		return base(target, context, {
			...options,
			signal: AbortSignal.any([runSignal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
			transport: "sse",
			maxRetries: 0,
			maxTokens: MAX_OUTPUT_TOKENS,
			onPayload: priorityPayload,
			onProviderStreamEvent(data) {
				const tier = reportedServiceTier(data);
				if (tier) serviceTiers[index] = tier;
			},
		});
	};
	const hybrid = run.strategy === "hybrid";
	const started = performance.now();
	// retry is left undefined: Pi's summarizer then makes no retries.
	const result: CompactionResult = await compact(
		hybrid ? hybridPreparation(original) : original,
		model,
		undefined,
		undefined,
		hybrid ? hybridInstructions(original, FOCUS) : FOCUS,
		runSignal,
		THINKING,
		stream,
	);
	const elapsedMs = performance.now() - started;
	if (requests !== run.expectedRequests)
		throw new Error(`Run ${run.id}: ${requests} requests, expected ${run.expectedRequests}`);
	if (!result.summary.trim() || /^\s*<(read|modified)-files>/.test(result.summary))
		throw new Error(`Run ${run.id}: empty summary`);
	return {
		run,
		summary: result.summary,
		requests,
		serviceTiers,
		estimatedInputTokens,
		usage: result.usage,
		elapsedMs,
		boundaryKept:
			result.firstKeptEntryId === original.firstKeptEntryId &&
			result.tokensBefore === original.tokensBefore,
		inputUnchanged: snapshot(original) === before,
	};
}

// ---------- Reporting ----------

const RUBRIC = [
	"Score each blinded summary before reading the mapping:",
	"  1. Required facts: mark each fact for its fixture present and correct (1) or missing/wrong (0).",
	"  2. Contradictions: count decoys stated as current, and any claim the fixture does not support.",
	"  3. Continuation: could the next action be taken from the summary alone (yes/no)?",
	"Adopt hybrid only if every critical fact is kept, there are no new contradictions, and median",
	"split latency is at least 20% lower without higher median cost. Small samples are indicative only.",
];

function median(values: number[]): number | undefined {
	if (!values.length) return;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function shuffle<T>(items: T[]): T[] {
	const out = [...items];
	for (let i = out.length - 1; i > 0; i--) {
		const j = randomInt(i + 1);
		[out[i], out[j]] = [out[j], out[i]];
	}
	return out;
}

function report(outcomes: Outcome[], live: boolean, fixtureList: Fixture[]): void {
	const print = (value: unknown) => console.log(JSON.stringify(value));
	print({ type: "rubric", lines: RUBRIC });
	for (const fixture of fixtureList)
		print({
			type: "fixture",
			fixture: fixture.name,
			facts: fixture.facts.map(({ id, label }) => ({ id, label })),
			decoys: fixture.decoys,
		});
	for (const outcome of shuffle(outcomes))
		print({
			type: "summary",
			id: outcome.run.id,
			fixture: outcome.run.fixture.name,
			summary: outcome.summary,
		});
	console.log("----- mapping and metrics below: score the summaries above first -----");
	for (const o of outcomes)
		print({
			type: "run",
			id: o.run.id,
			fixture: o.run.fixture.name,
			strategy: o.run.strategy,
			pair: o.run.pair,
			position: o.run.position,
			requests: o.requests,
			serviceTiers: live ? o.serviceTiers : null,
			estimatedInputTokens: o.estimatedInputTokens,
			usage:
				live && o.usage
					? {
							input: o.usage.input,
							output: o.usage.output,
							cacheRead: o.usage.cacheRead,
							cost: o.usage.cost.total,
							costFromProvider: o.usage.cost.totalFromProvider === true,
						}
					: null,
			elapsedMs: live ? Math.round(o.elapsedMs) : null,
			boundaryKept: o.boundaryKept,
			inputUnchanged: o.inputUnchanged,
			keywordHints: o.run.fixture.facts
				.filter((fact) => !fact.patterns.every((p) => p.test(o.summary)))
				.map((fact) => fact.id),
		});
	const split = (strategy: CompactionStrategy) =>
		outcomes.filter((o) => o.run.strategy === strategy && o.run.fixture.preparation.isSplitTurn);
	const stats = (strategy: CompactionStrategy) => ({
		runs: split(strategy).length,
		requests: split(strategy).reduce((sum, o) => sum + o.requests, 0),
		medianEstimatedInputTokens: median(split(strategy).map((o) => o.estimatedInputTokens)),
		medianCost:
			live && split(strategy).every((o) => o.usage)
				? median(split(strategy).map((o) => o.usage!.cost.total))
				: null,
		medianElapsedMs: live ? median(split(strategy).map((o) => Math.round(o.elapsedMs))) : null,
	});
	print({
		type: "split-medians",
		mode: live ? "live" : "offline-stub (no latency, cost or quality meaning)",
		native: stats("native"),
		hybrid: stats("hybrid"),
		note: "keywordHints lists facts whose patterns did not match; it is a hint, not a quality score.",
	});
}

// ---------- Main ----------

async function main(): Promise<void> {
	const { values } = parseArgs({ options: { live: { type: "boolean", default: false } } });
	const live = values.live === true;
	const runs = plan();
	const fixtureList = [...new Set(runs.map((run) => run.fixture))];
	for (const fixture of fixtureList) {
		const prep = fixture.preparation;
		const tokens = [...prep.messagesToSummarize, ...prep.turnPrefixMessages].reduce(
			(sum, m) => sum + estimateTokens(m),
			0,
		);
		if (tokens > MAX_FIXTURE_TOKENS)
			throw new Error(`${fixture.name} is ${tokens} tokens, over the cap`);
		console.error(`fixture ${fixture.name}: ~${tokens} estimated tokens`);
	}
	const planned = runs.reduce((sum, run) => sum + run.expectedRequests, 0);
	if (planned > MAX_PROVIDER_REQUESTS)
		throw new Error(
			`Planned ${planned} provider requests exceed the cap of ${MAX_PROVIDER_REQUESTS}`,
		);
	console.error(`planned provider requests: ${planned} (cap ${MAX_PROVIDER_REQUESTS})`);

	let model = stubModel;
	let base = stubStream();
	let runtime: ModelRuntime | undefined;
	if (live) {
		runtime = await ModelRuntime.create({ allowModelNetwork: false, modelsPath: null });
		const found = runtime
			.getAvailableSnapshot()
			.find((m) => m.provider === LIVE_PROVIDER && m.id === LIVE_MODEL);
		if (!found)
			throw new Error(`${LIVE_PROVIDER}/${LIVE_MODEL} is not available; nothing was sent`);
		if (!getSupportedThinkingLevels(found).includes(THINKING))
			throw new Error(`${LIVE_PROVIDER}/${LIVE_MODEL} does not support ${THINKING} thinking`);
		model = found;
		const models = runtime;
		base = (target, context, options) => models.streamSimple(target, context, options);
	}

	const controller = new AbortController();
	const deadline = setTimeout(
		() => controller.abort(new Error("Benchmark time limit")),
		RUN_TIMEOUT_MS,
	);
	const budget = { used: 0 };
	const outcomes: Outcome[] = [];
	try {
		for (const [index, run] of runs.entries()) {
			outcomes.push(await execute(run, model, base, budget, controller.signal));
			console.error(`run ${index + 1}/${runs.length} done`);
		}
	} catch (error) {
		// Fail closed: stop sending, report what completed.
		controller.abort();
		process.exitCode = 1;
		console.error(`stopped: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		clearTimeout(deadline);
		await runtime?.settleCredentialWrites();
	}
	const failures = outcomes.filter((o) => !o.boundaryKept || !o.inputUnchanged);
	if (failures.length) {
		process.exitCode = 1;
		console.error(`invariant failures: ${failures.map((o) => o.run.id).join(", ")}`);
	}
	console.error(`provider requests used: ${budget.used}`);
	report(outcomes, live, fixtureList);
}

await main();
