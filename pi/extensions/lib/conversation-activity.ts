import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { estimateTokens, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { progressLabel, LiveActions } from "./live-actions.ts";
import { finalFollowUpCall, NEXT_PROMPT_TOOL } from "./next-prompt-message.ts";

export const ACTIVITY_ENTRY_TYPE = "announce-step-activity";
export const CHAT_PADDING = 1;
export const FLOWER = "✻";
export const WORKING_FRAMES = ["·", "✢", "✳", "✶", FLOWER, "✽", FLOWER, "✶", "✳", "✢"];
export const WORKING_PHASE = "Working";

export type ActivityStatus = "completed" | "failed" | "aborted";

const MAX_CHANGED_FILES = 64;
const MAX_PATH_LENGTH = 240;
const MAX_TOOL_COUNT = 100_000;
const EDITING_TOOLS = new Set(["edit", "write"]);

interface TokenCounters {
	sentTokens: number;
	currentSentEstimate: number;
	streamedCharacters: number;
	receivedTokens: number;
	currentReceivedEstimate: number;
}

interface SliceActivity {
	toolCount?: number;
	changedFiles?: string[];
}

export interface ActivityEntry {
	beforeAnswer?: boolean;
	jobIds?: string[];
	completedAt?: string;
	phase: typeof WORKING_PHASE;
	durationMs: number;
	status: ActivityStatus;
	receivedTokens: number;
	toolCount: number;
	changedFiles: string[];
}

function displayStep(step: string): string {
	return `${step.trim().replace(/[.!?…]+$/, "")}...`;
}

export function formatDuration(durationMs: number): string {
	const safeDuration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
	if (safeDuration < 100) return "<0.1s";
	if (safeDuration < 1000) return `${Math.floor(safeDuration / 100) / 10}s`;
	const totalSeconds = Math.floor(safeDuration / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}m ${seconds}s`;
}

const completionClock = new Intl.DateTimeFormat("en-US", {
	hour: "numeric",
	minute: "2-digit",
	hour12: true,
});

function completionTime(timestamp: string): string {
	const finished = Date.parse(timestamp);
	return Number.isFinite(finished) ? completionClock.format(finished).replace(/\s+/g, " ") : "";
}

export function completionLabel(durationMs: number, timestamp: string): string {
	const time = completionTime(timestamp);
	const elapsed = `${FLOWER} Worked for ${formatDuration(durationMs)}`;
	return time ? `${elapsed} · done ${time}` : elapsed;
}

/** A single display-only row. Drop the clock before truncating the work label. */
export function answerDivider(
	data: ActivityEntry,
	timestamp: string,
	theme: Pick<Theme, "fg">,
	padding = CHAT_PADDING,
	jobs: () => string = () => "",
) {
	const elapsed = ` Worked for ${formatDuration(data.durationMs)}`;
	const clock = completionTime(data.completedAt ?? timestamp);
	return {
		render(width: number) {
			if (width < 1) return [];
			const pad = " ".repeat(Math.min(padding, Math.floor((width - 1) / 2)));
			const available = width - 2 * pad.length;
			const label = theme.fg("accent", FLOWER) + theme.fg("muted", elapsed + jobs());
			const free = available - visibleWidth(label);
			if (free < 2) return [pad + truncateToWidth(label, available)];
			const right = clock && free >= visibleWidth(clock) + 5 ? ` ${clock}` : "";
			return [
				pad +
					label +
					theme.fg("dim", " " + "─".repeat(free - visibleWidth(right) - 1)) +
					theme.fg("muted", right) +
					pad,
			];
		},
		invalidate() {},
	};
}

function formatTokenCount(tokens: number): string {
	const rounded = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0));
	if (rounded < 1000) return String(rounded);
	if (rounded < 10_000) return `${(rounded / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	const thousands = Math.round(rounded / 1000);
	if (thousands < 1000) return `${thousands}k`;
	return `${Math.round(rounded / 100_000) / 10}M`;
}

export function countLabel(count: number, singular: string, plural: string): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

export function formatSlice(
	step: string,
	durationMs: number,
	receivedTokens?: number,
	activity?: SliceActivity,
): string {
	const details = [formatDuration(durationMs)];
	if (activity?.toolCount !== undefined) {
		details.push(countLabel(Math.max(0, activity.toolCount), "tool", "tools"));
	}
	if (activity?.changedFiles !== undefined) {
		details.push(countLabel(activity.changedFiles.length, "file", "files"));
	}
	if (receivedTokens !== undefined && receivedTokens > 0) {
		details.push(`↓ ${formatTokenCount(receivedTokens)} tokens`);
	}
	return `${displayStep(step)} (${details.join(" · ")})`;
}

export function createTokenCounters(): TokenCounters {
	return {
		sentTokens: 0,
		currentSentEstimate: 0,
		streamedCharacters: 0,
		receivedTokens: 0,
		currentReceivedEstimate: 0,
	};
}

export function updateTokens(counters: TokenCounters, message: unknown, delta: unknown) {
	// Usage is often zero until the final chunk. Count only new characters,
	// never re-tokenize a growing write payload or add cumulative snapshots.
	if (isRecord(delta) && typeof delta.delta === "string")
		counters.streamedCharacters += delta.delta.length;
	counters.currentReceivedEstimate =
		messageOutputTokens(message) || Math.ceil(counters.streamedCharacters / 4);
	counters.currentSentEstimate = promptTokens(message) || counters.currentSentEstimate;
}

export function finishTokens(counters: TokenCounters, message: unknown) {
	const output = messageOutputTokens(message);
	counters.receivedTokens +=
		output ?? (counters.currentReceivedEstimate || estimateMessageTokens(message));
	counters.sentTokens += promptTokens(message) || counters.currentSentEstimate;
	counters.currentSentEstimate = 0;
	counters.streamedCharacters = 0;
	counters.currentReceivedEstimate = 0;
}

export function workingDetails(
	counters: TokenCounters,
	elapsed: number,
	effort: string,
	activity: string[] = [],
) {
	const received = formatTokenCount(tokenTotal(counters));
	const sent = formatTokenCount(counters.sentTokens + counters.currentSentEstimate);
	return `(${[formatDuration(elapsed), ...activity, `↓ ${received} tokens`, `↑ ${sent} tokens`, `${effort} effort`].join(" · ")})`;
}

function renderActivityTree(actions: LiveActions, width: number, theme: Theme, step?: string) {
	if (!actions.hasRows || width < 1) return [];
	const elapsed = actions.elapsed;
	const done = actions.allFinished;
	const dot = theme.fg(done || Math.floor(elapsed / 500) % 2 ? "dim" : "accent", "●");
	const frame = actions.frame(width, theme, step);
	const title = frame.title.replace(/[.!?…]+$/, "");
	const suffix =
		done && actions.hasOutcomes ? "" : `${done ? "" : "…"} · ${formatDuration(elapsed)}`;
	const heading = title + theme.fg("muted", suffix);
	const indent = width >= 5 ? 3 : 0;
	const lines = wrapTextWithAnsi(heading, width - indent).map((line, index) => {
		const prefix = !indent ? "" : index === 0 ? ` ${dot} ` : "   ";
		return prefix + line;
	});
	return [...lines, ...frame.rows];
}

function tokenTotal(counters: TokenCounters): number {
	return counters.receivedTokens + counters.currentReceivedEstimate;
}

export function safeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function messageOutputTokens(message: unknown): number | undefined {
	if (!message || typeof message !== "object") return undefined;
	const usage = (message as { usage?: { output?: unknown } }).usage;
	return safeNumber(usage?.output);
}

function promptTokens(message: unknown): number {
	if (!isRecord(message) || !isRecord(message.usage)) return 0;
	const { input, cacheRead, cacheWrite } = message.usage;
	return (safeNumber(input) ?? 0) + (safeNumber(cacheRead) ?? 0) + (safeNumber(cacheWrite) ?? 0);
}

function estimateMessageTokens(message: unknown): number {
	try {
		const estimated = estimateTokens(message as never);
		return safeNumber(estimated) ?? 0;
	} catch {
		return 0;
	}
}

function boundedPath(path: unknown): string | undefined {
	if (typeof path !== "string") return undefined;
	const normalized = path.trim();
	if (!normalized) return undefined;
	return normalized.slice(0, MAX_PATH_LENGTH);
}

function pathFromToolEvent(toolName: unknown, args: unknown): string | undefined {
	if (!EDITING_TOOLS.has(typeof toolName === "string" ? toolName : "")) return undefined;
	if (!args || typeof args !== "object") return undefined;
	return boundedPath((args as { path?: unknown }).path);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

export function isTerminalAssistantMessage(message: unknown): boolean {
	if (!isRecord(message)) return false;
	return (
		message.stopReason === "stop" || message.stopReason === "length" || !!finalFollowUpCall(message)
	);
}

export function activityEntryData(entry: unknown): ActivityEntry | undefined {
	if (!isRecord(entry) || !isRecord(entry.data)) return undefined;
	const data = entry.data as Record<string, unknown>;
	if (
		typeof data.durationMs !== "number" ||
		typeof data.status !== "string" ||
		!(["completed", "failed", "aborted"] as string[]).includes(data.status) ||
		typeof data.toolCount !== "number" ||
		!Array.isArray(data.changedFiles)
	)
		return undefined;
	return {
		phase: WORKING_PHASE,
		beforeAnswer: data.beforeAnswer === true,
		jobIds: Array.isArray(data.jobIds)
			? data.jobIds.filter((id): id is string => typeof id === "string")
			: undefined,
		completedAt: typeof data.completedAt === "string" ? data.completedAt : undefined,
		durationMs: Math.max(0, data.durationMs),
		status: data.status as ActivityStatus,
		receivedTokens: safeNumber(data.receivedTokens) ?? 0,
		toolCount: Math.max(0, data.toolCount),
		changedFiles: data.changedFiles.filter((path): path is string => typeof path === "string"),
	};
}

export function receiptLabel(data: ActivityEntry, expanded: boolean, timestamp = ""): string {
	return expanded
		? formatSlice(data.phase, data.durationMs, data.receivedTokens, data)
		: completionLabel(data.durationMs, data.completedAt ?? timestamp);
}

/** One user request. Wall time spent waiting for dialogs is not agent work. */
export class ActivityRun {
	readonly tokens = createTokenCounters();
	readonly seenToolIds = new Set<string>();
	private readonly pendingEdits = new Map<string, string>();
	private readonly changedFiles = new Set<string>();
	private prompts = 0;
	private pauseStarted = 0;
	private pausedMs = 0;
	toolCount = 0;
	receiptAppended = false;
	constructor(readonly startedAt: number) {}

	get promptDuration() {
		return this.pausedMs;
	}
	get paused() {
		return this.prompts > 0;
	}
	pause(now = Date.now()) {
		if (this.prompts++ === 0) this.pauseStarted = now;
	}
	resume(now = Date.now()) {
		if (this.prompts && --this.prompts === 0) this.pausedMs += Math.max(0, now - this.pauseStarted);
	}
	elapsed(now = Date.now()) {
		return Math.max(0, (this.paused ? this.pauseStarted : now) - this.startedAt - this.pausedMs);
	}
	startTool(id: string, name: string, args: unknown) {
		if (name === "announce_step" || name === NEXT_PROMPT_TOOL || (id && this.seenToolIds.has(id)))
			return false;
		if (id) this.seenToolIds.add(id);
		this.toolCount = Math.min(MAX_TOOL_COUNT, this.toolCount + 1);
		const path = pathFromToolEvent(name, args);
		if (id && path) this.pendingEdits.set(id, path);
		return true;
	}
	endTool(id: string, failed: boolean) {
		const path = this.pendingEdits.get(id);
		this.pendingEdits.delete(id);
		if (path && !failed && this.changedFiles.size < MAX_CHANGED_FILES) this.changedFiles.add(path);
	}
	summary(now = Date.now()): ActivityEntry {
		return {
			phase: WORKING_PHASE,
			durationMs: this.elapsed(now),
			status: "completed",
			receivedTokens: tokenTotal(this.tokens),
			toolCount: this.toolCount,
			changedFiles: [...this.changedFiles],
		};
	}
}

/** A transient tree can span several tool batches, but not visible commentary. */
export class ActivityTree extends LiveActions {
	step?: string;
	// Pi mounts every call in a snapshot, not only the delta's contentIndex.
	// Refresh sibling paths too, but never replay completed shell arguments as partial.
	previewMessage(
		parts: AssistantMessage["content"],
		run: ActivityRun,
		delta?: { type: string; contentIndex?: number },
		attach?: (id: string, name: string) => void,
	) {
		for (const [index, part] of parts.entries()) {
			if (
				part?.type !== "toolCall" ||
				part.name === NEXT_PROMPT_TOOL ||
				!part.id ||
				run.seenToolIds.has(part.id)
			)
				continue;
			if (
				delta?.contentIndex !== undefined &&
				delta.contentIndex !== index &&
				part.name === "bash" &&
				this.hasPending(part.id)
			)
				continue;
			attach?.(part.id, part.name);
			this.previewCall(
				part.id,
				part.name,
				part.arguments,
				delta?.type === "message_end" ||
					(delta?.type === "toolcall_end" && delta.contentIndex === index),
			);
		}
	}
	yieldsToText(parts: AssistantMessage["content"], starting: boolean) {
		return (
			this.allFinished &&
			(starting || parts.some((part) => part?.type === "text" && part.text.trim()))
		);
	}
	override beginMessage() {
		if (this.allFinished) {
			super.beginMessage();
			this.step = undefined;
		}
	}
	previewCall(id: string, name: string, args: Record<string, unknown>, complete: boolean) {
		if (name === "announce_step") this.step = progressLabel(args?.step) || this.step;
		else this.preview(id, name, args, complete);
	}
	renderTree(width: number, theme: Theme) {
		return renderActivityTree(this, width, theme, this.step);
	}
}

/** Old transcripts lack a saved receipt. Replay their tool IDs and results with the same accounting. */
export class TranscriptActivity {
	private run: ActivityRun;
	constructor(startedAt: number) {
		this.run = new ActivityRun(startedAt);
	}
	observe(message: Message): ActivityEntry | undefined {
		if (message.role === "user") {
			this.run = new ActivityRun(message.timestamp);
			return;
		}
		if (message.role === "toolResult") {
			this.run.endTool(message.toolCallId, message.isError);
			for (const nested of message.nestedCalls?.calls ?? []) {
				this.run.startTool(nested.id, nested.name, nested.arguments);
				this.run.endTool(nested.id, nested.status !== "ok");
			}
			return;
		}
		if (message.role !== "assistant" || message.stopReason === "pending") return;
		finishTokens(this.run.tokens, message);
		for (const part of message.content)
			if (part.type === "toolCall") this.run.startTool(part.id, part.name, part.arguments);
		if (!isTerminalAssistantMessage(message)) return;
		const run = this.run;
		const completedAt = message.timestamp + (safeNumber(message.durationMs) ?? 0);
		this.run = new ActivityRun(completedAt);
		if ("foremanReceipt" in message) {
			const saved = activityEntryData({ data: message.foremanReceipt });
			if (saved?.toolCount) return saved;
		}
		if (
			!run.toolCount ||
			message.timestamp < run.startedAt ||
			!Number.isFinite(new Date(completedAt).getTime())
		)
			return;
		const paused = "foremanPausedMs" in message ? (safeNumber(message.foremanPausedMs) ?? 0) : 0;
		return {
			...run.summary(completedAt - paused),
			completedAt: new Date(completedAt).toISOString(),
		};
	}
}
