import { join } from "node:path";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import {
	compact,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
	createModelPreferenceStore,
	formatModelPreference,
	modelPreferenceCompletions,
	parseModelPreferenceCommand,
	type ModelPreferenceState,
	type ModelPreferenceStore,
} from "../model-preference.ts";
import { FAST_CREDIT_WARNING, priorityPayload } from "./codex-fast.ts";

const usage =
	"Usage: /compaction-model provider/model thinking [standard|fast] or /compaction-model clear";

function catalog(ctx: ExtensionContext): Model<Api>[] {
	const scoped = ctx.scopedModels;
	const models = scoped.length
		? scoped.map(({ model }) => model)
		: ctx.modelRegistry.getAvailable();
	// Virtual models require session routing and cannot stream through the registry directly.
	return models.filter((model) => model.api !== "pi-virtual");
}

function describe(state: ModelPreferenceState): string {
	return `${formatModelPreference(state, state.thinkingLevel)} ${state.speed ?? "standard"}`;
}

function resolve(models: Model<Api>[], state: ModelPreferenceState) {
	const model = models.find((m) => m.provider === state.provider && m.id === state.id);
	if (!model || !getSupportedThinkingLevels(model).includes(state.thinkingLevel)) return;
	if (state.speed === "fast" && model.provider !== "openai-codex") return;
	return model;
}

function completions(
	models: Model<Api>[],
	args: string,
	current?: ModelPreferenceState,
): AutocompleteItem[] | null {
	const prefix = args.trimStart();
	const [ref, level, speed, extra] = prefix.split(/\s+/);
	if (extra !== undefined) return null;
	if (level === undefined) {
		const query = ref.toLowerCase();
		const matches = models.filter((m) =>
			`${m.provider}/${m.id} ${m.name}`.toLowerCase().includes(query),
		);
		const items = modelPreferenceCompletions(matches, "", current) ?? [];
		return items.flatMap((item) =>
			item.value === "clear"
				? "clear".startsWith(query)
					? [item]
					: []
				: [{ ...item, value: `${item.value} ` }],
		);
	}
	const model = models.find((m) => `${m.provider}/${m.id}` === ref);
	if (!model) return null;
	if (speed === undefined) {
		const levels = modelPreferenceCompletions([model], prefix, current);
		return model.provider === "openai-codex" && levels
			? levels.map((item) => ({ ...item, value: `${item.value} ` }))
			: levels;
	}
	if (!getSupportedThinkingLevels(model).some((l) => l === level)) return null;
	const speeds = model.provider === "openai-codex" ? ["standard", "fast"] : ["standard"];
	return speeds
		.filter((s) => s.startsWith(speed.toLowerCase()))
		.map((s) => ({
			label: s,
			value: `${ref} ${level} ${s}`,
			description: s === "fast" ? FAST_CREDIT_WARNING : undefined,
		}));
}

// Pi skips file lists from hook-generated summaries. Carry only our own native-format details.
function preparationWithHistory({ preparation, branchEntries }: SessionBeforeCompactEvent) {
	const previous = branchEntries.findLast((entry) => entry.type === "compaction");
	if (!previous?.fromHook || previous.summary !== preparation.previousSummary) return preparation;
	const details = previous.details as
		{ foremanCompaction?: boolean; readFiles?: unknown; modifiedFiles?: unknown } | undefined;
	if (
		!details?.foremanCompaction ||
		!Array.isArray(details.readFiles) ||
		!Array.isArray(details.modifiedFiles)
	)
		return preparation;
	const { read, edited, written } = preparation.fileOps;
	return {
		...preparation,
		fileOps: {
			read: new Set([...read, ...details.readFiles.filter((f) => typeof f === "string")]),
			edited: new Set([...edited, ...details.modifiedFiles.filter((f) => typeof f === "string")]),
			written,
		},
	};
}

