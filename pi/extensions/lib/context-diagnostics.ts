/**
 * Lightweight, session-local diagnostics for `/context`.
 *
 * Everything here is either computed on demand when `/context` opens (branch and context scans)
 * or recorded in O(1) per provider event (request timing). Nothing is persisted, sent or logged.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { LARGE_OUTPUT_TOKENS } from "./output-summary.ts";

/** Pull request on the shared event bus; the compaction extension fills `telemetry`. */
export const COMPACTION_TELEMETRY_EVENT = "foreman:compaction-telemetry";

export interface UsageTotals {
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	/** True when every counted cost was billed by the provider rather than a catalog estimate. */
	billed: boolean;
}

export interface CompactionTelemetry {
	idle?: string;
	strategy: string;
	checkpoint: "none" | "generating" | "ready";
	checkpointsStarted: number;
	checkpointsFailed: number;
	/** Compactions that reused a ready checkpoint. */
	hits: number;
	/** Adaptive compactions that ran without a reusable checkpoint. */
	misses: number;
	/** Ready or in-flight checkpoints dropped before use. */
	discarded: number;
	/** Generation usage of checkpoints that were never reused: spend no session entry records. */
	unusedCheckpointUsage: UsageTotals;
	/** Bash and job summary calls since session start, not reconstructed from old results. */
	toolSummaries?: {
		available: boolean;
		attempts: number;
		used: number;
		priced: number;
		usage: UsageTotals;
	};
}

export function emptyUsage(): UsageTotals {
	return { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, billed: true };
}

interface UsageLike {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	cost?: {
		input?: unknown;
		cacheRead?: unknown;
		cacheWrite?: unknown;
		total?: unknown;
		totalFromProvider?: unknown;
	};
}

const count = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** Adds one request's usage. Returns false when the usage carries no tokens. */
export function addUsage(totals: UsageTotals, usage: unknown): boolean {
	if (!usage || typeof usage !== "object") return false;
	const u = usage as UsageLike;
	const prompt = count(u.input) + count(u.cacheRead) + count(u.cacheWrite);
	if (prompt + count(u.output) <= 0) return false;
	totals.requests += 1;
	totals.input += count(u.input);
	totals.output += count(u.output);
	totals.cacheRead += count(u.cacheRead);
	totals.cacheWrite += count(u.cacheWrite);
	const cost = count(u.cost?.total);
	totals.cost += cost;
	if (cost > 0 && u.cost?.totalFromProvider !== true) totals.billed = false;
	return true;
}

const RECENT_CACHE_REQUESTS = 10;

export interface CacheStats {
	/** All prompt tokens: uncached input plus cache reads and writes. */
	promptTokens: number;
	cacheRead: number;
	/** cacheRead / promptTokens, or null when no prompt tokens were reported. */
	rate: number | null;
	/** Requests that reported prompt tokens; the denominator for `uncached`. */
	promptRequests: number;
	/** Of those, requests with no cache read, the first included. Causes are not inferred. */
	uncached: number;
	/** Recorded prompt cost estimates, null for a bucket with any unpriced tokens. */
	promptCost: { input: number | null; cacheRead: number | null; cacheWrite: number | null };
	/** Same-request estimates for the comparable subset only. Net savings can be negative. */
	savings: { requests: number; withoutCache: number; net: number };
}

function emptyCacheStats(): CacheStats {
	return {
		promptTokens: 0,
		cacheRead: 0,
		rate: null,
		promptRequests: 0,
		uncached: 0,
		promptCost: { input: 0, cacheRead: 0, cacheWrite: 0 },
		savings: { requests: 0, withoutCache: 0, net: 0 },
	};
}

const isTokenCount = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// A zero cost for a nonempty bucket may mean a missing catalog price, not free tokens.
const bucketCost = (tokens: number, cost: unknown): number | null =>
	tokens === 0 ? 0 : count(cost) || null;

const sumKnownCost = (total: number | null, cost: number | null): number | null =>
	total === null || cost === null ? null : total + cost;

