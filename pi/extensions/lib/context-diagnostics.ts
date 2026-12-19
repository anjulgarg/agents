/**
 * Lightweight, session-local diagnostics for `/context`.
 *
 * Everything here is either computed on demand when `/context` opens (branch and context scans)
 * or recorded in O(1) per provider event (request timing). Nothing is persisted, sent or logged.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "@earendil-works/pi-coding-agent";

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
}

export function emptyUsage(): UsageTotals {
	return { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, billed: true };
}

interface UsageLike {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	cost?: { total?: unknown; totalFromProvider?: unknown };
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

export interface CacheStats {
	requests: number;
	/** All prompt tokens: uncached input plus cache reads and writes. */
	promptTokens: number;
	cacheRead: number;
	/** cacheRead / promptTokens, or null when no prompt tokens were reported. */
	rate: number | null;
	/** Requests that reported prompt tokens; the denominator for `uncached`. */
	promptRequests: number;
	/** Of those, requests with no cache read, the first included. Causes are not inferred. */
	uncached: number;
}

export interface BranchUsage {
	conversation: UsageTotals;
	cache: CacheStats;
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
	let uncached = 0;
	let promptRequests = 0;
	for (const raw of entries) {
		const entry = raw as EntryLike;
		if (entry?.type === "message" && entry.message?.role === "assistant") {
			if (!addUsage(conversation, entry.message.usage)) continue;
			const usage = entry.message.usage as UsageLike;
			const prompt = count(usage.input) + count(usage.cacheRead) + count(usage.cacheWrite);
			if (prompt <= 0) continue;
			promptRequests += 1;
			if (count(usage.cacheRead) === 0) uncached += 1;
		} else if (entry?.type === "compaction" || entry?.type === "branch_summary") {
			addUsage(recordedAuxiliary, entry.usage);
		}
	}
	const promptTokens = conversation.input + conversation.cacheRead + conversation.cacheWrite;
	return {
		conversation,
		recordedAuxiliary,
		cache: {
			requests: conversation.requests,
			promptTokens,
			cacheRead: conversation.cacheRead,
			rate: promptTokens > 0 ? conversation.cacheRead / promptTokens : null,
			promptRequests,
			uncached,
		},
	};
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
	/** Successful bash outputs of at least 3k estimated tokens that were not summarized. */
	largeUnsummarized: number;
}

const LARGE_OUTPUT_TOKENS = 3_000;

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
	let largeUnsummarized = 0;
	for (const message of messages) {
		if (message?.role !== "toolResult") continue;
		const tool =
			typeof message.toolName === "string" && message.toolName ? message.toolName : "tool";
		const tokens = safeTokens(message);
		totalTokens += tokens;
		const row = byTool.get(tool) ?? { tool, calls: 0, tokens: 0 };
		row.calls += 1;
		row.tokens += tokens;
		byTool.set(tool, row);
		if (message.isError) continue;
		const details = message.details as
			| { originalOutput?: unknown; summarySavings?: unknown; summary?: { savings?: unknown } }
			| undefined;
		let saved: number | undefined;
		if (typeof details?.originalOutput === "string")
			saved = Math.max(0, Math.ceil(details.originalOutput.length / 4) - tokens);
		else saved = parseSavings(details?.summarySavings ?? details?.summary?.savings);
		if (saved !== undefined) {
			outputs += 1;
			savedTokens += saved;
		} else if (tool === "bash" && tokens >= LARGE_OUTPUT_TOKENS) largeUnsummarized += 1;
	}
	return {
		rows: [...byTool.values()].sort((a, b) => b.tokens - a.tokens),
		totalTokens,
		summaries: { outputs, savedTokens },
		largeUnsummarized,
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

export function formatCost(totals: UsageTotals): string {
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
	if (d.toolOutput.largeUnsummarized > 0)
		hints.push(
			`${d.toolOutput.largeUnsummarized} large bash output${d.toolOutput.largeUnsummarized === 1 ? "" : "s"} not summarized; summarize: true needs Tool output summaries in /compaction-model.`,
		);
	return hints.slice(0, 3);
}
