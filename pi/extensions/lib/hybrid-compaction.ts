import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

export type CompactionStrategy = "native" | "hybrid";
type Preparation = SessionBeforeCompactEvent["preparation"];

export const HYBRID_ONGOING_TASK_INSTRUCTIONS =
	"The final messages may be an unfinished turn whose remaining steps stay in context after this summary. " +
	"Record that ongoing task explicitly: the user's latest request, progress so far, open tool work, " +
	"unresolved errors and the exact next action.";

/**
 * Returns a copy of Pi's preparation that summarizes history and any split-turn prefix
 * in one chronological request. Retention fields are kept, so Pi keeps the same entries.
 */
export function hybridPreparation(preparation: Preparation): Preparation {
	const { read, written, edited } = preparation.fileOps;
	return {
		...preparation,
		messagesToSummarize: [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
		turnPrefixMessages: [],
		isSplitTurn: false,
		fileOps: { read: new Set(read), written: new Set(written), edited: new Set(edited) },
		settings: { ...preparation.settings },
	};
}

/** Custom focus first, then the ongoing-task instruction when the turn was split. */
export function hybridInstructions(preparation: Preparation, custom?: string): string | undefined {
	const split = preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0;
	const parts = [custom?.trim(), split ? HYBRID_ONGOING_TASK_INSTRUCTIONS : undefined];
	return parts.filter(Boolean).join("\n\n") || undefined;
}

export interface DuplicateReadOptions {
	/** Only outputs at least this many characters are masked. */
	minChars: number;
	/** The newest messages that are never masked (recent working set). */
	recentMessages: number;
	/** The masking boundary advances in steps of this many messages, keeping request prefixes stable. */
	batchMessages: number;
	/** Pressure: mask only when at least this many characters would be saved. */
	pressureChars: number;
}

export const DEFAULT_DUPLICATE_READ_OPTIONS: DuplicateReadOptions = {
	minChars: 4_000,
	recentMessages: 8,
	batchMessages: 8,
	pressureChars: 100_000,
};

/** Constant, so masked content never echoes paths or IDs and never changes once sent. */
export const OMITTED_READ_PLACEHOLDER =
	"[Foreman omitted this duplicate read output from this request. A later read of the same file and range returned identical text.]";

interface ReadResult {
	index: number;
	key: string;
	text: string;
	toolCallId: string;
}

function readKey(args: Record<string, unknown>): string | undefined {
	const { path, offset, limit, ...rest } = args;
	if (typeof path !== "string" || !path || Object.keys(rest).length) return;
	if (offset !== undefined && !Number.isSafeInteger(offset)) return;
	if (limit !== undefined && !Number.isSafeInteger(limit)) return;
	return JSON.stringify([path, offset ?? null, limit ?? null]);
}

/** The masking boundary: the start of the recent working set, rounded down to a whole batch. */
export function duplicateReadBoundary(
	length: number,
	options: DuplicateReadOptions = DEFAULT_DUPLICATE_READ_OPTIONS,
): number {
	const eligible = Math.max(0, length - options.recentMessages);
	return eligible - (eligible % Math.max(1, options.batchMessages));
}

/**
 * Returns a request-only copy in which older successful `read` outputs are replaced by a constant
 * placeholder when a newer successful read before the boundary has the same path, offset, limit and
 * identical text. Everything else keeps its identity; the input array and messages are untouched.
 * Masks only when the saved characters reach the pressure threshold. The result depends only on
 * messages before the batch boundary, so it changes only when the boundary advances.
 * Returns undefined when nothing is masked.
 */
export function maskDuplicateReads(
	messages: readonly AgentMessage[],
	options: DuplicateReadOptions = DEFAULT_DUPLICATE_READ_OPTIONS,
): { messages: AgentMessage[]; masked: number; savedChars: number } | undefined {
	const boundary = duplicateReadBoundary(messages.length, options);
	// Call ID to read key; an empty key marks a call that cannot be verified.
	const calls = new Map<string, string>();
	const answered = new Set<string>();
	const results: ReadResult[] = [];
	for (let index = 0; index < boundary; index++) {
		const message = messages[index];
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall" || block.name !== "read") continue;
				const key = readKey(block.arguments);
				calls.set(block.id, key && !calls.has(block.id) ? key : "");
			}
		} else if (
			message.role === "toolResult" &&
			message.toolName === "read" &&
			message.isError === false
		) {
			// A call answered twice is not verifiable; drop both answers.
			if (answered.has(message.toolCallId)) calls.set(message.toolCallId, "");
			answered.add(message.toolCallId);
			const key = calls.get(message.toolCallId);
			// Don't conflate distinct block boundaries or mask mixed media.
			const [block] = message.content;
			if (key && message.content.length === 1 && block?.type === "text")
				results.push({ index, key, text: block.text, toolCallId: message.toolCallId });
		}
	}
	const newest = new Map<string, ReadResult>();
	const masked = new Set<number>();
	let savedChars = 0;
	for (let i = results.length - 1; i >= 0; i--) {
		const result = results[i];
		if (!calls.get(result.toolCallId)) continue;
		const later = newest.get(result.key);
		if (!later) newest.set(result.key, result);
		else if (later.text === result.text && result.text.length >= options.minChars) {
			masked.add(result.index);
			savedChars += result.text.length - OMITTED_READ_PLACEHOLDER.length;
		}
	}
	if (!masked.size || savedChars < options.pressureChars) return;
	const next = messages.map((message, index): AgentMessage =>
		masked.has(index) && message.role === "toolResult"
			? { ...message, content: [{ type: "text", text: OMITTED_READ_PLACEHOLDER }] }
			: message,
	);
	return { messages: next, masked: masked.size, savedChars };
}

/** Only a completed response can confirm a tier. Never echo arbitrary event text into the TUI. */
export function reportedServiceTier(data: unknown): string | undefined {
	const event = data as { type?: string; response?: { service_tier?: unknown } } | null;
	if (event?.type !== "response.completed") return;
	const tier = event.response?.service_tier;
	return typeof tier === "string" && /^(default|priority|flex|scale|auto)$/.test(tier)
		? tier
		: undefined;
}

function tokens(value: number): string {
	return value >= 1_000 ? `${(value / 1_000).toFixed(1)}k` : String(value);
}

/** Usage and estimated cost for a notice, or undefined when no usage is known. */
export function describeUsage(usage: Partial<Usage> | undefined): string | undefined {
	if (!usage || typeof usage.input !== "number" || typeof usage.output !== "number") return;
	const cache = usage.cacheRead ? ` (${tokens(usage.cacheRead)} cached)` : "";
	const parts = [`${tokens(usage.input)} in${cache} / ${tokens(usage.output)} out`];
	const total = usage.cost?.total;
	if (typeof total === "number" && Number.isFinite(total) && total > 0)
		parts.push(`${usage.cost?.totalFromProvider ? "" : "~"}$${total.toFixed(4)}`);
	return parts.join(" · ");
}
