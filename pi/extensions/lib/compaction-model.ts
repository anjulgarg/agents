import { join } from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
	getSupportedThinkingLevels,
	type Api,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai";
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
import {
	CHECKPOINT_INSTRUCTIONS,
	MIN_CHECKPOINT_THRESHOLD,
	checkpointTail,
	checkpointThreshold,
	effectiveCompactionSettings,
	planCheckpoint,
	sameSettings,
	type CompactionSettings,
} from "./adaptive-compaction.ts";
import { appendCompactionReceipt, registerCompactionReceipt } from "./compaction-receipt.ts";
import { bindOutputSummaries, summaryTarget } from "./output-summary.ts";
import { FAST_CREDIT_WARNING, priorityPayload } from "./codex-fast.ts";
import {
	addUsage,
	COMPACTION_TELEMETRY_EVENT,
	emptyUsage,
	type CompactionTelemetry,
} from "./context-diagnostics.ts";
import {
	describeUsage,
	hybridInstructions,
	hybridPreparation,
	maskDuplicateReads,
	reportedServiceTier,
	type CompactionStrategy,
} from "./hybrid-compaction.ts";

const usage =
	"Usage: /compaction-model provider/model thinking [standard|fast] or /compaction-model clear";
const strategyUsage = "Usage: /compaction-strategy [native|hybrid|adaptive]";
type Strategy = CompactionStrategy | "adaptive";
const DEFAULT_STRATEGY: Strategy = "adaptive";
const STRATEGIES: readonly Strategy[] = ["native", "hybrid", "adaptive"];
const STRATEGY_DESCRIPTIONS: Record<Strategy, string> = {
	native: "Configured compaction model path, unchanged",
	hybrid: "One-request summaries and request-only duplicate read masking",
	adaptive: "Hybrid plus an idle checkpoint near the compaction threshold",
};

function modelKey(model: { provider: string; id: string } | undefined): string {
	return model ? `${model.provider}/${model.id}` : "";
}

function samePreference(a: ModelPreferenceState, b: ModelPreferenceState): boolean {
	return (
		a.provider === b.provider &&
		a.id === b.id &&
		a.thinkingLevel === b.thinkingLevel &&
		(a.speed ?? "standard") === (b.speed ?? "standard")
	);
}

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