function addCacheRequest(
	stats: CacheStats,
	input: number,
	cacheRead: number,
	cacheWrite: number,
	cost: UsageLike["cost"],
): void {
	stats.promptTokens += input + cacheRead + cacheWrite;
	stats.cacheRead += cacheRead;
	stats.promptRequests += 1;
	if (cacheRead === 0) stats.uncached += 1;

	const inputCost = bucketCost(input, cost?.input);
	const readCost = bucketCost(cacheRead, cost?.cacheRead);
	const writeCost = bucketCost(cacheWrite, cost?.cacheWrite);
	stats.promptCost.input = sumKnownCost(stats.promptCost.input, inputCost);
	stats.promptCost.cacheRead = sumKnownCost(stats.promptCost.cacheRead, readCost);
	stats.promptCost.cacheWrite = sumKnownCost(stats.promptCost.cacheWrite, writeCost);

	// Reprice only at this request's observed uncached rate. Prices can differ even for the same model.
	if (input === 0 || inputCost === null || readCost === null || writeCost === null) return;
	const repriced = ((cacheRead + cacheWrite) / input) * inputCost;
	const withoutCache = inputCost + repriced;
	const net = repriced - (readCost + writeCost);
	if (!Number.isFinite(withoutCache) || !Number.isFinite(net)) return;
	stats.savings.requests += 1;
	stats.savings.withoutCache += withoutCache;
	stats.savings.net += net;
}

export interface BranchUsage {
	conversation: UsageTotals;
	cache: CacheStats;
	recentCache: CacheStats;
	/** Compaction and branch-summary usage recorded on the branch. */
	recordedAuxiliary: UsageTotals;
}

interface EntryLike {
	type?: string;
	message?: { role?: string; usage?: unknown };
	usage?: unknown;
}

/** Usage recorded on the current branch: each assistant message and summary entry once. */
export function summarizeBranchUsage(entries: readonly unknown[]): BranchUsage {
	const conversation = emptyUsage();
	const recordedAuxiliary = emptyUsage();
	const cache = emptyCacheStats();
	const recentCache = emptyCacheStats();
	// Pi returns the branch in root-to-leaf order. Walk backwards to fill the recent window first.
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as EntryLike;
		if (entry?.type === "message" && entry.message?.role === "assistant") {
			if (!addUsage(conversation, entry.message.usage)) continue;
			const { input, cacheRead, cacheWrite, cost } = entry.message.usage as UsageLike;
			if (!isTokenCount(input) || !isTokenCount(cacheRead) || !isTokenCount(cacheWrite)) continue;
			if (input + cacheRead + cacheWrite === 0) continue;
			addCacheRequest(cache, input, cacheRead, cacheWrite, cost);
			if (recentCache.promptRequests < RECENT_CACHE_REQUESTS)
				addCacheRequest(recentCache, input, cacheRead, cacheWrite, cost);
		} else if (entry?.type === "compaction" || entry?.type === "branch_summary") {
			addUsage(recordedAuxiliary, entry.usage);
		}
	}
	if (cache.promptTokens > 0) cache.rate = cache.cacheRead / cache.promptTokens;
	if (recentCache.promptTokens > 0)
		recentCache.rate = recentCache.cacheRead / recentCache.promptTokens;
	return { conversation, recordedAuxiliary, cache, recentCache };
}

export interface ToolOutputRow {
	tool: string;
	calls: number;
	tokens: number;
}

export interface SummarySavings {
	outputs: number;
	/** Estimated tokens the summaries keep out of the active context. */
	savedTokens: number;
}

export interface ToolOutputStats {
	rows: ToolOutputRow[];
	totalTokens: number;
	summaries: SummarySavings;
	largeBash: {
		total: number;
		summarized: number;
		requestedWithoutSummary: number;
		skipped: number;
	};
}

/** Parses the output-summary savings label, e.g. "~12.3k → 300 tokens". */
export function parseSavings(label: unknown): number | undefined {
	if (typeof label !== "string") return;
	const match = /^~?([\d.]+)(k?)\s*→\s*(\d+)\s*tokens$/.exec(label.trim());
	if (!match) return;
	const before = Number(match[1]) * (match[2] ? 1000 : 1);
	const after = Number(match[3]);
	return Number.isFinite(before) && Number.isFinite(after)
		? Math.max(0, before - after)
		: undefined;
}

function safeTokens(message: AgentMessage): number {
	try {
		return estimateTokens(message);
	} catch {
		return 0;
	}
}

