import {
	estimateTokens,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	JOB_ACTIVITY_EVENT,
	JOB_FINISHED_EVENT,
	isTerminalJobStatus,
	type JobActivity,
	type JobFinished,
} from "./jobs/contracts.ts";
import {
	activityLabel,
	LiveActions,
	INLINE_ACTIVITY_EVENT,
	QUIET_TOOL_NAMES,
	type InlineActivity,
} from "./lib/live-actions.ts";
import {
	getBottomPanel,
	BOTTOM_PANEL_SECTION_ORDER,
	type BottomPanelSectionHandle,
} from "./lib/tui/bottom-panel.ts";
import { Type } from "typebox";
import { Container, truncateToWidth, wrapTextWithAnsi, Text } from "@earendil-works/pi-tui";
import { PROCESS_ANIMATION_FRAME_INTERVAL_MS } from "./lib/animation-coordinator.ts";
import {
	isInternalWake,
	silentWakeReceipts,
	isNoopAssistantEntry,
	sessionEntries,
} from "./subagent/wake-turn.ts";

const FLOWER = "✻";
export const WORKING_FRAMES = ["·", "✢", "✳", "✶", FLOWER, "✽", FLOWER, "✶", "✳", "✢"];
export const WORKING_FRAME_INTERVAL_MS = PROCESS_ANIMATION_FRAME_INTERVAL_MS;

function workingIndicator(ui: ExtensionContext["ui"]) {
	// Pi renders custom frames verbatim, without applying its default spinner color.
	return {
		frames: WORKING_FRAMES.map((frame) => ui.theme.fg("accent", frame)),
		intervalMs: WORKING_FRAME_INTERVAL_MS,
	};
}

export const JOB_OUTCOME_ENTRY_TYPE = "foreman-job-outcome";
export const ACTIVITY_ENTRY_TYPE = "announce-step-activity";
export const WORKING_PHASE = "Working";

export type ActivityStatus = "completed" | "failed" | "aborted";

const LEGACY_ANNOUNCEMENT_ENTRY_TYPE = "announce-step-duration";
const LEGACY_ANNOUNCEMENT_UPDATE_ENTRY_TYPE = "announce-step-duration-update";
const STEP_TOOL = "announce_step";
const hiddenStep = {
	renderShell: "self" as const,
	renderCall: () => new Container(),
	renderResult: () => new Container(),
};
const ACTIVITY_STATUS_KEY = "working";
const CHAT_PADDING = 1;
const ACTIVITY_TIMER_INTERVAL_MS = 1000;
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

interface AnnouncementEntry {
	runId: string;
	step: string;
	durationMs: number;
	completed?: boolean;
	receivedTokens?: number;
	toolCount?: number;
	changedFiles?: string[];
}

export interface ActivityEntry {
	jobIds?: string[];
	completedAt?: string;
	phase: typeof WORKING_PHASE;
	durationMs: number;
	status: ActivityStatus;
	receivedTokens: number;
	toolCount: number;
	changedFiles: string[];
}

interface ActiveRun extends TokenCounters {
	step?: string;
	startedAt: number;
	pausedDurationMs: number;
	uiPromptStartedAt?: number;
	toolCount: number;
	changedFiles: Set<string>;
	seenToolIds: Set<string>;
	pendingEdits: Map<string, string>;
	receiptAppended: boolean;
}

function displayStep(step: string): string {
	return `${step.trim().replace(/[.!?…]+$/, "")}...`;
}