async function editPreference(
	ctx: ExtensionContext,
	current: ModelPreferenceState | null,
): Promise<ModelPreferenceState | null | undefined> {
	const models = catalog(ctx);
	const target = current && resolve(models, current);
	const enabled = !!target && current?.toolSummaryTarget === summaryTarget(target);
	const modelRow = `Model: ${current ? modelKey(current) : "Native"}`;
	const thinkingRow = `Thinking: ${current?.thinkingLevel}`;
	const speedRow = `Speed: ${current?.speed ?? "standard"}`;
	const summaryRow = `Tool output summaries: ${enabled ? "On" : "Off"}`;
	const rows = [modelRow];
	if (target) rows.push(thinkingRow);
	if (target?.provider === "openai-codex") rows.push(speedRow);
	if (target || current?.toolSummaryTarget) rows.push(summaryRow);
	if (current) rows.push("Clear model");
	const choice = await ctx.ui.select("Compaction settings", rows);
	if (!choice) return;
	if (choice === "Clear model") return null;
	if (choice === summaryRow && current)
		return {
			...current,
			toolSummaryTarget: enabled || !target ? undefined : summaryTarget(target),
		};
	let model = target;
	if (choice === modelRow) {
		const ref = await ctx.ui.select("Compaction model", models.map(modelKey).sort());
		model = models.find((m) => modelKey(m) === ref);
	}
	if (!model) return;
	const level =
		choice === speedRow
			? current?.thinkingLevel
			: await ctx.ui.select("Thinking", getSupportedThinkingLevels(model));
	const thinkingLevel = getSupportedThinkingLevels(model).find((l) => l === level);
	if (!thinkingLevel) return;
	const speed =
		choice === thinkingRow
			? (current?.speed ?? "standard")
			: model.provider === "openai-codex"
				? await ctx.ui.select("Speed", ["standard", "fast"])
				: "standard";
	if (speed !== "standard" && speed !== "fast") return;
	return {
		provider: model.provider,
		id: model.id,
		thinkingLevel,
		speed,
		toolSummaryTarget: current?.toolSummaryTarget ? summaryTarget(model) : undefined,
	};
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
	registerCompactionReceipt(pi);
	let session: ExtensionContext | undefined;
	let stopSummaries: (() => void) | undefined;
	function summaryModel(ctx: ExtensionContext) {
		try {
			const state = store.read();
			if (state.status !== "configured" || !state.model?.toolSummaryTarget) return;
			const model = resolve(catalog(ctx), state.model);
			return model && summaryTarget(model) === state.model.toolSummaryTarget ? model : undefined;
		} catch {
			return;
		}
	}
	function bindSummaries(ctx: ExtensionContext) {
		stopSummaries?.();
		// Capture the session counters so a late result cannot charge a replacement session.
		const stats = telemetry.summaries;
		stopSummaries = bindOutputSummaries(
			pi,
			() => summaryModel(ctx),
			(used, usage) => {
				stats.attempts++;
				if (used) stats.used++;
				if (addUsage(stats.usage, usage) && usage && usage.cost?.total > 0) stats.priced++;
			},
		);
	}

	// Strategy overrides last for one session. A new generation drops deferred
	// notices, pending state and any checkpoint.
	let strategy: Strategy = DEFAULT_STRATEGY;
	let generation = 0;

	// Adaptive keeps at most one checkpoint, in memory, attempted once per compaction cycle.
	// It keeps only what reuse needs; the summarized messages stay with the request alone.
	interface Checkpoint {
		generation: number;
		prefixIds: readonly string[];
		/** Conversation model when planned: Pi's settings and window depend on it. */
		conversationModel: string;
		settings: CompactionSettings;
		preference: ModelPreferenceState;
		controller: AbortController;
		tiers: string[];
		elapsedMs?: number;
		result?: { summary: string; details: unknown; usage?: Usage };
	}
	let checkpoint: Checkpoint | undefined;
	let cycleAttempted = false;
	// Read-only, session-local counters for /context. Never persisted or sent anywhere.
	const newTelemetry = () => ({
		started: 0,
		failed: 0,
		hits: 0,
		misses: 0,
		discarded: 0,
		unused: emptyUsage(),
		summaries: { attempts: 0, used: 0, priced: 0, usage: emptyUsage() },
	});
	let telemetry = newTelemetry();
	/** A reused checkpoint offered to Pi, awaiting session_compact or its failure. */
	let proposed: { usage: unknown } | undefined;
	const retireUnused = (dropped: Checkpoint | undefined) => {
		if (!dropped) return;
		telemetry.discarded += 1;
		addUsage(telemetry.unused, dropped.result?.usage);
	};
	const discardCheckpoint = (newCycle: boolean, record = true) => {
		if (record) retireUnused(checkpoint);
		checkpoint?.controller.abort();
		checkpoint = undefined;
		if (newCycle) cycleAttempted = false;
	};
	let stopTelemetry: (() => void) | undefined;
	const answerTelemetry = (data: unknown) => {
		const snapshot: CompactionTelemetry = {
			strategy,
			checkpoint: checkpoint ? (checkpoint.result ? "ready" : "generating") : "none",
			checkpointsStarted: telemetry.started,
			checkpointsFailed: telemetry.failed,
			hits: telemetry.hits,
			misses: telemetry.misses,
			discarded: telemetry.discarded,
			unusedCheckpointUsage: { ...telemetry.unused },
			toolSummaries: {
				...telemetry.summaries,
				usage: { ...telemetry.summaries.usage },
				available: !!session && !!summaryModel(session),
			},
		};
		(data as { telemetry?: CompactionTelemetry }).telemetry = snapshot;
	};

	pi.on("session_start", (_, ctx) => {
		generation += 1;
		session = ctx;
		strategy = DEFAULT_STRATEGY;
		pending = undefined;
		discardCheckpoint(true, false);
		telemetry = newTelemetry();
		bindSummaries(ctx);
		proposed = undefined;
		stopTelemetry?.();
		stopTelemetry = pi.events?.on(COMPACTION_TELEMETRY_EVENT, answerTelemetry);
	});
	pi.on("session_shutdown", () => {
		generation += 1;
		session = undefined;
		stopSummaries?.();
		stopSummaries = undefined;
		strategy = DEFAULT_STRATEGY;
		pending = undefined;
		discardCheckpoint(true);
		stopTelemetry?.();
		stopTelemetry = undefined;
	});
	pi.on("session_tree", (_, ctx) => {
		discardCheckpoint(true);
		bindSummaries(ctx);
	});
	pi.on("model_select", (event) => {
		if (modelKey(event.model) !== modelKey(event.previousModel)) discardCheckpoint(true);
	});
	// A disposed session invalidates ctx without session_shutdown, so stale access must not throw.
	const notifyLater = (ctx: ExtensionContext, text: string, kind: "info" | "warning") => {
		const current = generation;
		setImmediate(() => {
			if (current !== generation) return;
			try {
				ctx.ui.notify(text, kind);
			} catch {
				// The session ended before the notice could be shown.
			}
		});
	};
	pi.registerCommand("compaction-strategy", {
		description:
			"Show or set this session's compaction strategy: native, hybrid or adaptive (experimental)",
		getArgumentCompletions: (prefix) => {
			const query = prefix.trim().toLowerCase();
			const items = STRATEGIES.filter((value) => value.startsWith(query)).map((value) => ({
				label: value === strategy ? `${value} (current)` : value,
				value,
				description: STRATEGY_DESCRIPTIONS[value],
			}));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const value = args.trim().toLowerCase();
			const next = STRATEGIES.find((item) => item === value);
			if (value && !next) {
				ctx.ui.notify(strategyUsage, "error");
				return;
			}
			if (next && next !== strategy) {
				strategy = next;
				discardCheckpoint(true);
			}
			const state = store.read();
			const model = state.status === "configured" && state.model;
			const note =
				strategy !== "native"
					? model
						? " One-request summaries use the /compaction-model preference."
						: " Summaries stay native until /compaction-model is set."
					: "";
			const cost =
				strategy === "adaptive" ? " Background requests can use credits even if discarded." : "";
			ctx.ui.notify(`Compaction strategy: ${strategy} for this session.${note}${cost}`, "info");
		},
	});
	pi.on("context", (event) => {
		if (strategy === "native") return;
		const masked = maskDuplicateReads(event.messages);
		return masked ? { messages: masked.messages } : undefined;
	});
	pi.registerCommand("compaction-model", {
		description: "Configure the compaction model, thinking, speed and tool output summaries",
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
			const previous = state.status === "configured" ? state.model : null;
			let next: ModelPreferenceState | null = null;
			if (!args.trim()) {
				if (!ctx.hasUI) {
					ctx.ui.notify(
						previous
							? `Compaction model: ${describe(previous)}${resolve(catalog(ctx), previous) ? "" : " (unavailable, using native compaction)"}`
							: "Compaction: native (active conversation model).",
						"info",
					);
					return;
				}
				const selected = await editPreference(ctx, previous);
				if (selected === undefined) return;
				next = selected;
			} else if (args.trim() !== "clear") {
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
				const target = resolve(catalog(ctx), next);
				if (!target) {
					ctx.ui.notify(
						"Model outside scope or unsupported thinking level or speed. Choose from autocomplete.",
						"error",
					);
					return;
				}
				if (previous?.toolSummaryTarget) next.toolSummaryTarget = summaryTarget(target);
			}
			if (next?.toolSummaryTarget && next.toolSummaryTarget !== previous?.toolSummaryTarget) {
				if (
					!ctx.hasUI ||
					!(await ctx.ui.confirm(
						"Enable tool output summaries?",
						`Send requested Bash and job output, potentially including secrets, to ${modelKey(next)} across sessions?`,
					))
				)
					return;
			}

			try {
				store.write(next);
			} catch {
				ctx.ui.notify("Could not save the compaction preference.", "error");
				return;
			}
			if (previous?.toolSummaryTarget !== next?.toolSummaryTarget) bindSummaries(ctx);
			// Saving the same preference again keeps any checkpoint and starts no new work.
			if (!(previous && next && samePreference(previous, next)) && (previous || next))
				discardCheckpoint(true);
			const fast = next?.speed === "fast";
			ctx.ui.notify(
				next
					? `Global compaction model: ${describe(next)}. Tool output summaries: ${next.toolSummaryTarget ? "On" : "Off"}.${fast ? ` ${FAST_CREDIT_WARNING}` : ""}`
					: "Compaction model cleared globally. Using native compaction.",
				fast ? "warning" : "info",
			);
		},
	});

	interface Attempt {
		started: number;
		preference?: ModelPreferenceState;
		strategy: Strategy;
		tiers: string[];
		fallback?: { model: string; reason: string };
		/** Background generation time, only for a reused checkpoint. */
		reusedMs?: number;
	}
	let pending: Attempt | undefined;

	// Use the registry for authentication, not the conversation's fast-mode hook.
	const createStream =
		(ctx: ExtensionContext, preference: ModelPreferenceState, tiers: string[]): StreamFn =>
		(target, context, options) => {
			const index = tiers.push("unknown") - 1;
			return ctx.modelRegistry.streamSimple(target, context, {
				...options,
				onPayload: preference.speed === "fast" ? priorityPayload : undefined,
				onProviderStreamEvent(data, model) {
					const tier = reportedServiceTier(data);
					if (tier) tiers[index] = tier;
					return options?.onProviderStreamEvent?.(data, model);
				},
			});
		};

	// Idle only and never awaited: Pi keeps going while the checkpoint is generated.
	const startCheckpoint = (ctx: ExtensionContext) => {
		if (strategy !== "adaptive" || cycleAttempted || checkpoint) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
		const usage = ctx.getContextUsage();
		if (!usage || usage.tokens === null) return;
		const state = store.read();
		if (state.status !== "configured" || !state.model) return;
		const preference = state.model;
		const model = resolve(catalog(ctx), preference);
		if (!model) return;
		const settings = effectiveCompactionSettings(pi.getSettings(), ctx.model);
		if (!settings.enabled) return;
		const threshold = checkpointThreshold(usage.contextWindow, settings.reserveTokens);
		if (threshold < MIN_CHECKPOINT_THRESHOLD || usage.tokens < threshold) return;
		const plan = planCheckpoint(ctx.sessionManager.getBranch(), settings);
		if (!plan) return;
		// The summary request must fit the compaction model with room for its output.
		const outputRoom = Math.min(model.maxTokens || 32_000, 32_000);
		if (!(plan.estimatedTokens <= model.contextWindow - outputRoom)) return;
		cycleAttempted = true;
		telemetry.started += 1;
		const current: Checkpoint = {
			generation,
			prefixIds: plan.prefixIds,
			conversationModel: modelKey(ctx.model),
			settings,
			preference,
			controller: new AbortController(),
			tiers: [],
		};
		checkpoint = current;
		const started = performance.now();
		// A late result belongs to the session that started it, never to a newer one.
		const stats = telemetry;
		void compact(
			plan.preparation,
			model,
			undefined,
			undefined,
			CHECKPOINT_INSTRUCTIONS,
			current.controller.signal,
			preference.thinkingLevel,
			createStream(ctx, preference, current.tiers),
		).then(
			(result) => {
				if (checkpoint !== current || current.controller.signal.aborted) {
					// Already counted as discarded; its spend is only observable now.
					addUsage(stats.unused, result.usage);
					return;
				}
				if (!result.summary.trim() || /^\s*<(read|modified)-files>/.test(result.summary)) {
					stats.failed += 1;
					addUsage(stats.unused, result.usage);
					checkpoint = undefined;
					return;
				}
				current.elapsedMs = performance.now() - started;
				current.result = { summary: result.summary, details: result.details, usage: result.usage };
			},
			() => {
				if (checkpoint !== current) return;
				stats.failed += 1;
				checkpoint = undefined;
			},
		);
	};
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted) return;
		try {
			startCheckpoint(ctx);
		} catch {
			// A checkpoint is optional; compaction falls back to hybrid.
		}
	});

	// A ready, still valid checkpoint becomes the compaction with no model call.
	const reuseCheckpoint = (
		event: SessionBeforeCompactEvent,
		ctx: ExtensionContext,
		preference: ModelPreferenceState,
	) => {
		const current = checkpoint;
		discardCheckpoint(false, false);
		if (!current?.result || current.generation !== generation) return;
		if (event.customInstructions?.trim()) return;
		if (!sameSettings(current.settings, event.preparation.settings)) return;
		if (!samePreference(current.preference, preference)) return;
		if (current.conversationModel !== modelKey(ctx.model)) return;
		if (!resolve(catalog(ctx), preference)) return;
		// Use the live branch, and only when its leaf is still the one Pi prepared.
		const branch = ctx.sessionManager.getBranch();
		if (branch.at(-1)?.id !== event.branchEntries.at(-1)?.id) return;
		const tail = checkpointTail(branch, current.prefixIds);
		if (!tail) return;
		const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow;
		const after = Math.ceil(current.result.summary.length / 4) + tail.tokens;
		if (!window || after > checkpointThreshold(window, current.settings.reserveTokens)) return;
		const started = performance.now();
		let firstKeptEntryId = tail.firstKeptEntryId;
		if (firstKeptEntryId === null) {
			// A self-retaining compaction would also discard anything appended by a later
			// hook. Anchor the empty tail to an invisible entry only when applying the hit.
			pi.appendEntry("foreman-checkpoint-boundary");
			const anchor = ctx.sessionManager.getBranch()[current.prefixIds.length];
			if (
				anchor?.type !== "custom" ||
				anchor.customType !== "foreman-checkpoint-boundary" ||
				anchor.parentId !== current.prefixIds.at(-1)
			)
				return;
			firstKeptEntryId = anchor.id;
		}
		pending = {
			started,
			preference,
			strategy,
			tiers: current.tiers,
			reusedMs: current.elapsedMs ?? 0,
		};
		const details = current.result.details;
		return {
			compaction: {
				summary: current.result.summary,
				firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				// Generation usage is recorded once, here, and only when the checkpoint is used.
				usage: current.result.usage,
				details: {
					...(typeof details === "object" ? details : {}),
					foremanCompaction: true,
					foremanCheckpoint: true,
				},
			},
		};
	};

	pi.on("session_compact_failed", () => {
		pending = undefined;
		if (proposed) {
			telemetry.misses += 1;
			telemetry.discarded += 1;
			addUsage(telemetry.unused, proposed.usage);
		}
		proposed = undefined;
	});
	pi.on("session_compact", (event, ctx) => {
		discardCheckpoint(true);
		const written = event.compactionEntry.details as { foremanCheckpoint?: boolean } | undefined;
		if (proposed && event.fromExtension && written?.foremanCheckpoint) telemetry.hits += 1;
		proposed = undefined;
		const attempt = pending;
		pending = undefined;
		if (!attempt) return;
		const details = event.compactionEntry.details as { foremanCompaction?: boolean } | undefined;
		const elapsed = ((performance.now() - attempt.started) / 1000).toFixed(1);
		let parts: (string | undefined)[];
		if (!attempt.preference && !event.fromExtension) {
			parts = ["native"];
		} else if (attempt.preference && event.fromExtension && details?.foremanCompaction) {
			const speed = attempt.preference.speed === "fast" ? "fast requested" : "standard";
			const count = attempt.tiers.length;
			parts = [
				formatModelPreference(attempt.preference, attempt.preference.thinkingLevel),
				speed,
				attempt.tiers.some((t) => t !== "unknown")
					? `tier: ${[...new Set(attempt.tiers)].join("/")}`
					: undefined,
				"no fallback",
				attempt.strategy,
				attempt.reusedMs !== undefined
					? `checkpoint reused · 0 requests now · generated in ${(attempt.reusedMs / 1000).toFixed(1)}s with ${count} ${count === 1 ? "request" : "requests"}`
					: `${count} ${count === 1 ? "request" : "requests"}`,
			];
		} else if (!event.fromExtension && attempt.preference && attempt.fallback) {
			parts = [
				`native fallback: ${attempt.fallback.model}`,
				`configured: ${describe(attempt.preference)}`,
				attempt.strategy,
			];
		} else return;
		parts.push(describeUsage(event.compactionEntry.usage));
		const route = parts.filter(Boolean).join(" · ");
		// Append before Pi rebuilds the transcript from the saved projection.
		try {
			appendCompactionReceipt(pi, ctx, event.compactionEntry, {
				strategy: attempt.strategy,
				elapsed,
				details: route,
				reusedMs: written?.foremanCheckpoint ? attempt.reusedMs : undefined,
				fallback: attempt.fallback?.reason,
			});
			return;
		} catch {
			// Receipt errors must not turn a committed compaction into a failure.
		}
		notifyLater(ctx, `Compacted in ${elapsed}s · ${route}`, "info");
	});

	pi.on("session_before_compact", async (event, ctx) => {
		pending = undefined;
		if (event.signal.aborted) return { cancel: true };
		const state = store.read();
		if (state.status !== "configured" || !state.model) {
			pending = { started: performance.now(), strategy: "native", tiers: [] };
			discardCheckpoint(false);
			return;
		}
		const preference = state.model;
		if (strategy === "adaptive") {
			const candidate = checkpoint;
			const reused = reuseCheckpoint(event, ctx, preference);
			if (reused) {
				// Counted as a hit only when Pi writes the compaction.
				proposed = { usage: reused.compaction.usage };
				return reused;
			}
			telemetry.misses += 1;
			retireUnused(candidate);
		} else discardCheckpoint(false);
		const hybrid = strategy !== "native";
		const attempt: Attempt = { started: performance.now(), preference, strategy, tiers: [] };
		const stream = createStream(ctx, preference, attempt.tiers);
		pending = attempt;
		let reason = "Configured model unavailable";
		try {
			const model = resolve(catalog(ctx), preference);
			if (!model) throw new Error("Unavailable compaction preference");
			reason = "Configured compaction failed";
			const preparation = preparationWithHistory(event);
			// Hybrid summarizes history and any split-turn prefix in one request on a copy.
			const result = await compact(
				hybrid ? hybridPreparation(preparation) : preparation,
				model,
				undefined,
				undefined,
				hybrid
					? hybridInstructions(event.preparation, event.customInstructions)
					: event.customInstructions,
				event.signal,
				preference.thinkingLevel,
				stream,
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
			attempt.fallback = {
				reason,
				model:
					ctx.model && ctx.model.api !== "pi-virtual"
						? formatModelPreference(ctx.model, pi.getThinkingLevel())
						: "Pi-routed model",
			};
			ctx.ui.notify(
				"Configured compaction unavailable or failed. Using native compaction.",
				"warning",
			);
		}
	});
}