/** Aggregates tool output in the active context by tool, with summary savings. */
export function summarizeToolOutput(messages: readonly AgentMessage[]): ToolOutputStats {
	const byTool = new Map<string, ToolOutputRow>();
	let totalTokens = 0;
	let outputs = 0;
	let savedTokens = 0;
	const largeBash = { total: 0, summarized: 0, requestedWithoutSummary: 0, skipped: 0 };
	const requests = new Map<string, boolean>();
	for (const message of messages) {
		if (message?.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === "bash")
					requests.set(block.id, block.arguments?.summarize === true);
			}
		}
		if (message?.role !== "toolResult") continue;
		const tool =
			typeof message.toolName === "string" && message.toolName ? message.toolName : "tool";
		const tokens = safeTokens(message);
		totalTokens += tokens;
		const row = byTool.get(tool) ?? { tool, calls: 0, tokens: 0 };
		row.calls += 1;
		row.tokens += tokens;
		byTool.set(tool, row);
		const details = message.details as
			| { originalOutput?: unknown; summarySavings?: unknown; summary?: { savings?: unknown } }
			| undefined;
		let saved: number | undefined;
		if (typeof details?.originalOutput === "string")
			saved = Math.max(0, Math.ceil(details.originalOutput.length / 4) - tokens);
		else saved = parseSavings(details?.summarySavings ?? details?.summary?.savings);
		// The Bash wrapper can summarize non-zero exits too. Count those when a
		// summary was actually returned, not arbitrary tool error messages.
		if (message.isError && !details?.summarySavings) continue;
		const first = message.content[0];
		const original = details?.originalOutput ?? (first?.type === "text" ? first.text : undefined);
		if (
			tool === "bash" &&
			typeof original === "string" &&
			Math.ceil(original.length / 4) >= LARGE_OUTPUT_TOKENS
		) {
			largeBash.total++;
			if (saved !== undefined) largeBash.summarized++;
			else if (requests.get(message.toolCallId)) largeBash.requestedWithoutSummary++;
			else if (requests.has(message.toolCallId)) largeBash.skipped++;
		}
		if (saved !== undefined) {
			outputs += 1;
			savedTokens += saved;
		}
	}
	return {
		rows: [...byTool.values()].sort((a, b) => b.tokens - a.tokens),
		totalTokens,
		summaries: { outputs, savedTokens },
		largeBash,
	};
}

export interface RequestSample {
	model: string;
	/** Request dispatch to the first streamed delta. Undefined when either point was not seen. */
	firstTokenMs?: number;
	/** Streamed output tokens per second after the first delta, when measurable. */
	tokensPerSecond?: number;
	outcome: "ok" | "aborted" | "error";
}

export const MAX_SAMPLES = 50;
/** Shorter streams give rates too noisy to report. */
const MIN_STREAM_MS = 250;

interface InFlight {
	model: string;
	dispatched?: number;
	firstDelta?: number;
	sawThinking: boolean;
}

/**
 * Times main-agent provider requests from Pi's events. The boundaries are this process's view:
 * `before_provider_request` (payload ready, before network and provider queueing) to the first
 * streamed delta, then the first delta to `message_end`. Retries inside one message keep the
 * latest dispatch. Requests that never stream are dropped, aborted and failed ones are not timed.
 */
export class RequestProfiler {
	private dispatched?: number;
	private current?: InFlight;
	private readonly list: RequestSample[] = [];

	constructor(private readonly now: () => number = () => performance.now()) {}

	get samples(): readonly RequestSample[] {
		return this.list;
	}

	reset(): void {
		this.dispatched = undefined;
		this.current = undefined;
		this.list.length = 0;
	}

	onRequest(): void {
		this.dispatched = this.now();
		if (this.current && this.current.firstDelta === undefined)
			this.current.dispatched = this.dispatched;
	}

	onMessageStart(message: AgentMessage): void {
		if (message?.role !== "assistant") return;
		const model =
			typeof message.provider === "string" && typeof message.model === "string"
				? `${message.provider}/${message.model}`
				: "unknown";
		this.current = { model, dispatched: this.dispatched, sawThinking: false };
		this.dispatched = undefined;
	}

	onMessageUpdate(message: AgentMessage, event: { type?: string } | undefined): void {
		const current = this.current;
		if (!current || message?.role !== "assistant" || typeof event?.type !== "string") return;
		if (!event.type.endsWith("_delta")) return;
		if (event.type.startsWith("thinking")) current.sawThinking = true;
		current.firstDelta ??= this.now();
	}

