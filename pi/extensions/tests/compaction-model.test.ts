import { mock } from "node:test";
import { idleCompactionStore } from "../lib/automatic-recaps.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { initTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	CHECKPOINT_INSTRUCTIONS,
	checkpointTail,
	checkpointThreshold,
	effectiveCompactionSettings,
	planCheckpoint,
} from "../lib/adaptive-compaction.ts";
import { registerCompactionModel } from "../lib/compaction-model.ts";
import {
	DEFAULT_DUPLICATE_READ_OPTIONS,
	HYBRID_ONGOING_TASK_INSTRUCTIONS,
	maskDuplicateReads,
	OMITTED_READ_PLACEHOLDER,
} from "../lib/hybrid-compaction.ts";
import { createModelPreferenceStore } from "../model-preference.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-compaction-"));
const file = join(dir, "compaction-model.json");
const store = createModelPreferenceStore(file);
const fast = { provider: "openai-codex", id: "gpt-5.5", name: "Demo Codex", reasoning: true };
const sol = { ...fast, id: "gpt-6.2-sol", name: "Sol" };
const solFast = {
	provider: sol.provider,
	id: sol.id,
	thinkingLevel: "low",
	speed: "fast",
} as const;
const other = { ...fast, provider: "other", reasoning: false };
const notices: string[] = [];
const requests: any[] = [];
let response = {
	stopReason: "stop",
	content: [{ type: "text", text: "Summary" }],
	usage: { input: 42 },
};
const ctx = {
	model: other,
	thinkingLevel: "off",
	scopedModels: [{ model: fast }, { model: sol }],
	ui: { notify: (text: string) => notices.push(text) },
	modelRegistry: {
		getAvailable: () => [other, fast, sol],
		streamSimple(model: unknown, context: unknown, options: any) {
			requests.push({ model, context, options });
			return { result: async () => response };
		},
	},
};
function session() {
	const handlers = new Map<string, any>();
	const actions = registerCompactionModel(
		{
			getThinkingLevel: () => "off",
			registerCommand: (name: string, command: unknown) => handlers.set(name, command),
			on: (name: string, handler: unknown) => handlers.set(name, handler),
		} as any,
		createModelPreferenceStore(file),
		createModelPreferenceStore(join(dir, "summary.json")),
	);
	handlers.get("session_start")({}, ctx);
	return {
		actions,
		submit: (state: Parameters<typeof actions.save>[1]) => actions.save(ctx as any, state),
		finish: async (entry?: unknown) => {
			handlers.get("session_compact")(
				{ compactionEntry: entry ?? {}, fromExtension: !!entry },
				ctx,
			);
			await new Promise<void>((resolve) => setImmediate(resolve));
		},
		fail: () => handlers.get("session_compact_failed")({}, ctx),
		compact: (event: unknown) => handlers.get("session_before_compact")(event, ctx),
		strategy: actions.setStrategy,
		// Masking must not depend on context usage, so reading it throws here.
		context: (messages: unknown[]) =>
			handlers.get("context")(
				{ type: "context", messages },
				{
					...ctx,
					getContextUsage: () => {
						throw new Error("context usage must not be read");
					},
				},
			),
		handlers,
	};
}
const assistantBase = {
	role: "assistant",
	api: "test",
	provider: "test",
	model: "test",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	timestamp: 1,
};
const user = (text: string) => ({ role: "user", content: text, timestamp: 1 });
const say = (text: string) => ({
	...assistantBase,
	stopReason: "stop",
	content: [{ type: "text", text }],
});
const call = (id: string, args: Record<string, unknown>, name = "read") => ({
	...assistantBase,
	stopReason: "toolUse",
	content: [{ type: "toolCall", id, name, arguments: args }],
});
const result = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 1,
	...extra,
});
const text = (value: unknown) => JSON.stringify(value);

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
const defaults = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
const controller = new AbortController();
const event = {
	reason: "manual",
	customInstructions: "Focus on tests",
	signal: controller.signal,
	branchEntries: [],
	preparation: {
		messagesToSummarize: [{ role: "user", content: "Hello", timestamp: 1 }],
		firstKeptEntryId: "keep",
		tokensBefore: 1000,
		isSplitTurn: false,
		turnPrefixMessages: [],
		fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set() },
	},
};
try {
	const { submit, compact, finish, fail } = session();
	assert.equal(await compact(event), undefined);
	assert.throws(() => submit({ provider: "other", id: other.id, thinkingLevel: "off" }));
	assert.throws(() => submit({ provider: fast.provider, id: fast.id, thinkingLevel: "max" }));
	assert.equal(store.read().status, "missing");
	submit(solFast);
	const child = session();
	assert.deepEqual(child.actions.store.read(), { status: "configured", model: solFast });
	const { compaction } = await child.compact(event);
	await child.finish(compaction);
	assert.match(
		notices.at(-1)!,
		/Compacted in \d+\.\ds · openai-codex\/gpt-6\.2-sol low · fast requested · no fallback/,
	);
	assert.equal(compaction.firstKeptEntryId, "keep");
	assert.equal(compaction.tokensBefore, 1000);
	assert.equal(compaction.usage.input, 42);
	assert.match(compaction.summary, /Summary/);
	assert.deepEqual(compaction.details.readFiles, ["a.ts"]);
	assert.equal(requests[0].model, sol);
	assert.match(JSON.stringify(requests[0].context), /Focus on tests/);
	assert.equal(requests[0].options.reasoning, "low");
	assert.equal(requests[0].options.signal, event.signal);
	assert.deepEqual(requests[0].options.onPayload({ keep: 1 }), {
		keep: 1,
		service_tier: "priority",
	});
	assert.equal(ctx.model, other);
	submit({ provider: sol.provider, id: sol.id, thinkingLevel: "high" });
	const second = await child.compact({
		...event,
		reason: "threshold",
		branchEntries: [{ type: "compaction", fromHook: true, ...compaction }],
		preparation: {
			...event.preparation,
			previousSummary: compaction.summary,
			fileOps: { ...event.preparation.fileOps, read: new Set(["b.ts"]) },
		},
	});
	await child.finish(second.compaction);
	assert.match(notices.at(-1)!, /high · standard · no fallback/);
	assert.deepEqual(second.compaction.details.readFiles.sort(), ["a.ts", "b.ts"]);
	assert.equal(requests.at(-1).model, sol);
	assert.equal(requests.at(-1).options.onPayload, undefined);
	ctx.scopedModels = [{ model: fast }];
	assert.equal(await compact(event), undefined);
	assert.equal(requests.length, 2);
	ctx.scopedModels = [];
	const before = store.read();
	assert.throws(() =>
		submit({ provider: other.provider, id: other.id, thinkingLevel: "off", speed: "fast" }),
	);
	assert.deepEqual(store.read(), before);
	response = { ...response, stopReason: "error" };
	assert.equal(await compact({ ...event, reason: "overflow" }), undefined);
	assert.match(notices.at(-1)!, /native compaction/);
	await finish();
	assert.match(
		notices.at(-1)!,
		/native fallback: other\/gpt-5.5 off · configured: openai-codex\/gpt-6.2-sol high standard/,
	);
	response = { ...response, stopReason: "stop", content: [] };
	assert.equal(await compact(event), undefined);
	fail();
	const count = notices.length;
	await finish();
	assert.equal(notices.length, count);
	const pending = compact(event);
	controller.abort();
	assert.deepEqual(await pending, { cancel: true });
	assert.deepEqual(await compact(event), { cancel: true });
	submit(null);
	assert.deepEqual(store.read(), { status: "configured", model: null });
	assert.equal(await child.compact({ ...event, signal: new AbortController().signal }), undefined);
	writeFileSync(file, '{"version":2}');
	assert.throws(() => submit(null));
	assert.equal(readFileSync(file, "utf8"), '{"version":2}');
	await hybridTests();
	await adaptiveTests();
} finally {
	rmSync(dir, { recursive: true, force: true });
}