export function registerCompactionModel(
	pi: ExtensionAPI,
	store: ModelPreferenceStore = createModelPreferenceStore(
		join(getAgentDir(), "state", "compaction-model.json"),
	),
): void {
	let session: ExtensionContext | undefined;
	pi.on("session_start", (_, ctx) => {
		session = ctx;
	});
	pi.registerCommand("compaction-model", {
		description: "Show or set the global compaction model, thinking level and speed",
		getArgumentCompletions: (prefix) => {
			if (!session) return null;
			const state = store.read();
			return completions(
				catalog(session),
				prefix,
				state.status === "configured" ? (state.model ?? undefined) : undefined,
			);
		},
		handler: async (args, ctx) => {
			const state = store.read();
			if (state.status === "invalid") {
				ctx.ui.notify(
					"Cannot read compaction-model.json. Preserving it and using native compaction.",
					"warning",
				);
				return;
			}
			if (!args.trim()) {
				const current = state.status === "configured" && state.model;
				ctx.ui.notify(
					current
						? `Compaction model: ${describe(current)}${resolve(catalog(ctx), current) ? "" : " (unavailable, using native compaction)"}`
						: "Compaction: native (active conversation model).",
					"info",
				);
				return;
			}
			let next: ModelPreferenceState | null = null;
			if (args.trim() !== "clear") {
				const [ref, level, speed = "standard", extra] = args.trim().split(/\s+/);
				const parsed = parseModelPreferenceCommand(`${ref} ${level}`);
				if (
					!parsed ||
					!("thinkingLevel" in parsed) ||
					!parsed.thinkingLevel ||
					extra ||
					(speed !== "standard" && speed !== "fast")
				) {
					ctx.ui.notify(usage, "error");
					return;
				}
				next = { ...parsed, thinkingLevel: parsed.thinkingLevel, speed };
				if (!resolve(catalog(ctx), next)) {
					ctx.ui.notify(
						"Model outside scope or unsupported thinking level or speed. Choose from autocomplete.",
						"error",
					);
					return;
				}
			}
			try {
				store.write(next);
			} catch {
				ctx.ui.notify("Could not save the compaction preference.", "error");
				return;
			}
			const fast = next?.speed === "fast";
			ctx.ui.notify(
				next
					? `Global compaction model: ${describe(next)}.${fast ? ` ${FAST_CREDIT_WARNING}` : ""}`
					: "Compaction model cleared globally. Using native compaction.",
				fast ? "warning" : "info",
			);
		},
	});

	let pending: { started: number; preference: ModelPreferenceState; fallback?: string } | undefined;
	pi.on("session_compact_failed", () => {
		pending = undefined;
	});
	pi.on("session_compact", (event, ctx) => {
		const attempt = pending;
		pending = undefined;
		if (!attempt) return;
		const details = event.compactionEntry.details as { foremanCompaction?: boolean } | undefined;
		const elapsed = ((performance.now() - attempt.started) / 1000).toFixed(1);
		let route: string;
		if (event.fromExtension && details?.foremanCompaction) {
			const speed = attempt.preference.speed === "fast" ? "fast requested" : "standard";
			route = `${formatModelPreference(attempt.preference, attempt.preference.thinkingLevel)} · ${speed} · no fallback`;
		} else if (!event.fromExtension && attempt.fallback) {
			route = `native fallback: ${attempt.fallback} · configured: ${describe(attempt.preference)}`;
		} else return;
		// Pi rebuilds the chat on compaction_end, immediately after this hook returns.
		setImmediate(() => ctx.ui.notify(`Compacted in ${elapsed}s · ${route}`, "info"));
	});

	pi.on("session_before_compact", async (event, ctx) => {
		pending = undefined;
		if (event.signal.aborted) return { cancel: true };
		const state = store.read();
		if (state.status !== "configured" || !state.model) return;
		const preference = state.model;
		pending = { started: performance.now(), preference };
		try {
			const model = resolve(catalog(ctx), preference);
			if (!model) throw new Error("Unavailable compaction preference");
			// Use the registry for authentication, not the conversation's fast-mode hook.
			const result = await compact(
				preparationWithHistory(event),
				model,
				undefined,
				undefined,
				event.customInstructions,
				event.signal,
				preference.thinkingLevel,
				(target, context, options) =>
					ctx.modelRegistry.streamSimple(target, context, {
						...options,
						onPayload: preference.speed === "fast" ? priorityPayload : undefined,
					}),
			);
			if (event.signal.aborted) return { cancel: true };
			if (!result.summary.trim() || /^\s*<(read|modified)-files>/.test(result.summary))
				throw new Error("Empty summary");
			return {
				compaction: {
					...result,
					details: {
						...(typeof result.details === "object" ? result.details : {}),
						foremanCompaction: true,
					},
				},
			};
		} catch {
			if (event.signal.aborted) return { cancel: true };
			pending.fallback =
				ctx.model && ctx.model.api !== "pi-virtual"
					? formatModelPreference(ctx.model, pi.getThinkingLevel())
					: "Pi-routed model";
			ctx.ui.notify(
				"Configured compaction unavailable or failed. Using native compaction.",
				"warning",
			);
		}
	});
}
