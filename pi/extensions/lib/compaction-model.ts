import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
	getSupportedThinkingLevels,
	type Api,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	compact,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import {
	featureStore,
	formatModelPreference,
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
	type CheckpointBoundary,
	type CompactionSettings,
} from "./adaptive-compaction.ts";
import { idleCompactionStore } from "./automatic-recaps.ts";
import { idleScheduler, IDLE_THRESHOLD } from "./idle-compaction.ts";
import { appendCompactionReceipt, registerCompactionReceipt } from "./compaction-receipt.ts";
import { bindOutputSummaries, summaryTarget } from "./output-summary.ts";
import { priorityPayload } from "./codex-fast.ts";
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

type Strategy = CompactionStrategy | "adaptive";
const DEFAULT_STRATEGY: Strategy = "adaptive";
export const STRATEGIES: readonly Strategy[] = ["native", "hybrid", "adaptive"];
export const STRATEGY_DESCRIPTIONS: Record<Strategy, string> = {
	native: "Configured compaction model path, unchanged",
	hybrid: "One-request summaries and request-only duplicate read masking",
	adaptive: "Hybrid plus background checkpoints that can use credits even when discarded.",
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

// Leave room for the compaction model's response before selecting a whole-turn cut.
function fitsSummarizer(estimatedTokens: number, model: Model<Api>): boolean {
	return estimatedTokens <= model.contextWindow - Math.min(model.maxTokens || 32_000, 32_000);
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
	store: ModelPreferenceStore = featureStore("compaction"),
	summaries: ModelPreferenceStore = featureStore("tool-summary"),
	idleStore = idleCompactionStore(),
) {
	let session: ExtensionContext | undefined;
	registerCompactionReceipt(pi, () => session?.sessionManager);
	let stopSummaries: (() => void) | undefined;
	function summaryModel(ctx: ExtensionContext) {
		try {
			const override = summaries.read();
			const state =
				override.status === "missing" || (override.status === "configured" && override.inherit)
					? store.read()
					: override;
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

	// A replacement never evicts the last ready checkpoint until it succeeds.
	// It keeps only what reuse needs; the summarized messages stay with the request alone.
	interface Checkpoint {
		generation: number;
		boundary: CheckpointBoundary;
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
	let generating: Checkpoint | undefined;
	let completion: Promise<void> | undefined;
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
		scheduler.cancel();
		if (record) retireUnused(checkpoint);
		if (generating && (record || !newCycle)) retireUnused(generating);
		generating?.controller.abort();
		generating = undefined;
		completion = undefined;
		checkpoint?.controller.abort();
		checkpoint = undefined;
		if (newCycle) cycleAttempted = false;
	};
	let stopTelemetry: (() => void) | undefined;
	const answerTelemetry = (data: unknown) => {
		const snapshot: CompactionTelemetry = {
			strategy,
			idle:
				session?.mode === "tui" && strategy === "adaptive"
					? (scheduler.status(session) ?? (idleStore.read() ? "On" : "Off"))
					: undefined,
			checkpoint: generating ? "generating" : checkpoint ? "ready" : "none",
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
	pi.on("context", (event) => {
		if (strategy === "native") return;
		const masked = maskDuplicateReads(event.messages);
		return masked ? { messages: masked.messages } : undefined;
	});
	interface Attempt {
		idle?: boolean;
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

	function reusableTail(
		ctx: ExtensionContext,
		current: Checkpoint,
		preference: ModelPreferenceState,
		settings: CompactionSettings,
		idle: boolean,
		event?: SessionBeforeCompactEvent,
	) {
		if (
			!current.result ||
			current.generation !== generation ||
			!sameSettings(current.settings, settings) ||
			!samePreference(current.preference, preference) ||
			current.conversationModel !== modelKey(ctx.model) ||
			!resolve(catalog(ctx), preference)
		)
			return;
		const branch = ctx.sessionManager.getBranch();
		if (event && branch.at(-1)?.id !== event.branchEntries.at(-1)?.id) return;
		const tail = checkpointTail(branch, current.boundary);
		if (!tail) return;
		const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow;
		const after = Math.ceil(current.result.summary.length / 4) + tail.tokens;
		if (!window || after > checkpointThreshold(window, settings.reserveTokens)) return;
		if (idle && after >= IDLE_THRESHOLD) return;
		return tail;
	}
	function idleReady(ctx: ExtensionContext) {
		if (!checkpoint) return false;
		const state = store.read();
		return (
			state.status === "configured" &&
			!!state.model &&
			!!reusableTail(
				ctx,
				checkpoint,
				state.model,
				effectiveCompactionSettings(pi.getSettings(), ctx.model),
				true,
			)
		);
	}
	const scheduler = idleScheduler(pi, {
		enabled(ctx) {
			if (
				strategy !== "adaptive" ||
				!idleStore.read() ||
				!effectiveCompactionSettings(pi.getSettings(), ctx.model).enabled
			)
				return false;
			const state = store.read();
			return state.status === "configured" && !!state.model;
		},
		async prepare(ctx) {
			if (!idleReady(ctx)) await startCheckpoint(ctx, true);
		},
		ready: idleReady,
	});
	// The near-limit path remains immediate, even with idle compaction disabled.
	const startCheckpoint = (ctx: ExtensionContext, idle = false) => {
		if (strategy !== "adaptive" || (!idle && (cycleAttempted || checkpoint))) return;
		if (generating) return completion;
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
		if (threshold < MIN_CHECKPOINT_THRESHOLD || usage.tokens < (idle ? IDLE_THRESHOLD : threshold))
			return;
		const plan = planCheckpoint(ctx.sessionManager.getBranch(), settings);
		if (
			!plan ||
			plan.retainedTokens >= threshold ||
			(idle && plan.retainedTokens >= IDLE_THRESHOLD)
		)
			return;
		if (!fitsSummarizer(plan.estimatedTokens, model)) return;
		if (!idle) cycleAttempted = true;
		telemetry.started += 1;
		const current: Checkpoint = {
			generation,
			boundary: plan.boundary,
			conversationModel: modelKey(ctx.model),
			settings,
			preference,
			controller: new AbortController(),
			tiers: [],
		};
		generating = current;
		const started = performance.now();
		// A late result belongs to the session that started it, never to a newer one.
		const stats = telemetry;
		completion = compact(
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
				if (generating !== current || current.controller.signal.aborted) {
					// Already counted as discarded; its spend is only observable now.
					addUsage(stats.unused, result.usage);
					return;
				}
				generating = undefined;
				if (!result.summary.trim() || /^\s*<(read|modified)-files>/.test(result.summary)) {
					stats.failed += 1;
					addUsage(stats.unused, result.usage);
					return;
				}
				retireUnused(checkpoint);
				checkpoint = current;
				current.elapsedMs = performance.now() - started;
				current.result = { summary: result.summary, details: result.details, usage: result.usage };
			},
			() => {
				if (generating !== current) return;
				stats.failed += 1;
				generating = undefined;
			},
		);
		return completion;
	};
	pi.on("agent_settled", (event, ctx) => {
		scheduler.cancel();
		if (event.aborted) return;
		try {
			startCheckpoint(ctx);
			scheduler.start(ctx);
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
		const idle = scheduler.applying && event.reason === "manual";
		if (!idle) discardCheckpoint(false, false);
		if (!current?.result || event.customInstructions?.trim()) return;
		const tail = reusableTail(ctx, current, preference, event.preparation.settings, idle, event);
		if (!tail) return;
		if (idle) discardCheckpoint(false, false);
		const started = performance.now();
		pending = {
			started,
			preference,
			strategy,
			tiers: current.tiers,
			idle,
			reusedMs: current.elapsedMs ?? 0,
		};
		const details = current.result.details;
		return {
			compaction: {
				summary: current.result.summary,
				firstKeptEntryId: tail.firstKeptEntryId,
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
				idle: attempt.idle,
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
		// ctx.compact() enters Pi's manual path. A stale idle request must never
		// fall through to a fresh foreground model call, even on validation errors.
		if (scheduler.applying && event.reason === "manual") {
			try {
				if (!scheduler.canCommit(ctx) || !checkpoint?.result) return { cancel: true };
				const candidate = checkpoint;
				const reused = reuseCheckpoint(event, ctx, candidate.preference);
				if (reused) {
					proposed = { usage: candidate.result?.usage };
					return reused;
				}
			} catch {
				/* Cancel rather than delegating to Pi. */
			}
			return { cancel: true };
		}
		scheduler.cancel();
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
			let preparation = preparationWithHistory(event);
			// A foreground adaptive miss (including a custom focus) uses the same turn
			// boundary. Leave Pi's recovery path intact if a whole turn won't fit.
			if (strategy === "adaptive") {
				const plan = planCheckpoint(event.branchEntries, preparation.settings);
				const window = ctx.model?.contextWindow ?? ctx.getContextUsage?.()?.contextWindow;
				if (
					plan &&
					window &&
					plan.retainedTokens < checkpointThreshold(window, preparation.settings.reserveTokens) &&
					fitsSummarizer(plan.estimatedTokens, model)
				) {
					preparation = { ...plan.preparation, tokensBefore: preparation.tokensBefore };
				}
			}
			// Hybrid summarizes history and any split-turn prefix in one request on a copy.
			const result = await compact(
				hybrid ? hybridPreparation(preparation) : preparation,
				model,
				undefined,
				undefined,
				hybrid
					? hybridInstructions(preparation, event.customInstructions)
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
	return {
		idle: {
			read: idleStore.read,
			write(enabled: boolean) {
				idleStore.write(enabled);
				if (!enabled) scheduler.cancel();
			},
		},
		store,
		summaries,
		catalog,
		summaryModel,
		get strategy() {
			return strategy;
		},
		setStrategy(next: Strategy) {
			if (next !== strategy) {
				strategy = next;
				discardCheckpoint(true);
			}
		},
		save(ctx: ExtensionContext, next: ModelPreferenceState | null, approval?: string) {
			const state = store.read();
			if (state.status === "invalid") throw new Error("Cannot read compaction settings.");
			const previous = state.status === "configured" ? state.model : null;
			const override = summaries.read();
			const inherited =
				override.status === "missing" || (override.status === "configured" && override.inherit);
			if (next) {
				const target = resolve(catalog(ctx), next);
				if (!target) throw new Error("Model, level or speed unavailable.");
				const hash = summaryTarget(target);
				const enabled = inherited && !!previous?.toolSummaryTarget;
				if (enabled && hash !== previous.toolSummaryTarget && approval !== hash) return target;
				next = { ...next, toolSummaryTarget: enabled ? hash : undefined };
			}
			store.write(next);
			if (previous?.toolSummaryTarget !== next?.toolSummaryTarget) bindSummaries(ctx);
			if ((previous || next) && !(previous && next && samePreference(previous, next)))
				discardCheckpoint(true);
		},
		setSummary(
			ctx: ExtensionContext,
			choice: "inherit" | ModelPreferenceState | null,
			approval?: string,
		) {
			const override = summaries.read();
			if (override.status === "invalid") throw new Error("Cannot read tool summary settings.");
			const base = store.read();
			const current = base.status === "configured" ? base.model : null;
			const next = choice === "inherit" ? current : choice;
			if (choice === null) {
				summaries.write(null);
				bindSummaries(ctx);
				if (current?.toolSummaryTarget) store.write({ ...current, toolSummaryTarget: undefined });
				return;
			}
			const target = next && resolve(catalog(ctx), next);
			if (!target || !next) throw new Error("Choose an available model first.");
			const hash = summaryTarget(target);
			if (approval !== hash) return target;
			if (choice === "inherit") {
				// Existing installations already inherit. Avoid a second write on first opt-in.
				store.write({ ...next, toolSummaryTarget: hash });
				if (override.status === "configured" && !override.inherit) summaries.write(null, true);
			} else {
				summaries.write({ ...next, toolSummaryTarget: hash });
			}
			bindSummaries(ctx);
			// Revoke the old destination for older versions only after the override is durable.
			if (choice !== "inherit" && current?.toolSummaryTarget)
				store.write({ ...current, toolSummaryTarget: undefined });
		},
	};
}