async function hybridTests(): Promise<void> {
	rmSync(file, { force: true });
	const s = session();
	s.submit(solFast);
	assert.equal(s.actions.strategy, "adaptive");
	response = {
		stopReason: "stop",
		content: [{ type: "text", text: "Summary" }],
		usage: { input: 1200, output: 80, cost: { total: 0.0123 } },
	} as any;

	// Synthetic Pi session: history, then a split turn whose tail Pi keeps.
	const manager = SessionManager.inMemory("/tmp/foreman-hybrid");
	const history = [user("HISTORY-1 decide on vitest"), say("HISTORY-2 agreed")];
	const prefix = [
		user("PREFIX-1 fix the failing test"),
		call("p1", { path: "src/a.ts" }),
		result("p1", "PREFIX-2 contents"),
	];
	const kept = [call("k1", { path: "src/b.ts" }), result("k1", "KEPT contents")];
	const ids = [...history, ...prefix, ...kept].map((m) => manager.appendMessage(m as any));
	const firstKept = ids[history.length + prefix.length];
	const projectionBefore = manager.buildSessionProjection().messages;
	const original = {
		messagesToSummarize: history,
		turnPrefixMessages: prefix,
		isSplitTurn: true,
		firstKeptEntryId: firstKept,
		tokensBefore: 5000,
		previousSummary: "PREVIOUS summary",
		fileOps: { read: new Set(["src/a.ts"]), written: new Set<string>(), edited: new Set<string>() },
		settings: { enabled: true, reserveTokens: 1000, keepRecentTokens: 2000 },
	};
	const snapshot = text({ ...original, fileOps: [...original.fileOps.read] });
	const splitEvent = {
		reason: "threshold",
		customInstructions: "Focus on tests",
		signal: new AbortController().signal,
		branchEntries: [],
		preparation: original,
	};

	// Native strategy keeps Pi's two-request split path.
	let before = requests.length;
	await s.strategy("native");
	assert.equal(s.actions.strategy, "native");
	const native = await s.compact(splitEvent);
	assert.equal(requests.length - before, 2);
	assert.match(native.compaction.summary, /Turn Context \(split turn\)/);
	for (const [i, tier] of ["default", "priority"].entries()) {
		requests[before + i].options.onProviderStreamEvent({
			type: "response.completed",
			response: { service_tier: tier },
		});
	}
	await s.finish(native.compaction);
	assert.match(notices.at(-1)!, /tier: default\/priority · no fallback · native · 2 requests/);

	await s.strategy("hybrid");
	assert.equal(s.actions.strategy, "hybrid");
	before = requests.length;
	const hybrid = await s.compact(splitEvent);
	assert.equal(requests.length - before, 1);
	const request = text(requests.at(-1).context);
	assert.ok(request.includes("PREVIOUS summary"));
	const order = ["HISTORY-1", "HISTORY-2", "PREFIX-1", "PREFIX-2"].map((m) => request.indexOf(m));
	assert.ok(
		order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1])),
		request,
	);
	assert.ok(!request.includes("KEPT contents"));
	assert.ok(request.includes("Focus on tests"));
	assert.ok(request.includes(HYBRID_ONGOING_TASK_INSTRUCTIONS));
	assert.equal(requests.at(-1).model, sol);
	assert.equal(requests.at(-1).options.reasoning, "low");
	assert.ok(requests.at(-1).options.onPayload);
	const compaction = hybrid.compaction;
	assert.doesNotMatch(compaction.summary, /Turn Context/);
	assert.equal(compaction.firstKeptEntryId, firstKept);
	assert.equal(compaction.tokensBefore, 5000);
	assert.equal(compaction.usage.input, 1200);
	assert.deepEqual(compaction.details.readFiles, ["src/a.ts"]);
	assert.equal(compaction.details.foremanCompaction, true);
	assert.equal(text({ ...original, fileOps: [...original.fileOps.read] }), snapshot);
	assert.equal(original.isSplitTurn, true);
	assert.equal(original.turnPrefixMessages.length, 3);

	const report = requests.at(-1).options.onProviderStreamEvent;
	report({ type: "response.completed", response: { service_tier: "default" } });
	report({ type: "response.created", response: { service_tier: "priority" } });
	report({ type: "response.completed", response: { service_tier: "bad\ntext" } });
	await s.finish(compaction);
	assert.match(
		notices.at(-1)!,
		/Compacted in \d+\.\ds · openai-codex\/gpt-6\.2-sol low · fast requested · tier: default · no fallback · hybrid · 1 request · 1\.2k in \/ 80 out · ~\$0\.0123/,
	);

	// Pi keeps exactly the tail it chose, with the hybrid summary in front.
	manager.appendCompaction(
		compaction.summary,
		compaction.firstKeptEntryId,
		compaction.tokensBefore,
		compaction.details,
		true,
		compaction.usage,
	);
	const after = manager.buildSessionProjection().messages as any[];
	assert.equal(projectionBefore.length, 7);
	assert.equal(after.length, 3);
	assert.equal(after[0].role, "compactionSummary");
	assert.match(after[0].summary, /Summary/);
	assert.deepEqual(after.slice(1), kept);

	// Non-split and empty-history preparations also use one request without the ongoing note.
	for (const preparation of [
		{ ...original, isSplitTurn: false, turnPrefixMessages: [] },
		{ ...original, messagesToSummarize: [] },
	]) {
		before = requests.length;
		const { compaction: c } = await s.compact({ ...splitEvent, preparation });
		assert.equal(requests.length - before, 1);
		assert.equal(c.firstKeptEntryId, firstKept);
		assert.equal(
			text(requests.at(-1).context).includes(HYBRID_ONGOING_TASK_INSTRUCTIONS),
			preparation.isSplitTurn,
		);
		await s.finish(c);
	}

	// Failure falls back natively once; abort cancels without retry.
	response = { ...response, stopReason: "error" };
	before = requests.length;
	assert.equal(await s.compact(splitEvent), undefined);
	assert.equal(requests.length - before, 1);
	await s.finish();
	assert.match(notices.at(-1)!, /native fallback: other\/gpt-5\.5 off · configured: .* · hybrid/);
	response = { ...response, stopReason: "stop" };
	const abort = new AbortController();
	before = requests.length;
	const cancelled = s.compact({ ...splitEvent, signal: abort.signal });
	abort.abort();
	assert.deepEqual(await cancelled, { cancel: true });
	assert.ok(requests.length - before <= 1);

	// Deferred notices never reach a shut down, replaced or disposed session.
	for (const end of ["session_shutdown", "session_start", "dispose"]) {
		const { compaction: c } = await s.compact(splitEvent);
		const count = notices.length;
		const stale = {
			...ctx,
			get ui(): never {
				throw new Error("This extension ctx is stale");
			},
		};
		s.handlers.get("session_compact")(
			{ compactionEntry: c, fromExtension: true },
			end === "dispose" ? stale : ctx,
		);
		if (end !== "dispose") s.handlers.get(end)({}, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(notices.length, count, end);
		await s.strategy("hybrid");
	}
	// Replacement restores adaptive without an explicit strategy command.
	assert.equal(s.actions.strategy, "hybrid");
	s.handlers.get("session_start")({}, ctx);
	assert.equal(s.actions.strategy, "adaptive");
	before = requests.length;
	await s.compact(splitEvent);
	assert.equal(requests.length - before, 1);

	await maskingTests(s);
}