function formatDuration(durationMs: number): string {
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

export function completionLabel(durationMs: number, timestamp: string): string {
	const finished = Date.parse(timestamp);
	const elapsed = `${FLOWER} Worked for ${formatDuration(durationMs)}`;
	if (!Number.isFinite(finished)) return elapsed;
	return `${elapsed} · done ${completionClock.format(finished).replace(/\s+/g, " ")}`;
}

function formatTokenCount(tokens: number): string {
	const rounded = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0));
	if (rounded < 1000) return String(rounded);
	if (rounded < 10_000) return `${(rounded / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	const thousands = Math.round(rounded / 1000);
	if (thousands < 1000) return `${thousands}k`;
	return `${Math.round(rounded / 100_000) / 10}M`;
}

function countLabel(count: number, singular: string, plural: string): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

function formatLiveSlice(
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

/** Format a compact activity line, retaining the legacy rendering shape. */
export function formatSlice(
	step: string,
	durationMs: number,
	receivedTokens?: number,
	activity?: SliceActivity,
): string {
	return formatLiveSlice(step, durationMs, receivedTokens, activity);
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

export function workingDetails(counters: TokenCounters, elapsed: number, effort: string) {
	const received = formatTokenCount(tokenTotal(counters));
	const sent = formatTokenCount(counters.sentTokens + counters.currentSentEstimate);
	return `(${formatDuration(elapsed)} · ↓ ${received} tokens · ↑ ${sent} tokens · ${effort} effort)`;
}

export function renderActivityTree(
	actions: LiveActions,
	width: number,
	theme: ExtensionContext["ui"]["theme"],
	step?: string,
) {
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

function createActiveRun(startedAt: number): ActiveRun {
	return {
		startedAt,
		pausedDurationMs: 0,
		toolCount: 0,
		changedFiles: new Set(),
		seenToolIds: new Set(),
		pendingEdits: new Map(),
		receiptAppended: false,
		...createTokenCounters(),
	};
}

function tokenTotal(counters: TokenCounters): number {
	return counters.receivedTokens + counters.currentReceivedEstimate;
}

function activeDuration(run: ActiveRun, now: number): number {
	const currentPause =
		run.uiPromptStartedAt === undefined ? 0 : Math.max(0, now - run.uiPromptStartedAt);
	return Math.max(0, now - run.startedAt - run.pausedDurationMs - currentPause);
}

function safeNumber(value: unknown): number | undefined {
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

function safeWorkingMessage(context: ExtensionContext | undefined, message: string): void {
	if (!context || (context.mode !== "tui" && context.mode !== "rpc")) return;
	try {
		const themed = context.ui.theme?.fg("muted", message) ?? message;
		if (context.mode === "tui") {
			const label = `${WORKING_PHASE}…`;
			context.ui.setWorkingMessage(`${context.ui.theme?.fg("accent", label) ?? label} ${themed}`);
		} else context.ui.setStatus(ACTIVITY_STATUS_KEY, themed);
	} catch {
		// Activity visibility must never interrupt the agent lifecycle.
	}
}

function clearWorkingMessage(context: ExtensionContext | undefined): void {
	if (!context || (context.mode !== "tui" && context.mode !== "rpc")) return;
	try {
		if (context.mode === "tui") context.ui.setWorkingMessage();
		else context.ui.setStatus(ACTIVITY_STATUS_KEY, undefined);
	} catch {
		// Stale or limited UI contexts are safe no-ops for passive activity.
	}
}

function legacyEntryData(entry: unknown): AnnouncementEntry | undefined {
	if (!isRecord(entry) || !isRecord(entry.data)) return undefined;
	return entry.data as unknown as AnnouncementEntry;
}

function activityEntryData(entry: unknown): ActivityEntry | undefined {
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

function isTerminalAssistantMessage(message: unknown): boolean {
	if (!isRecord(message)) return false;
	return message.stopReason === "stop" || message.stopReason === "length";
}

function reconcileLegacyEntries(ctx: ExtensionContext): void {
	const entries = sessionEntries(ctx);
	const updates = new Map<string, AnnouncementEntry>();
	for (const entry of entries) {
		if (!isRecord(entry) || entry.type !== "custom") continue;
		if (entry.customType !== LEGACY_ANNOUNCEMENT_UPDATE_ENTRY_TYPE) continue;
		const data = legacyEntryData(entry);
		if (data?.runId) updates.set(data.runId, data);
	}
	for (const entry of entries) {
		if (!isRecord(entry) || entry.type !== "custom") continue;
		if (entry.customType !== LEGACY_ANNOUNCEMENT_ENTRY_TYPE) continue;
		const data = legacyEntryData(entry);
		const update = data?.runId ? updates.get(data.runId) : undefined;
		if (!data || !update) continue;
		try {
			Object.assign(data, update);
		} catch {
			// A malformed or frozen historical entry should remain renderable as-is.
		}
	}
}

export default function announceStepExtension(pi: ExtensionAPI): void {
	let activeRun: ActiveRun | undefined;
	let stepRegistered = false;
	// History can render before session_start registers the interactive tool.
	pi.registerToolRenderer((name, next) => (name === STEP_TOOL ? hiddenStep : next()));
	let sliceTimer: ReturnType<typeof setInterval> | undefined;
	let workingContext: ExtensionContext | undefined;
	let hiddenReceipts = new Set<string>();
	let internalWake = false;

	const runClock = () => (activeRun ? activeDuration(activeRun, Date.now()) : 0);
	let actions = new LiveActions(runClock);
	let anchor: string | undefined;
	let idleTree: BottomPanelSectionHandle | undefined;
	const removeIdleTree = () => {
		idleTree?.remove();
		idleTree = undefined;
	};
	// Text may be commentary followed by more tools. Collapse visually first;
	// persist only when Pi confirms this is the final answer.
	let collapsed: { durationMs: number; completedAt: string } | undefined;
	let activeJobs = new Set<string>();
	const announcedJobs = new Set<string>();
	const jobSuffix = (count: number) =>
		count ? ` · ${countLabel(count, "job", "jobs")} running` : "";
	let stopJobEvents: (() => void) | undefined;

	const renderTree: InlineActivity["render"] = (width, theme) => {
		if (activeRun?.uiPromptStartedAt !== undefined || !actions.hasRows || width < 1) return [];
		if (collapsed && !activeRun?.toolCount) return [];
		if (collapsed)
			return [
				truncateToWidth(
					` ${theme.fg("muted", completionLabel(collapsed.durationMs, collapsed.completedAt) + jobSuffix(activeJobs.size))}`,
					width,
					"…",
				),
			];
		// Pi's native working loader already requests frames every 100 ms.
		// Use that redraw cycle instead of starting another animation timer.
		if (activeJobs.size && actions.canYieldToJobs) return [];
		return renderActivityTree(actions, width, theme, activeRun?.step);
	};

	// Pi displays pending steering and follow-ups after transcript components,
	// before its working indicator. Reuse one quiet tool slot, not a session entry.
	const attachTree = (id: string, name: string) => {
		if (collapsed && name !== STEP_TOOL) clearTree();
		if (anchor || !id || !QUIET_TOOL_NAMES.has(name)) return;
		removeIdleTree();
		anchor = id;
		pi.events.emit(INLINE_ACTIVITY_EVENT, {
			toolCallId: id,
			render: renderTree,
		} satisfies InlineActivity);
	};
	const clearTree = () => {
		removeIdleTree();
		if (anchor) pi.events.emit(INLINE_ACTIVITY_EVENT, undefined);
		anchor = undefined;
		collapsed = undefined;
		actions = new LiveActions(runClock);
	};

	const stopSliceTimer = (): void => {
		if (sliceTimer !== undefined) clearInterval(sliceTimer);
		sliceTimer = undefined;
	};

	const updateWorkingLine = (now = Date.now()): void => {
		if (!activeRun || activeRun.uiPromptStartedAt !== undefined) return;
		if (workingContext?.mode === "tui") {
			safeWorkingMessage(
				workingContext,
				workingDetails(activeRun, activeDuration(activeRun, now), pi.getThinkingLevel()),
			);
			return;
		}
		safeWorkingMessage(
			workingContext,
			formatLiveSlice(WORKING_PHASE, activeDuration(activeRun, now), tokenTotal(activeRun), {
				toolCount: activeRun.toolCount,
				changedFiles: [...activeRun.changedFiles],
			}),
		);
	};

	// The tool description is the only model instruction. No extra prompt or
	// provider request; let Pi batch this with the first tool of the phase.
	const registerStep = (): void => {
		if (stepRegistered) return;
		pi.registerTool({
			name: STEP_TOOL,
			label: "Progress",
			exposure: "model-only",
			description:
				"Long tasks: show 2-5 words of progress per major phase. Batch with real work, never call alone.",
			parameters: Type.Object({ step: Type.String({ maxLength: 64 }) }),
			async execute(_id, { step }, signal) {
				const label = activityLabel(step);
				if (activeRun && label && !signal?.aborted) {
					activeRun.step = label;
					updateWorkingLine();
				}
				return { content: [{ type: "text", text: "ok" }], details: undefined };
			},
			...hiddenStep,
		});
		stepRegistered = true;
	};

	const startSliceTimer = (): void => {
		if (
			sliceTimer !== undefined ||
			!activeRun ||
			activeRun.uiPromptStartedAt !== undefined ||
			!workingContext ||
			(workingContext.mode !== "tui" && workingContext.mode !== "rpc")
		)
			return;
		const tenths = workingContext.mode === "tui" && runClock() < 1000;
		sliceTimer = setInterval(
			() => {
				if (tenths && runClock() >= 1000) {
					stopSliceTimer();
					startSliceTimer();
				}
				try {
					updateWorkingLine();
				} catch {
					// Status updates are best-effort and must not surface as agent errors.
				}
			},
			tenths ? 100 : ACTIVITY_TIMER_INTERVAL_MS,
		);
	};

	const ensureRun = (now: number): ActiveRun => {
		if (!activeRun) activeRun = createActiveRun(now);
		return activeRun;
	};

	const appendActivity = (run: ActiveRun, completedAt = Date.now()): void => {
		if (!run.toolCount || run.receiptAppended) return;
		run.receiptAppended = true;
		try {
			pi.appendEntry<ActivityEntry>(ACTIVITY_ENTRY_TYPE, {
				phase: WORKING_PHASE,
				durationMs: activeDuration(run, completedAt),
				...collapsed,
				...(activeJobs.size ? { jobIds: [...activeJobs] } : {}),
				status: "completed",
				receivedTokens: tokenTotal(run),
				toolCount: run.toolCount,
				changedFiles: [...run.changedFiles],
			});
		} catch {
			// A persistence failure must not turn passive tracking into a run failure.
		}
	};

	const finishActiveRun = (): void => {
		if (!activeRun) return;
		activeRun.seenToolIds.clear();
		activeRun = undefined;
	};

	const clearRuntime = (): void => {
		const context = workingContext;
		finishActiveRun();
		clearTree();
		stopSliceTimer();
		clearWorkingMessage(context);
		workingContext = undefined;
	};

	pi.registerEntryRenderer<AnnouncementEntry>(
		LEGACY_ANNOUNCEMENT_ENTRY_TYPE,
		(entry, _options, theme) => {
			const data = entry.data;
			if (!data || typeof data.step !== "string" || typeof data.durationMs !== "number")
				return undefined;
			return {
				render(width: number) {
					if (data.completed === false) return [];
					const receivedTokens =
						typeof data.receivedTokens === "number" ? data.receivedTokens : undefined;
					return new Text(
						theme.fg("muted", formatSlice(data.step, data.durationMs, receivedTokens, data)),
						CHAT_PADDING,
						0,
					).render(width);
				},
				invalidate() {},
			};
		},
	);
	pi.registerEntryRenderer<AnnouncementEntry>(
		LEGACY_ANNOUNCEMENT_UPDATE_ENTRY_TYPE,
		() => new Container(),
	);
	pi.registerEntryRenderer<JobFinished>(JOB_OUTCOME_ENTRY_TYPE, (entry, { expanded }, theme) => {
		// Older sessions persisted a separate entry for every completion.
		if (!expanded) return undefined;
		const job = entry.data;
		if (!job || !isTerminalJobStatus(job.status)) return undefined;
		const ok = job.status === "completed";
		const result = job.status.replace("_", " ");
		const label = activityLabel(job.label) || "Background command";
		const duration = job.durationMs < 100 ? "<0.1s" : `${(job.durationMs / 1000).toFixed(1)}s`;
		return new Text(
			theme.fg(ok ? "success" : "error", ok ? "✓" : "✗") +
				theme.fg("muted", ` ${label} ${result} · ${duration}`),
			CHAT_PADDING,
			0,
		);
	});
	pi.registerEntryRenderer<ActivityEntry>(ACTIVITY_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const data = activityEntryData(entry);
		if (!data || !data.toolCount || hiddenReceipts.has(entry.id)) return undefined;
		// Pi adds a spacer for any mounted entry, even one that renders zero lines.
		if (!expanded && data.status !== "completed") return undefined;
		const label = expanded
			? formatSlice(data.phase, data.durationMs, data.receivedTokens, data)
			: completionLabel(data.durationMs, data.completedAt ?? entry.timestamp);
		if (expanded || !data.jobIds?.length)
			return new Text(theme.fg("muted", label), CHAT_PADDING, 0);
		const ids = data.jobIds;
		return {
			render(width: number) {
				const running = ids.filter((id) => activeJobs.has(id)).length;
				return new Text(theme.fg("muted", label + jobSuffix(running)), CHAT_PADDING, 0).render(
					width,
				);
			},
			invalidate() {},
		};
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (event.toolName === STEP_TOOL) return;
		if (ctx) workingContext = ctx;
		const run = ensureRun(Date.now());
		const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
		if (toolCallId && run.seenToolIds.has(toolCallId)) return;
		if (toolCallId) run.seenToolIds.add(toolCallId);
		run.toolCount = Math.min(MAX_TOOL_COUNT, run.toolCount + 1);
		const path = pathFromToolEvent(event.toolName, event.args);
		if (path && toolCallId) run.pendingEdits.set(toolCallId, path);
		if (ctx?.mode === "tui" && toolCallId) {
			attachTree(toolCallId, event.toolName);
			actions.start(event);
		}
		updateWorkingLine();
		startSliceTimer();
	});

	pi.on("tool_call", (event, ctx) => {
		// Pi has mounted the tool by this point, even without streaming deltas.
		if (ctx.mode === "tui" && anchor && !event.parentToolCallId)
			return actions.waitForFrame(event.toolCallId);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!activeRun || event.toolName === STEP_TOOL) return;
		const path = activeRun.pendingEdits.get(event.toolCallId);
		activeRun.pendingEdits.delete(event.toolCallId);
		if (path && !event.isError && activeRun.changedFiles.size < MAX_CHANGED_FILES) {
			activeRun.changedFiles.add(path);
		}
		if (ctx) workingContext = ctx;
		actions.end(event);
		updateWorkingLine();
	});

	pi.on("before_provider_request", (_event, ctx) => {
		if (!activeRun) return;
		if (ctx) workingContext = ctx;
		activeRun.currentReceivedEstimate = 0;
		activeRun.streamedCharacters = 0;
		if (ctx?.mode === "tui")
			activeRun.currentSentEstimate = safeNumber(ctx.getContextUsage()?.tokens) ?? 0;
		updateWorkingLine();
	});

	pi.on("agent_start", (_event, ctx) => {
		workingContext = ctx;
		internalWake = !activeRun && isInternalWake(sessionEntries(ctx));
		if (internalWake) return;
		ensureRun(Date.now());
		updateWorkingLine();
		startSliceTimer();
	});

	pi.on("message_start", (event, ctx) => {
		if (event.message.role === "assistant" && actions.allFinished) {
			actions.beginMessage();
			if (activeRun) activeRun.step = undefined;
		}
		// A queued message is not a boundary until Pi actually delivers it.
		if (event.message.role !== "user") return;
		internalWake = false;
		if (!activeRun) return;
		if (activeRun.toolCount || activeRun.receiptAppended || anchor) {
			if (activeRun.toolCount) appendActivity(activeRun);
			clearTree();
			activeRun = createActiveRun(Date.now());
			workingContext = ctx;
			updateWorkingLine();
		}
	});

	pi.on("message_update", (event, ctx) => {
		if (!activeRun || event.message.role !== "assistant") return;
		if (ctx) workingContext = ctx;
		const delta = event.assistantMessageEvent;
		if (ctx?.mode === "tui" && Array.isArray(event.message.content)) {
			// Providers can coalesce several tool calls into one partial message.
			// Observe all file slots, not only the block named by this delta.
			for (const [index, part] of event.message.content.entries()) {
				if (part.type !== "toolCall" || !part.id || activeRun.seenToolIds.has(part.id)) continue;
				if (
					delta &&
					"contentIndex" in delta &&
					delta.contentIndex !== index &&
					part.name !== "edit" &&
					part.name !== "write"
				)
					continue;
				attachTree(part.id, part.name);
				if (part.name === STEP_TOOL)
					activeRun.step = activityLabel(part.arguments?.step) || activeRun.step;
				else
					actions.preview(
						part.id,
						part.name,
						part.arguments,
						delta?.type === "toolcall_end" && delta.contentIndex === index,
					);
			}
			if (
				(anchor || idleTree) &&
				!collapsed &&
				actions.allFinished &&
				((!internalWake && delta?.type === "text_start") ||
					event.message.content.some((part) => part.type === "text" && part.text.trim()))
			) {
				const now = Date.now();
				removeIdleTree();
				collapsed = {
					durationMs: activeDuration(activeRun, now),
					completedAt: new Date(now).toISOString(),
				};
			}
		}
		updateTokens(activeRun, event.message, delta);
		updateWorkingLine();
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const noOpHiddenWake =
			ctx &&
			isTerminalAssistantMessage(event.message) &&
			isNoopAssistantEntry({ type: "message", message: event.message }) &&
			(internalWake || isInternalWake(sessionEntries(ctx)));
		if (noOpHiddenWake) {
			if (activeRun) activeRun.receiptAppended = true;
			clearTree();
			return { message: { ...event.message, content: [] } };
		}
		if (!activeRun) return;
		if (ctx) workingContext = ctx;
		finishTokens(activeRun, event.message);
		// Pi inserts custom entries emitted during message_end immediately before
		// the still-mounted streaming assistant component.
		if (isTerminalAssistantMessage(event.message)) {
			appendActivity(activeRun);
			clearTree();
		}
		updateWorkingLine();
	});

	pi.on("agent_end", (_event, ctx) => {
		if (!activeRun) return;
		if (ctx) workingContext = ctx;
		updateWorkingLine();
	});

	pi.on("ui_prompt_start", (_event, ctx) => {
		if (!activeRun || activeRun.uiPromptStartedAt !== undefined) return;
		if (ctx) workingContext = ctx;
		activeRun.uiPromptStartedAt = Date.now();
		stopSliceTimer();
		clearWorkingMessage(workingContext);
	});

	pi.on("ui_prompt_end", (_event, ctx) => {
		if (!activeRun || activeRun.uiPromptStartedAt === undefined) return;
		const now = Date.now();
		activeRun.pausedDurationMs += Math.max(0, now - activeRun.uiPromptStartedAt);
		activeRun.uiPromptStartedAt = undefined;
		if (ctx) workingContext = ctx;
		updateWorkingLine(now);
		startSliceTimer();
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (ctx) workingContext = ctx;
		clearRuntime();
	});

	pi.on("session_start", (_event, ctx) => {
		// Normally session_shutdown has already run. This guard also makes a
		// direct replacement event safe and prevents a stale timer from surviving.
		if (activeRun || sliceTimer !== undefined || workingContext) clearRuntime();
		stopJobEvents?.();
		if (ctx.mode === "tui") {
			registerStep();
			ctx.ui.setWorkingIndicator(workingIndicator(ctx.ui));
			const stopActivity = pi.events.on(JOB_ACTIVITY_EVENT, (data) => {
				activeJobs = new Set((data as JobActivity).ids);
			});
			const stopOutcomes = pi.events.on(JOB_FINISHED_EVENT, (data) => {
				const job = data as JobFinished;
				if (!job?.jobId || !isTerminalJobStatus(job.status) || announcedJobs.has(job.jobId)) return;
				announcedJobs.add(job.jobId);
				actions.finishJob(job);
				// Between turns there is no inline tool slot. Move this same tree
				// into the shared panel until a tool or response takes its place.
				if (!anchor && !collapsed) {
					workingContext ??= ctx;
					idleTree ??= getBottomPanel(ctx).registerSection("activity-tree", {
						order: BOTTOM_PANEL_SECTION_ORDER.actions,
						maxLines: 6,
						render: renderTree,
					});
					idleTree.update();
				}
			});
			stopJobEvents = () => {
				stopActivity();
				stopOutcomes();
				activeJobs.clear();
				announcedJobs.clear();
			};
		}
		hiddenReceipts = silentWakeReceipts(sessionEntries(ctx), ACTIVITY_ENTRY_TYPE);
		reconcileLegacyEntries(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		stopJobEvents?.();
		stopJobEvents = undefined;
		if (ctx) workingContext = ctx;
		clearRuntime();
	});
}