	onMessageEnd(message: AgentMessage): void {
		const current = this.current;
		if (!current || message?.role !== "assistant") return;
		this.current = undefined;
		const end = this.now();
		const outcome =
			message.stopReason === "aborted"
				? "aborted"
				: message.stopReason === "error"
					? "error"
					: "ok";
		const sample: RequestSample = { model: current.model, outcome };
		if (outcome === "ok" && current.firstDelta !== undefined) {
			if (current.dispatched !== undefined)
				sample.firstTokenMs = Math.max(0, current.firstDelta - current.dispatched);
			const usage = message.usage;
			// Hidden reasoning is produced before the first delta, so it is not part of the stream.
			const reasoning =
				!current.sawThinking && typeof usage?.reasoning === "number" ? usage.reasoning : 0;
			const streamed = count(usage?.output) - reasoning;
			const streamMs = end - current.firstDelta;
			if (streamed > 0 && streamMs >= MIN_STREAM_MS)
				sample.tokensPerSecond = streamed / (streamMs / 1000);
		}
		this.list.push(sample);
		if (this.list.length > MAX_SAMPLES) this.list.shift();
	}

	/** A run ended: an unfinished message will not be timed. */
	onAgentEnd(): void {
		this.current = undefined;
		this.dispatched = undefined;
	}
}

export function median(values: readonly number[]): number | undefined {
	if (!values.length) return;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface TimingStats {
	requests: number;
	timed: number;
	medianFirstTokenMs?: number;
	lastFirstTokenMs?: number;
	medianTokensPerSecond?: number;
	aborted: number;
	failed: number;
}

export function summarizeTiming(samples: readonly RequestSample[]): TimingStats {
	const firstTokens = samples.flatMap((s) =>
		s.firstTokenMs === undefined ? [] : [s.firstTokenMs],
	);
	const rates = samples.flatMap((s) =>
		s.tokensPerSecond === undefined ? [] : [s.tokensPerSecond],
	);
	return {
		requests: samples.length,
		timed: firstTokens.length,
		medianFirstTokenMs: median(firstTokens),
		lastFirstTokenMs: firstTokens.at(-1),
		medianTokensPerSecond: median(rates),
		aborted: samples.filter((s) => s.outcome === "aborted").length,
		failed: samples.filter((s) => s.outcome === "error").length,
	};
}

export interface ContextDiagnostics {
	toolOutput: ToolOutputStats;
	usage: BranchUsage;
	timing: TimingStats;
	/** Undefined when the compaction extension is not loaded or did not answer. */
	compaction?: CompactionTelemetry;
	/** Context use percentage, when known. */
	percent: number | null;
	usedTokens: number | null;
	/** Estimated active context, the same basis as the tool output estimate. */
	estimatedTokens: number;
}

export function formatSeconds(ms: number): string {
	return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

export function formatCost(totals: Pick<UsageTotals, "billed" | "cost">): string {
	const prefix = totals.billed ? "" : "~";
	return totals.cost > 0 && totals.cost < 0.01
		? `${prefix}$${totals.cost.toFixed(4)}`
		: `${prefix}$${totals.cost.toFixed(2)}`;
}

/**
 * Up to three hints grounded only in observed numbers. They name an action and never a cause.
 */
export function diagnosticHints(d: ContextDiagnostics): string[] {
	const hints: string[] = [];
	if (d.percent !== null && d.percent >= 80)
		hints.push(`Context is ${Math.round(d.percent)}% full; /compact now to choose the moment.`);
	// Same estimate on both sides, so the share cannot exceed 100%.
	const share =
		d.estimatedTokens > 0 ? Math.min(1, d.toolOutput.totalTokens / d.estimatedTokens) : 0;
	if (share >= 0.4 && d.toolOutput.rows[0])
		hints.push(
			`Tool output is ${Math.round(share * 100)}% of context, most from ${d.toolOutput.rows[0].tool}.`,
		);
	const bash = d.toolOutput.largeBash;
	const summaries = d.compaction?.toolSummaries;
	if (bash.total > bash.summarized && summaries) {
		if (!summaries.available)
			hints.push("Tool output summaries currently off or unavailable. Check /foreman:settings.");
		else if (bash.skipped)
			hints.push(
				"For safe, repetitive Bash logs, use summarize: true. Keep exact evidence unchanged.",
			);
	}
	return hints.slice(0, 3);
}