async function maskingTests(s: ReturnType<typeof session>): Promise<void> {
	const big = "x".repeat(22 * 1024);
	// The reported probe: 24 identical 22KB read results, sequential and parallel.
	const sequential: any[] = [user("read big.ts repeatedly")];
	for (let i = 0; i < 24; i++)
		sequential.push(call(`r${i}`, { path: "big.ts" }), result(`r${i}`, big));
	const parallel: any[] = [
		user("read big.ts in parallel"),
		{
			...call("x", {}),
			content: Array.from({ length: 24 }, (_, i) => ({
				type: "toolCall",
				id: `q${i}`,
				name: "read",
				arguments: { path: "big.ts" },
			})),
		},
		...Array.from({ length: 24 }, (_, i) => result(`q${i}`, big)),
	];

	// Native strategy never edits outgoing context.
	s.handlers.get("session_start")({}, ctx);
	assert.ok(s.context(sequential));
	await s.strategy("native");
	assert.equal(s.context(sequential), undefined);
	await s.strategy("hybrid");

	for (const messages of [sequential, parallel]) {
		const frozen = structuredClone(messages);
		const out = s.context(messages);
		assert.ok(out, "probe must be under pressure");
		assert.deepEqual(messages, frozen);
		assert.equal(out.messages.length, messages.length);
		const boundary = messages.length - DEFAULT_DUPLICATE_READ_OPTIONS.recentMessages;
		let masked = 0;
		let newestBeforeBoundary = -1;
		for (let i = 0; i < messages.length; i++) {
			const original = messages[i];
			const next = out.messages[i];
			if (next === original) {
				if (original.role === "toolResult" && i < boundary) newestBeforeBoundary = i;
				continue;
			}
			masked += 1;
			assert.ok(i < boundary);
			assert.equal(next.role, "toolResult");
			assert.equal(next.toolCallId, original.toolCallId);
			assert.equal(next.isError, false);
			assert.deepEqual(next.content, [{ type: "text", text: OMITTED_READ_PLACEHOLDER }]);
		}
		assert.ok(masked >= 5, `masked ${masked}`);
		assert.ok(newestBeforeBoundary >= 0);
		assert.ok(
			out.messages.slice(boundary).every((m: unknown, i: number) => m === messages[boundary + i]),
		);
		// Repeated calls and one extra message within the batch give the same prefix.
		assert.deepEqual(s.context(messages), out);
		const grown = s.context([...messages, user("next")]);
		assert.deepEqual(
			grown.messages.slice(0, messages.length - 8),
			out.messages.slice(0, messages.length - 8),
		);
	}

	// A real session projection is unchanged and gains no context edits.
	const manager = SessionManager.inMemory("/tmp/foreman-mask");
	for (const message of sequential) manager.appendMessage(message);
	const projected = manager.buildSessionProjection().messages;
	const entries = manager.getEntries().length;
	assert.ok(s.context(projected));
	assert.deepEqual(manager.buildSessionProjection().messages, projected);
	assert.equal(manager.getEntries().length, entries);
	assert.ok(manager.getEntries().every((entry) => entry.type !== "context_edit"));

	// No-op cases: below pressure, small, errors, other ranges, changed text, images, other tools.
	const pair = (id: string, args: object, res: object) => [call(id, args as any), res];
	const tail = Array.from({ length: 8 }, (_, i) => user(`tail ${i}`));
	const pad = [user("pad 1"), user("pad 2"), user("pad 3")];
	// 16 messages: the boundary covers both reads, the last 8 stay recent.
	const twice = (first: any[], second: any[]) => [
		user("start"),
		...first,
		...second,
		...pad,
		...tail,
	];
	const medium = "y".repeat(22 * 1024);
	const ambiguous = {
		...result("a", big),
		content: [
			{ type: "text", text: big.slice(0, 10) },
			{ type: "text", text: big.slice(10) },
		],
	};
	const cases: Record<string, any[]> = {
		"ambiguous blocks": twice(
			pair("a", { path: "big.ts" }, ambiguous),
			pair("b", { path: "big.ts" }, result("b", big)),
		),
		"below pressure": twice(
			pair("a", { path: "m.ts" }, result("a", medium)),
			pair("b", { path: "m.ts" }, result("b", medium)),
		),
		small: [
			user("s"),
			...Array.from({ length: 40 }, (_, i) =>
				pair(`s${i}`, { path: "s.ts" }, result(`s${i}`, "small")),
			).flat(),
			...tail,
		],
		error: twice(
			pair("e1", { path: "big.ts" }, result("e1", big, { isError: true })),
			pair("e2", { path: "big.ts" }, result("e2", big)),
		),
		range: twice(
			pair("o1", { path: "big.ts", offset: 1 }, result("o1", big)),
			pair("o2", { path: "big.ts", offset: 2 }, result("o2", big)),
		),
		changed: twice(
			pair("c1", { path: "big.ts" }, result("c1", big)),
			pair("c2", { path: "big.ts" }, result("c2", `${big}!`)),
		),
		image: twice(
			pair(
				"i1",
				{ path: "big.ts" },
				{ ...result("i1", big), content: [{ type: "image", data: "", mimeType: "image/png" }] },
			),
			pair("i2", { path: "big.ts" }, result("i2", big)),
		),
		"other tool": twice(
			[call("t1", { path: "big.ts" }, "grep"), { ...result("t1", big), toolName: "grep" }],
			[call("t2", { path: "big.ts" }, "grep"), { ...result("t2", big), toolName: "grep" }],
		),
	};
	for (const [name, messages] of Object.entries(cases)) {
		const frozen = structuredClone(messages);
		assert.equal(s.context(messages), undefined, name);
		// Exercise each guard independently of the aggregate savings threshold.
		const candidate = maskDuplicateReads(messages, {
			...DEFAULT_DUPLICATE_READ_OPTIONS,
			pressureChars: 0,
		});
		assert.equal(candidate?.masked ?? 0, name === "below pressure" ? 1 : 0, name);
		assert.deepEqual(messages, frozen, name);
	}
	// Pressure is only the deterministic saving: four masks of 25k fall short of 100k, five reach it.
	const copies = (n: number) => {
		const body = "z".repeat(25_000);
		const messages: any[] = [user("start")];
		for (let i = 0; i < n; i++)
			messages.push(...pair(`z${i}`, { path: "z.ts" }, result(`z${i}`, body)));
		while (messages.length % 8) messages.push(user("pad"));
		return [...messages, ...tail];
	};
	assert.equal(maskDuplicateReads(copies(5)), undefined);
	const reached = maskDuplicateReads(copies(6));
	assert.equal(reached?.masked, 5);
	assert.ok(reached!.savedChars >= DEFAULT_DUPLICATE_READ_OPTIONS.pressureChars);
}

