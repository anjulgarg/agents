import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	estimateTokens,
	SettingsManager,
	type SessionBeforeCompactEvent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

type Preparation = SessionBeforeCompactEvent["preparation"];
export type CompactionSettings = Preparation["settings"];

/** Headroom below Pi's own trigger, so the checkpoint can finish before Pi compacts. */
export const CHECKPOINT_HEADROOM_TOKENS = 16_384;
/** Below this threshold a checkpoint saves too little to be worth a request. */
export const MIN_CHECKPOINT_THRESHOLD = 16_384;

export const CHECKPOINT_INSTRUCTIONS =
	"No messages are kept after this summary; it replaces the whole conversation. Record the user's " +
	"latest request, the current state, open work, unresolved errors and the exact next action.";

/**
 * Usage at which an idle checkpoint is generated: 90% of the window, or Pi's trigger
 * (window minus reserve) less headroom, whichever comes first.
 */
export function checkpointThreshold(contextWindow: number, reserveTokens: number): number {
	return Math.min(
		Math.floor(0.9 * contextWindow),
		contextWindow - reserveTokens - CHECKPOINT_HEADROOM_TOKENS,
	);
}

/**
 * Pi's effective compaction settings for a model, from `pi.getSettings()` (global and project
 * settings already merged), resolved by Pi's own SettingsManager including model overrides.
 * In memory only: no file reads, locks or writes.
 */
export function effectiveCompactionSettings(
	settings: Parameters<typeof SettingsManager.inMemory>[0],
	model: Pick<Model<Api>, "provider" | "id"> | undefined,
): CompactionSettings {
	return SettingsManager.inMemory(settings).getCompactionSettings(model);
}

export interface CheckpointPlan {
	/** Branch entry IDs through the boundary, which is the leaf when the plan was made. */
	prefixIds: readonly string[];
	/** Zero-retention preparation. firstKeptEntryId is a placeholder that compact() requires. */
	preparation: Preparation;
	estimatedTokens: number;
}

function messageTokens(messages: readonly AgentMessage[]): number {
	return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

function hasOpenToolCalls(messages: readonly AgentMessage[]): boolean {
	const open = new Set<string>();
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall") open.add(block.id);
		} else if (message.role === "toolResult") open.delete(message.toolCallId);
	}
	return open.size > 0;
}

function addFileOp(name: string, args: unknown, fileOps: Preparation["fileOps"]): void {
	const path = (args as { path?: unknown } | undefined)?.path;
	if (typeof path !== "string" || !path) return;
	if (name === "read") fileOps.read.add(path);
	else if (name === "write") fileOps.written.add(path);
	else if (name === "edit") fileOps.edited.add(path);
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/**
 * Plans a checkpoint that summarizes the whole projected conversation through the current leaf,
 * mirroring Pi's prepareCompaction with zero retention. Returns undefined for unsafe input:
 * an empty or already compacted branch, nothing to summarize, or tool calls without results.
 */
export function planCheckpoint(
	branch: readonly SessionEntry[],
	settings: CompactionSettings,
): CheckpointPlan | undefined {
	const leaf = branch.at(-1);
	if (!leaf || leaf.type === "compaction") return;
	const projected = buildSessionProjection([...branch]).entries;
	const previousIndex = projected.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
	const previous = projected[previousIndex]?.sourceEntry;
	const messages = projected
		.slice(previousIndex + 1)
		.flatMap((entry) =>
			entry.sourceEntry.type === "compaction"
				? []
				: entry.messages.filter((message) => message.role !== "system"),
		);
	if (!messages.length || hasOpenToolCalls(messages)) return;
	const fileOps: Preparation["fileOps"] = {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
	// Like Pi, carry file lists from the previous compaction; Foreman's hook entries qualify too.
	if (previous?.type === "compaction") {
		const details = previous.details as
			{ foremanCompaction?: boolean; readFiles?: unknown; modifiedFiles?: unknown } | undefined;
		if (!previous.fromHook || details?.foremanCompaction) {
			for (const file of strings(details?.readFiles)) fileOps.read.add(file);
			for (const file of strings(details?.modifiedFiles)) fileOps.edited.add(file);
		}
	}
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content)
				if (block.type === "toolCall") addFileOp(block.name, block.arguments, fileOps);
		} else if (message.role === "toolResult") {
			for (const call of message.nestedCalls?.calls ?? [])
				addFileOp(call.name, call.arguments, fileOps);
		}
	}
	const previousSummary = previous?.type === "compaction" ? previous.summary : undefined;
	return {
		prefixIds: branch.map((entry) => entry.id),
		preparation: {
			firstKeptEntryId: leaf.id,
			messagesToSummarize: messages,
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 0,
			previousSummary,
			fileOps,
			settings: { ...settings },
		},
		estimatedTokens: messageTokens(messages) + Math.ceil((previousSummary?.length ?? 0) / 4),
	};
}

/**
 * The entries a checkpoint must retain: exactly those after its boundary on the current branch.
 * Returns undefined when the branch prefix changed, a compaction followed the checkpoint, or a
 * later context edit targets a summarized entry.
 */
export function checkpointTail(
	branch: readonly SessionEntry[],
	prefixIds: readonly string[],
): { firstKeptEntryId: string | null; tokens: number } | undefined {
	if (branch.length < prefixIds.length) return;
	for (let i = 0; i < prefixIds.length; i++) if (branch[i].id !== prefixIds[i]) return;
	const prefix = new Set(prefixIds);
	const tail = branch.slice(prefixIds.length);
	let tokens = 0;
	for (const entry of tail) {
		if (entry.type === "compaction") return;
		if (entry.type === "context_edit" && prefix.has(entry.targetId)) return;
		if (entry.type === "message") tokens += estimateTokens(entry.message as AgentMessage);
	}
	return { firstKeptEntryId: tail[0]?.id ?? null, tokens };
}

export function sameSettings(a: CompactionSettings, b: CompactionSettings): boolean {
	return (
		a.enabled === b.enabled &&
		a.reserveTokens === b.reserveTokens &&
		a.keepRecentTokens === b.keepRecentTokens
	);
}
