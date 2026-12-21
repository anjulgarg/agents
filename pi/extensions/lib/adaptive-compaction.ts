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
	"Recent turns are retained separately. Summarize only the older history provided. Record the user's " +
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

export interface CheckpointBoundary {
	/** Validate the entire snapshot, including the turns retained verbatim. */
	snapshotIds: readonly string[];
	firstKeptEntryId: string;
}

export interface CheckpointPlan {
	boundary: CheckpointBoundary;
	retainedTokens: number;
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

/** Keep a contiguous suffix of whole user turns, never splitting a tool exchange. */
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
	const entries = projected.slice(previousIndex + 1);
	// The latest turn is mandatory even when it exceeds the target. Earlier turns
	// are optional; don't pull in a huge tool-heavy turn just to fill the budget.
	let cut = -1;
	let tokens = 0;
	let retainedTokens = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const { messages } = entries[i];
		tokens += messageTokens(messages.filter((message) => message.role !== "system"));
		if (cut >= 0 && tokens > settings.keepRecentTokens) break;
		if (messages.some((message) => message.role === "user")) {
			cut = i;
			retainedTokens = tokens;
		}
	}
	if (cut < 0) return;
	const firstKeptEntryId = entries[cut].sourceEntry.id;
	const messages = entries
		.slice(0, cut)
		.flatMap((entry) => entry.messages.filter((message) => message.role !== "system"));
	if (
		!messages.some((message) => message.role === "user" || message.role === "assistant") ||
		hasOpenToolCalls(messages) ||
		hasOpenToolCalls(entries.slice(cut).flatMap((entry) => entry.messages))
	)
		return;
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
		boundary: { snapshotIds: branch.map((entry) => entry.id), firstKeptEntryId },
		retainedTokens,
		preparation: {
			firstKeptEntryId,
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

/** Revalidate the snapshot and count the original retained turns plus all newer messages. */
export function checkpointTail(
	branch: readonly SessionEntry[],
	{ snapshotIds, firstKeptEntryId }: CheckpointBoundary,
): { firstKeptEntryId: string; tokens: number } | undefined {
	if (branch.length < snapshotIds.length) return;
	for (let i = 0; i < snapshotIds.length; i++) if (branch[i].id !== snapshotIds[i]) return;
	const cut = snapshotIds.indexOf(firstKeptEntryId);
	if (cut < 0) return;
	const summarized = new Set(snapshotIds.slice(0, cut));
	for (const entry of branch.slice(snapshotIds.length)) {
		if (entry.type === "compaction") return;
		if (entry.type === "context_edit" && summarized.has(entry.targetId)) return;
	}
	// Projection accounts for replacements, omitted messages and older compaction
	// entries physically inside the retained range, without counting a summary twice.
	const entries = buildSessionProjection([...branch]).entries;
	const start = entries.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
	if (start < 0 || !entries[start].messages.some((message) => message.role === "user")) return;
	const messages = entries
		.slice(start)
		.flatMap((entry) => entry.messages.filter((m) => m.role !== "system"));
	return { firstKeptEntryId, tokens: messageTokens(messages) };
}

export function sameSettings(a: CompactionSettings, b: CompactionSettings): boolean {
	return (
		a.enabled === b.enabled &&
		a.reserveTokens === b.reserveTokens &&
		a.keepRecentTokens === b.keepRecentTokens
	);
}