function adaptivePureTests(): void {
	// Thresholds: 90% of the window, or Pi's trigger less 16k headroom, whichever is lower.
	assert.equal(checkpointThreshold(272_000, 16_384), 239_232);
	assert.equal(checkpointThreshold(200_000, 32_000), 151_616);
	assert.equal(checkpointThreshold(1_000_000, 16_384), 900_000);
	assert.ok(checkpointThreshold(32_000, 16_384) < 16_384);

	// Settings come from pi.getSettings() through Pi's SettingsManager, with model overrides.
	const merged = {
		compaction: {
			reserveTokens: 30_000,
			modelOverrides: { "openai-codex/gpt-6.2-sol": { reserveTokens: 50_000 } },
		},
	};
	assert.deepEqual(effectiveCompactionSettings(merged, sol), {
		enabled: true,
		reserveTokens: 50_000,
		keepRecentTokens: 20_000,
	});
	assert.equal(effectiveCompactionSettings(merged, fast).reserveTokens, 30_000);
	assert.deepEqual(effectiveCompactionSettings({}, undefined), defaults);

	const latestOnly = { ...defaults, keepRecentTokens: 0 };
	const open = SessionManager.inMemory("/tmp/foreman-adaptive");
	assert.equal(planCheckpoint(open.getBranch(), defaults), undefined);
	open.appendMessage(user("go") as any);
	open.appendMessage(say("ready") as any);
	assert.equal(planCheckpoint(open.getBranch(), latestOnly), undefined);
	open.appendMessage(user("next") as any);
	open.appendMessage(call("o1", { path: "a.ts" }) as any);
	assert.equal(planCheckpoint(open.getBranch(), latestOnly), undefined);
	open.appendMessage(result("o1", "done") as any);
	assert.ok(planCheckpoint(open.getBranch(), latestOnly));
	assert.equal(planCheckpoint(open.getBranch(), defaults), undefined);
	open.appendCompaction("S", null, 10);
	assert.equal(planCheckpoint(open.getBranch(), defaults), undefined);

	// Repeated compaction: the prior compaction physically lies inside the retained range.
	const m = SessionManager.inMemory("/tmp/foreman-adaptive");
	m.appendMessage(user("previously summarized") as any);
	const old = m.appendMessage(user("kept by previous") as any);
	m.appendMessage(call("w1", { path: "new.ts" }, "write") as any);
	m.appendMessage({ ...result("w1", "ok"), toolName: "write" } as any);
	m.appendMessage(say("x".repeat(85_000)) as any);
	const recent = [
		user("recent"),
		call("r1", { path: "recent.ts" }),
		result("r1", "ok"),
		say("done"),
	];
	const retained = recent.map((msg) => m.appendMessage(msg as any));
	m.appendCompaction(
		"PREVIOUS",
		old,
		50,
		{
			readFiles: ["old.ts"],
			modifiedFiles: ["mod.ts"],
			foremanCompaction: true,
		},
		true,
	);
	const latest = [user("latest"), say("answer")];
	const latestIds = latest.map((msg) => m.appendMessage(msg as any));
	const plan = planCheckpoint(m.getBranch(), defaults)!;
	assert.equal(plan.preparation.previousSummary, "PREVIOUS");
	assert.equal(plan.preparation.isSplitTurn, false);
	assert.deepEqual(plan.preparation.turnPrefixMessages, []);
	assert.equal(plan.preparation.firstKeptEntryId, retained[0]);
	assert.deepEqual(
		plan.preparation.messagesToSummarize.map((x) => x.role),
		["user", "assistant", "toolResult", "assistant"],
	);
	assert.equal((plan.preparation.messagesToSummarize[0] as any).content, "kept by previous");
	assert.deepEqual([...plan.preparation.fileOps.read], ["old.ts"]);
	assert.deepEqual([...plan.preparation.fileOps.edited], ["mod.ts"]);
	assert.deepEqual([...plan.preparation.fileOps.written], ["new.ts"]);
	assert.equal(
		planCheckpoint(m.getBranch(), latestOnly)!.preparation.firstKeptEntryId,
		latestIds[0],
	);
	assert.equal(checkpointTail(m.getBranch(), plan.boundary)?.tokens, plan.retainedTokens);
	const later = [user("later"), say("more")];
	for (const msg of later) m.appendMessage(msg as any);
	const found = checkpointTail(m.getBranch(), plan.boundary)!;
	assert.equal(found.firstKeptEntryId, retained[0]);
	assert.ok(found.tokens > plan.retainedTokens);
	m.appendCompaction("CP", found.firstKeptEntryId, 999);
	const projection = m.buildSessionProjection().messages;
	assert.equal(projection[0].role, "compactionSummary");
	assert.deepEqual(projection.slice(1), [...recent, ...latest, ...later]);
	assert.equal(checkpointTail(m.getBranch(), plan.boundary), undefined);

	const c = SessionManager.inMemory("/tmp/foreman-adaptive");
	const first = c.appendMessage(user("a") as any);
	const last = c.appendMessage(user("b") as any);
	c.appendMessage(say("x".repeat(85_000)) as any);
	const cPlan = planCheckpoint(c.getBranch(), defaults)!;
	assert.equal(cPlan.preparation.firstKeptEntryId, last);
	assert.ok(cPlan.retainedTokens > defaults.keepRecentTokens);
	assert.equal(checkpointTail(c.getBranch().slice(1), cPlan.boundary), undefined);
	assert.equal(checkpointTail([...c.getBranch()].reverse(), cPlan.boundary), undefined);
	const tailMsg = c.appendMessage(user("c") as any);
	c.appendContextEdit(tailMsg, null);
	assert.equal(checkpointTail(c.getBranch(), cPlan.boundary)?.tokens, cPlan.retainedTokens);
	c.appendContextEdit(first, null);
	assert.equal(checkpointTail(c.getBranch(), cPlan.boundary), undefined);
	m.appendMessage(user("new boundary") as any);
	const edited = planCheckpoint(m.getBranch(), latestOnly)!;
	m.appendContextEdit(edited.boundary.firstKeptEntryId, null);
	assert.equal(checkpointTail(m.getBranch(), edited.boundary), undefined);
}

