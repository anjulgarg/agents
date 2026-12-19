import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCompactionModel } from "../lib/compaction-model.ts";
import { createModelPreferenceStore } from "../model-preference.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-compaction-"));
const file = join(dir, "compaction-model.json");
const store = createModelPreferenceStore(file);
const fast = { provider: "openai-codex", id: "gpt-5.5", name: "Demo Codex", reasoning: true };
const sol = { ...fast, id: "gpt-6.2-sol", name: "Sol" };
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
	registerCompactionModel(
		{
			getThinkingLevel: () => "off",
			registerCommand: (name: string, command: unknown) => handlers.set(name, command),
			on: (name: string, handler: unknown) => handlers.set(name, handler),
		} as any,
		createModelPreferenceStore(file),
	);
	handlers.get("session_start")({}, ctx);
	const cmd = handlers.get("compaction-model");
	return {
		submit: (args: string) => cmd.handler(args, ctx),
		labels: (prefix: string) =>
			cmd.getArgumentCompletions(prefix)?.map((item: any) => item.label) ?? [],
		finish: async (entry?: unknown) => {
			handlers.get("session_compact")(
				{ compactionEntry: entry ?? {}, fromExtension: !!entry },
				ctx,
			);
			await new Promise<void>((resolve) => setImmediate(resolve));
		},
		fail: () => handlers.get("session_compact_failed")({}, ctx),
		compact: (event: unknown) => handlers.get("session_before_compact")(event, ctx),
	};
}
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
	const { submit, labels, compact, finish, fail } = session();
	assert.equal(await compact(event), undefined);
	assert.deepEqual(labels(""), ["openai-codex/gpt-5.5", "openai-codex/gpt-6.2-sol", "clear"]);
	assert.deepEqual(labels("demo"), ["openai-codex/gpt-5.5"]);
	assert.deepEqual(labels("openai-codex/gpt-5.5 lo"), ["low"]);
	assert.deepEqual(labels("openai-codex/gpt-5.5 low "), ["standard", "fast"]);
	assert.deepEqual(labels("openai-codex/gpt-6.2-sol low "), ["standard", "fast"]);
	for (const args of [
		"other/gpt-5.5 off",
		"openai-codex/gpt-5.5 max",
		"openai-codex/gpt-5.5 low fast extra",
		"openai-codex/gpt-5.5 low unknown",
	]) {
		await submit(args);
		assert.equal(store.read().status, "missing");
	}
	await submit("openai-codex/gpt-6.2-sol low fast");
	const child = session();
	await child.submit("");
	assert.match(notices.at(-1)!, /gpt-6.2-sol low fast/);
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
	await submit("openai-codex/gpt-6.2-sol high");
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
	assert.deepEqual(labels("other/gpt-5.5 "), ["off"]);
	assert.deepEqual(labels("other/gpt-5.5 off "), ["standard"]);
	const before = store.read();
	await submit("other/gpt-5.5 off fast");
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
	await submit("clear");
	assert.deepEqual(store.read(), { status: "configured", model: null });
	assert.equal(await child.compact({ ...event, signal: new AbortController().signal }), undefined);
	writeFileSync(file, '{"version":2}');
	await submit("clear");
	assert.equal(readFileSync(file, "utf8"), '{"version":2}');
} finally {
	rmSync(dir, { recursive: true, force: true });
}