async function adaptiveTests(): Promise<void> {
	adaptivePureTests();
	rmSync(file, { force: true });
	store.write({ provider: "openai-codex", id: "gpt-6.2-sol", thinkingLevel: "low", speed: "fast" });
	const big = { ...sol, contextWindow: 272_000, maxTokens: 128_000 };
	const calls: any[] = [];
	let gate: Promise<void> | undefined;
	let reply: any = {
		stopReason: "stop",
		content: [{ type: "text", text: "CHECKPOINT SUMMARY" }],
		usage: { input: 900, output: 90, cost: { total: 0.01 } },
	};
	const smallBudget = { ...defaults, keepRecentTokens: 0 };
	let settings = { ...defaults };
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage(user("start the task") as any);
	manager.appendMessage(say("working".repeat(12_000)) as any);
	const recent = [user("current task"), say("current answer")];
	const recentIds = recent.map((msg) => manager.appendMessage(msg as any));
	const actx: any = {
		...ctx,
		model: big,
		cwd: "/tmp/foreman-adaptive",
		scopedModels: [{ model: big }],
		sessionManager: manager,
		usage: { tokens: 250_000, contextWindow: 272_000, percent: 92 },
		idle: true,
		pendingMessages: false,
		isIdle() {
			return this.idle;
		},
		hasPendingMessages() {
			return this.pendingMessages;
		},
		getContextUsage() {
			return this.usage;
		},
		isProjectTrusted: () => true,
		modelRegistry: {
			getAvailable: () => [big],
			streamSimple(model: unknown, context: unknown, options: any) {
				const wait = gate;
				calls.push({ model, context, options });
				const answer = reply;
				return { result: async () => (await wait, answer) };
			},
		},
	};
	const handlers = new Map<string, any>();
	let busy = false;
	const idleSetting = idleCompactionStore(join(dir, "idle.json"));
	const actions = registerCompactionModel(
		{
			getThinkingLevel: () => "off",
			events: {
				emit: (_: string, cb: any) => {
					if (typeof cb === "function") cb({ busy });
				},
				on: () => () => {},
			},
			registerEntryRenderer: (kind: string, render: unknown) => handlers.set(kind, render),
			appendEntry: (kind: string, data?: unknown) => manager.appendCustomEntry(kind, data),
			// Pi's merged settings; nothing is read from disk.
			getSettings: () => ({ compaction: { ...settings } }),
			registerCommand: (name: string, command: unknown) => handlers.set(name, command),
			on: (name: string, handler: unknown) => handlers.set(name, handler),
		} as any,
		createModelPreferenceStore(file),
		createModelPreferenceStore(join(dir, "summary.json")),
		idleSetting,
	);
	const emit = (name: string, event: unknown = {}) => handlers.get(name)(event, actx);
	const strategy = actions.setStrategy;
	const idle = async (aborted = false) => {
		emit("agent_settled", { type: "agent_settled", aborted });
		await settle();
	};
	const before = (extra: Record<string, unknown> = {}) =>
		emit("session_before_compact", {
			reason: "threshold",
			willRetry: false,
			signal: new AbortController().signal,
			branchEntries: manager.getBranch(),
			preparation: {
				firstKeptEntryId: manager.getBranch().at(-1)!.id,
				messagesToSummarize: [user("native input")],
				turnPrefixMessages: [],
				isSplitTurn: false,
				tokensBefore: 123_456,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { ...settings },
			},
			...extra,
		});
	const finish = async (compaction: any) => {
		const id = manager.appendCompaction(
			compaction.summary,
			compaction.firstKeptEntryId,
			compaction.tokensBefore,
			compaction.details,
			true,
			compaction.usage,
		);
		emit("session_compact", { compactionEntry: manager.getEntry(id), fromExtension: true });
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	emit("session_start");

	// Native and hybrid never checkpoint.
	await strategy("native");
	await idle();
	await strategy("hybrid");
	await idle();
	assert.equal(calls.length, 0);

	// Reload clears the hybrid override and enables background work by default.
	emit("session_shutdown");
	emit("session_start");
	assert.equal(actions.strategy, "adaptive");
	// Skips: below threshold, busy, queued input, disabled, unavailable, impractically small.
	actx.usage = { tokens: 239_231, contextWindow: 272_000, percent: 88 };
	await idle();
	actx.usage = { tokens: 250_000, contextWindow: 272_000, percent: 92 };
	actx.idle = false;
	await idle();
	actx.idle = true;
	actx.pendingMessages = true;
	await idle();
	actx.pendingMessages = false;
	settings = { ...defaults, enabled: false };
	await idle();
	settings = { ...defaults };
	actx.scopedModels = [{ model: fast }];
	await idle();
	actx.scopedModels = [{ model: big }];
	actx.usage = { tokens: 31_000, contextWindow: 32_000, percent: 97 };
	await idle();
	actx.usage = { tokens: null, contextWindow: 272_000, percent: null };
	await idle();
	// Oversize: the input would not fit the compaction model.
	actx.usage = { tokens: 250_000, contextWindow: 272_000, percent: 92 };
	actx.scopedModels = [{ model: { ...big, contextWindow: 32_001 } }];
	await idle();
	actx.scopedModels = [{ model: big }];
	// An aborted run does not start one.
	await idle(true);
	assert.equal(calls.length, 0);

	// One checkpoint per cycle, in the background, with the configured model, level and speed.
	await idle();
	assert.equal(calls.length, 1);
	assert.equal(calls[0].model, big);
	assert.equal(calls[0].options.reasoning, "low");
	assert.ok(calls[0].options.onPayload);
	assert.ok(text(calls[0].context).includes(CHECKPOINT_INSTRUCTIONS));
	assert.ok(text(calls[0].context).includes("start the task"));
	await idle();
	assert.equal(calls.length, 1);

	// Immediate reuse preserves the latest exchange with the default retention target.
	const reused = (await before()).compaction;
	assert.equal(calls.length, 1);
	assert.equal(reused.firstKeptEntryId, recentIds[0]);
	assert.ok(!text(calls[0].context).includes("current task"));
	assert.equal(reused.tokensBefore, 123_456);
	assert.equal(reused.usage.input, 900);
	assert.equal(reused.details.foremanCheckpoint, true);
	assert.match(reused.summary, /CHECKPOINT SUMMARY/);
	const noticeCount = notices.length;
	await finish(reused);
	assert.equal(notices.length, noticeCount);
	const receipt = () => {
		const entry = manager.buildContextEntries().at(-1);
		assert.ok(entry?.type === "custom" && entry.customType === "foreman-compaction-receipt");
		return entry;
	};
	const reopened = SessionManager.open(manager.getSessionFile()!, dir);
	const saved = reopened.buildContextEntries().at(-1);
	assert.ok(saved?.type === "custom" && saved.customType === receipt().customType);
	assert.deepEqual(
		reopened.buildSessionProjection().messages,
		manager.buildSessionProjection().messages,
	);
	const render = (expanded: boolean, width: number) =>
		handlers
			.get(saved.customType)(saved, { expanded }, { fg: (_: string, text: string) => text })
			.render(width) as string[];
	initTheme("dark");
	actx.sessionManager = reopened;
	assert.match(
		render(false, 100).join("\n"),
		/adaptive · checkpoint reused[\s\S]*CHECKPOINT SUMMARY[\s\S]*123.5k/,
	);
	assert.doesNotMatch(render(true, 100).join("\n"), /CHECKPOINT SUMMARY/);
	assert.ok(render(false, 28).every((line) => visibleWidth(line) <= 28));
	assert.match(render(false, 100).join("\n"), /123.5k → ~\d+ tokens .*\$0.00 now/);
	assert.match(render(false, 100).join("\n"), /generated in \d+\.\ds · ~\$0.0100/);
	assert.match(
		render(true, 180).join("\n"),
		/checkpoint reused · 0 requests now · generated in \d+\.\ds with 1 request · 900 in/,
	);
	assert.ok(render(true, 28).every((line) => visibleWidth(line) <= 28));
	assert.ok(!JSON.stringify(saved).includes("CHECKPOINT SUMMARY"));
	actx.sessionManager = manager;
	assert.deepEqual(manager.buildSessionProjection().messages.slice(1), recent);

	// A tiny target lets subsequent short fixture turns exercise the latest-turn floor.
	settings = { ...smallBudget };
	// Next cycle rolls the prior retained turn into the summary and keeps later arrivals.
	const next = [user("next request"), say("on it")];
	const nextIds = next.map((msg) => manager.appendMessage(msg as any));
	await idle();
	assert.equal(calls.length, 2);
	assert.ok(text(calls[1].context).includes("CHECKPOINT SUMMARY"));
	const late = [user("late message")];
	manager.appendMessage(late[0] as any);
	assert.ok(text(calls[1].context).includes("current task"));
	assert.ok(!text(calls[1].context).includes("next request"));
	const withTail = (await before()).compaction;
	assert.equal(calls.length, 2);
	assert.equal(withTail.firstKeptEntryId, nextIds[0]);
	await finish(withTail);
	const projected = manager.buildSessionProjection().messages as any[];
	assert.equal(projected[0].role, "compactionSummary");
	assert.deepEqual(projected.slice(1), [...next, ...late]);

	// Foreground adaptive compaction with a custom focus also preserves the latest
	// whole turn when it exceeds the target, even if Pi would split it.
	settings = { ...defaults };
	const focused = [
		user("retained question"),
		call("large", { path: "retained.ts" }),
		result("large", "q".repeat(85_000)),
		say("retained answer"),
	];
	const focusIds = focused.map((msg) => manager.appendMessage(msg as any));
	const focusedResult = (
		await before({ reason: "manual", customInstructions: "Focus on deployment" })
	).compaction;
	assert.equal(focusedResult.firstKeptEntryId, focusIds[0]);
	assert.equal(focusedResult.tokensBefore, 123_456);
	assert.match(text(calls.at(-1).context), /Focus on deployment/);
	assert.doesNotMatch(text(calls.at(-1).context), /retained question|retained.ts|retained answer/);
	await finish(focusedResult);
	assert.deepEqual(manager.buildSessionProjection().messages.slice(1), focused);
	settings = { ...smallBudget };

	// Each invalidation falls back to one foreground request and never reuses the checkpoint.
	const invalidations: [string, () => unknown, Record<string, unknown>?][] = [
		["custom focus", () => undefined, { customInstructions: "Focus" }],
		["settings", () => (settings = { ...defaults, keepRecentTokens: 1 }), undefined],
		[
			"preference",
			() =>
				store.write({
					provider: "openai-codex",
					id: "gpt-6.2-sol",
					thinkingLevel: "low",
					speed: "standard",
				}),
			undefined,
		],
		["context edit", () => manager.appendContextEdit(manager.getBranch()[1].id, null), undefined],
	];
	for (const [name, change, extra] of invalidations) {
		manager.appendMessage(user(`cycle ${name}`) as any);
		await idle();
		const generated: number = calls.length;
		change();
		const out = await before(extra);
		assert.equal(calls.length, generated + 1, name);
		assert.equal(out.compaction.details.foremanCheckpoint, undefined, name);
		assert.notEqual(out.compaction.summary, "", name);
		await finish(out.compaction);
		settings = { ...smallBudget };
		store.write({
			provider: "openai-codex",
			id: "gpt-6.2-sol",
			thinkingLevel: "low",
			speed: "fast",
		});
	}

	// Re-saving the same preference or reselecting the same model keeps the checkpoint.
	manager.appendMessage(user("keep cycle") as any);
	await idle();
	let generated = calls.length;
	actions.save(actx, solFast);
	actions.setSummary(actx, null);
	emit("model_select", { type: "model_select", model: big, previousModel: big, source: "set" });
	await idle();
	assert.equal(calls.length, generated);
	const kept = await before();
	assert.equal(kept.compaction.details.foremanCheckpoint, true);
	assert.equal(calls.length, generated);
	// A later session_before_compact listener appends after the checkpoint hook returns.
	const racingMessage = user("arrived while applying checkpoint");
	manager.appendMessage(racingMessage as any);
	await finish(kept.compaction);
	assert.deepEqual(manager.buildSessionProjection().messages.slice(1), [
		user("keep cycle"),
		racingMessage,
	]);

	// Changed conversation model, compaction preference, scope or leaf: no reuse.
	const restore = () => {
		actx.model = big;
		actx.scopedModels = [{ model: big }];
		store.write({
			provider: "openai-codex",
			id: "gpt-6.2-sol",
			thinkingLevel: "low",
			speed: "fast",
		});
	};
	const stale: [string, () => unknown, () => Record<string, unknown> | undefined][] = [
		[
			"model_select",
			() =>
				emit("model_select", {
					type: "model_select",
					model: fast,
					previousModel: big,
					source: "set",
				}),
			() => undefined,
		],
		["conversation model", () => (actx.model = { ...big, id: "gpt-5.5" }), () => undefined],
		[
			"preference command",
			async () => {
				actions.save(actx, { ...solFast, thinkingLevel: "high" });
			},
			() => undefined,
		],
		[
			"stale leaf",
			() => undefined,
			() => {
				const entries = manager.getBranch();
				manager.appendMessage(user("arrived after Pi prepared") as any);
				return { branchEntries: entries };
			},
		],
	];
	for (const [name, change, extra] of stale) {
		manager.appendMessage(user(`stale ${name}`) as any);
		await idle();
		generated = calls.length;
		await change();
		const out = await before(extra());
		assert.equal(out.compaction.details.foremanCheckpoint, undefined, name);
		assert.equal(calls.length, generated + 1, name);
		await finish(out.compaction);
		restore();
	}
	// Out of scope at reuse: no reuse, and the unavailable hybrid path falls back to native.
	manager.appendMessage(user("scope") as any);
	await idle();
	generated = calls.length;
	actx.scopedModels = [{ model: fast }];
	assert.equal(await before(), undefined);
	assert.equal(calls.length, generated);
	emit("session_compact", { compactionEntry: {}, fromExtension: false });
	restore();

	// Lifecycle: strategy change, tree navigation, shutdown and replacement discard checkpoints.
	for (const [name, reset] of [
		["strategy", async () => (await strategy("hybrid"), await strategy("adaptive"))],
		["tree", async () => emit("session_tree", {})],
		[
			"shutdown",
			async () => (emit("session_shutdown", {}), emit("session_start"), await strategy("adaptive")),
		],
		["replace", async () => (emit("session_start"), await strategy("adaptive"))],
	] as const) {
		manager.appendMessage(user(`lifecycle ${name}`) as any);
		await idle();
		generated = calls.length;
		await reset();
		const out = await before();
		assert.equal(out.compaction.details.foremanCheckpoint, undefined, name);
		assert.equal(calls.length, generated + 1, name);
		await finish(out.compaction);
	}

	// In flight at compaction: never waits, aborts the checkpoint and ignores its late result.
	manager.appendMessage(user("slow") as any);
	let release!: () => void;
	gate = new Promise<void>((resolve) => (release = resolve));
	await idle();
	const slow = calls.at(-1);
	gate = undefined;
	const fallback = await before();
	assert.equal(slow.options.signal.aborted, true);
	assert.equal(fallback.compaction.details.foremanCheckpoint, undefined);
	release();
	await settle();
	await finish(fallback.compaction);
	assert.match(JSON.stringify(receipt().data), /checkpoint miss/);

	// A failed checkpoint is not retried this cycle; hybrid then native fallback still work.
	manager.appendMessage(user("fails") as any);
	reply = { ...reply, stopReason: "error", errorMessage: "boom" };
	await idle();
	const failedAt = calls.length;
	await idle();
	assert.equal(calls.length, failedAt);
	assert.equal(await before(), undefined);
	assert.equal(calls.length, failedAt + 1);
	emit("session_compact_failed", {});
	reply = { ...reply, stopReason: "stop" };

	// Oversize tail: reuse is refused when summary plus tail would cross the threshold again.
	emit("session_compact", { compactionEntry: {}, fromExtension: false });
	manager.appendMessage(user("oversize") as any);
	await idle();
	manager.appendMessage(result("big", "q".repeat(1_000_000)) as any);
	const oversize = await before();
	assert.equal(oversize.compaction.details.foremanCheckpoint, undefined);
	emit("session_compact_failed");
	const finishNative = () => {
		const id = manager.appendCompaction("Native", null, 10000);
		emit("session_compact", { compactionEntry: manager.getEntry(id), fromExtension: false });
		return JSON.stringify(receipt().data);
	};
	actx.scopedModels = [{ model: other }];
	assert.equal(await before(), undefined);
	assert.match(finishNative(), /native fallback.*cost unavailable.*Reason:/);
	actions.save(actx, null);
	assert.equal(await before(), undefined);
	assert.match(finishNative(), /"status":"native"/);

	// Exercise both timer phases with the real session projection, no network or wall-clock waits.
	restore();
	actx.mode = "tui";
	let draft = "";
	actx.ui = { ...ctx.ui, getEditorText: () => draft };
	type Request = { onComplete(): void; onError(): void };
	let request: Request | undefined;
	const pendingRequest = () => request;
	actx.compact = (options: Request) => {
		assert(!request);
		request = options;
	};
	const tick = async (seconds: number) => {
		mock.timers.tick(seconds * 1000);
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	const settled = () => emit("agent_settled", { aborted: false });
	const commit = async () => {
		assert.ok(request);
		actx.idle = false; // Pi marks itself busy before session_before_compact.
		const out = await before({ reason: "manual" });
		assert.equal(out.compaction.details.foremanCheckpoint, true);
		await finish(out.compaction);
		request.onComplete();
		request = undefined;
		actx.idle = true;
		const entry = receipt();
		const lines = handlers
			.get(entry.customType)(
				entry,
				{ expanded: false },
				{ fg: (_: string, value: string) => value },
			)
			.render(100);
		assert.match(lines.join(""), /Compacted while idle/);
		assert.doesNotMatch(lines.join(""), /CHECKPOINT SUMMARY/);
	};
	mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	try {
		manager.appendMessage(user("older idle task") as any);
		manager.appendMessage(user("idle test") as any);
		generated = calls.length;
		actx.usage.tokens = 99_999;
		settled();
		await tick(901);
		actx.usage.tokens = 100_000;
		actions.idle.write(false);
		settled();
		await tick(901);
		actions.idle.write(true);
		settled();
		await tick(239);
		assert.equal(calls.length, generated);
		await tick(1);
		assert.equal(calls.length, ++generated);
		emit("input");
		await tick(901);
		assert.equal(pendingRequest(), undefined);
		const tail = user("new request");
		manager.appendMessage(tail as any);
		settled();
		await tick(240);
		await tick(659);
		assert.equal(pendingRequest(), undefined);
		await tick(1);
		await commit();
		assert.equal(calls.length, generated);
		assert.deepEqual(manager.buildSessionProjection().messages.slice(1), [user("idle test"), tail]);
		await tick(1000);
		assert.equal(pendingRequest(), undefined);

		// Known lifetime starts with the provider request, not settlement. Only a recorded warm extends it.
		actx.model = { ...big, promptCache: { short: 300, long: 300 } };
		const warm = [user("warm"), say("complete idle response")];
		for (const msg of warm) manager.appendMessage(msg as any);
		emit("before_provider_request");
		await tick(30);
		settled();
		await tick(240);
		manager.appendUsage("cache_warm", big.provider, big.id, reply.usage);
		await tick(30);
		assert.equal(pendingRequest(), undefined);
		await tick(269);
		assert.equal(pendingRequest(), undefined);
		await tick(1);
		await commit();
		assert.deepEqual(manager.buildSessionProjection().messages.slice(1), warm);
		assert.equal(calls.length, ++generated);

		manager.appendMessage(user("return during generation") as any);
		gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		emit("before_provider_request");
		settled();
		await tick(240);
		emit("agent_start");
		gate = undefined;
		release();
		await tick(61);
		assert.equal(pendingRequest(), undefined);
		assert.equal(calls.length, ++generated);
		const natural = await before();
		assert.equal(natural.compaction.details.foremanCheckpoint, true);
		await finish(natural.compaction);
		assert.equal(calls.length, generated);

		manager.appendMessage(user("blocked") as any);
		for (const block of [
			() => {
				busy = true;
			},
			() => {
				draft = "typing";
			},
			() => {
				actx.pendingMessages = true;
			},
			() => {
				actions.idle.write(false);
			},
			() => {
				emit("session_tree");
			},
		]) {
			settled();
			block();
			await tick(901);
			assert.equal(pendingRequest(), undefined);
			assert.equal(calls.length, generated);
			busy = false;
			draft = "";
			actx.pendingMessages = false;
			actions.idle.write(true);
		}
		emit("before_provider_request");
		await tick(60);
		settled();
		await tick(240);
		assert.ok(request);
		// Input between ctx.compact() and its hook must cancel, not trigger a foreground request.
		emit("input");
		assert.deepEqual(await before({ reason: "manual" }), { cancel: true });
		request.onError();
		request = undefined;
		assert.equal(calls.length, ++generated);

		// A 100k+ tail needs a new checkpoint. A failed replacement preserves the old one for natural reuse.
		const bigTail = user("x".repeat(410_000));
		manager.appendMessage(bigTail as any);
		manager.appendMessage(user("small latest") as any);
		reply = { ...reply, stopReason: "error", errorMessage: "failure" };
		settled();
		await tick(240);
		assert.equal(calls.length, ++generated);
		assert.equal(pendingRequest(), undefined);
		const previous = await before();
		assert.equal(previous.compaction.details.foremanCheckpoint, true);
		await finish(previous.compaction);
		assert.deepEqual(manager.buildSessionProjection().messages.slice(1), [
			user("blocked"),
			bigTail,
			user("small latest"),
		]);
		assert.equal(calls.length, generated);
	} finally {
		emit("session_shutdown");
		mock.timers.reset();
	}
}
