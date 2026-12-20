import {
	ACTIVITY_ENTRY_TYPE,
	activityEntryData,
	CHAT_PADDING,
	ActivityRun,
	ActivityTree,
	WORKING_FRAMES,
	WORKING_PHASE,
	countLabel,
	formatDuration,
	formatSlice,
	receiptLabel,
	workingDetails,
	finishTokens,
	updateTokens,
	isRecord,
	isTerminalAssistantMessage,
	safeNumber,
	type ActivityEntry,
} from "./lib/conversation-activity.ts";
export {
	ACTIVITY_ENTRY_TYPE,
	WORKING_FRAMES,
	WORKING_PHASE,
	formatSlice,
	type ActivityEntry,
	type ActivityStatus,
} from "./lib/conversation-activity.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	JOB_ACTIVITY_EVENT,
	JOB_FINISHED_EVENT,
	isTerminalJobStatus,
	type JobActivity,
	type JobFinished,
} from "./jobs/contracts.ts";
import {
	activityLabel,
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
import { Container, Text } from "@earendil-works/pi-tui";
import { PROCESS_ANIMATION_FRAME_INTERVAL_MS } from "./lib/animation-coordinator.ts";
import {
	isInternalWake,
	silentWakeReceipts,
	isNoopAssistantEntry,
	sessionEntries,
} from "./subagent/wake-turn.ts";

export const WORKING_FRAME_INTERVAL_MS = PROCESS_ANIMATION_FRAME_INTERVAL_MS;

function workingIndicator(ui: ExtensionContext["ui"]) {
	// Pi renders custom frames verbatim, without applying its default spinner color.
	return {
		frames: WORKING_FRAMES.map((frame) => ui.theme.fg("accent", frame)),
		intervalMs: WORKING_FRAME_INTERVAL_MS,
	};
}

export const JOB_OUTCOME_ENTRY_TYPE = "foreman-job-outcome";

const LEGACY_ANNOUNCEMENT_ENTRY_TYPE = "announce-step-duration";
const LEGACY_ANNOUNCEMENT_UPDATE_ENTRY_TYPE = "announce-step-duration-update";
const STEP_TOOL = "announce_step";
const hiddenStep = {
	renderShell: "self" as const,
	renderCall: () => new Container(),
	renderResult: () => new Container(),
};
const ACTIVITY_STATUS_KEY = "working";
const ACTIVITY_TIMER_INTERVAL_MS = 1000;

interface AnnouncementEntry {
	runId: string;
	step: string;
	durationMs: number;
	completed?: boolean;
	receivedTokens?: number;
	toolCount?: number;
	changedFiles?: string[];
}

function safeWorkingMessage(
	context: ExtensionContext | undefined,
	message: string,
	state = WORKING_PHASE,
): void {
	if (!context || (context.mode !== "tui" && context.mode !== "rpc")) return;
	try {
		if (context.mode === "tui") {
			const label = `${state.replace(/[.!?…]+$/, "") || WORKING_PHASE}…`;
			const title = context.ui.theme?.fg("accent", label) ?? label;
			context.ui.setWorkingMessage(
				message ? `${title} ${context.ui.theme?.fg("muted", message) ?? message}` : title,
			);
		} else
			context.ui.setStatus(ACTIVITY_STATUS_KEY, context.ui.theme?.fg("muted", message) ?? message);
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
	let activeRun: ActivityRun | undefined;
	let stepRegistered = false;
	// History can render before session_start registers the interactive tool.
	pi.registerToolRenderer((name, next) => (name === STEP_TOOL ? hiddenStep : next()));
	let sliceTimer: ReturnType<typeof setInterval> | undefined;
	let workingContext: ExtensionContext | undefined;
	let modelActivity: { since: number; replying?: boolean } | undefined;
	let hiddenReceipts = new Set<string>();
	let internalWake = false;

	const runClock = () => (activeRun ? activeRun.elapsed() : 0);
	let actions = new ActivityTree(runClock);
	let anchor: string | undefined;
	let idleTree: BottomPanelSectionHandle | undefined;
	const removeIdleTree = () => {
		idleTree?.remove();
		idleTree = undefined;
	};
	let activeJobs = new Set<string>();
	const announcedJobs = new Set<string>();
	const jobSuffix = (count: number) =>
		count ? ` · ${countLabel(count, "job", "jobs")} running` : "";
	let stopJobEvents: (() => void) | undefined;

	const renderTree: InlineActivity["render"] = (width, theme) => {
		if (activeRun?.paused || !actions.hasRows || width < 1) return [];
		// Pi's native working loader already requests frames every 100 ms.
		// Use that redraw cycle instead of starting another animation timer.
		if (activeJobs.size && actions.canYieldToJobs) return [];
		return actions.renderTree(width, theme);
	};

	// Pi displays pending steering and follow-ups after transcript components,
	// before its working indicator. Reuse one quiet tool slot, not a session entry.
	const attachTree = (id: string, name: string) => {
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
		actions = new ActivityTree(runClock);
	};

	const previewAssistant = (
		content: AssistantMessage["content"],
		delta?: { type: string; contentIndex?: number },
	): void => {
		if (!activeRun || !Array.isArray(content)) return;
		if (
			(anchor || idleTree) &&
			actions.yieldsToText(content, !internalWake && delta?.type === "text_start")
		)
			clearTree();
		actions.previewMessage(content, activeRun, delta, attachTree);
	};

	const stopSliceTimer = (): void => {
		if (sliceTimer !== undefined) clearInterval(sliceTimer);
		sliceTimer = undefined;
	};

	const showsInlineTree = (ctx: ExtensionContext): boolean => {
		try {
			return !!anchor && !activeRun?.paused && !ctx.ui.getToolsExpanded();
		} catch {
			// Don't wait for a preview when the host's display state is unavailable.
			return false;
		}
	};

	const updateWorkingLine = (now = Date.now()): void => {
		if (!activeRun || activeRun.paused) return;
		if (workingContext?.mode === "tui") {
			const total = activeRun.elapsed(now);
			const tool = actions.status(!showsInlineTree(workingContext), actions.step);
			const elapsed = tool?.elapsed ?? (modelActivity ? total - modelActivity.since : total);
			const state =
				tool?.label ??
				(modelActivity && (modelActivity.replying ? "Responding" : "Waiting for model"));
			const details: string[] = [];
			if (tool?.watchingOutput) {
				details.push(
					tool.lastOutputAt === undefined
						? "no output yet"
						: `last output ${formatDuration(now - tool.lastOutputAt)} ago`,
				);
			}
			if (total - elapsed >= 1000) details.push(`${formatDuration(total)} total`);
			safeWorkingMessage(
				workingContext,
				workingDetails(activeRun.tokens, elapsed, pi.getThinkingLevel(), details),
				state,
			);
			return;
		}
		safeWorkingMessage(workingContext, receiptLabel(activeRun.summary(now), true, ""));
	};

	// This is a display hint, not a message or a separate orchestration turn.
	const registerStep = (): void => {
		if (stepRegistered) return;
		pi.registerTool({
			name: STEP_TOOL,
			label: "Progress",
			exposure: "model-only",
			description:
				"Set an optional 2-5 word fallback label for the activity display. This does not post a chat message. Batch with real work in the same response, never call alone.",
			parameters: Type.Object({ step: Type.String({ maxLength: 64 }) }),
			async execute(_id, { step }, signal) {
				const label = activityLabel(step);
				if (activeRun && label && !signal?.aborted) {
					actions.step = label;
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
			activeRun.paused ||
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

	const ensureRun = (now: number): ActivityRun => {
		if (!activeRun) activeRun = new ActivityRun(now);
		return activeRun;
	};

	const appendActivity = (run: ActivityRun, completedAt = Date.now()): void => {
		if (!run.toolCount || run.receiptAppended) return;
		run.receiptAppended = true;
		try {
			pi.appendEntry<ActivityEntry>(ACTIVITY_ENTRY_TYPE, {
				...run.summary(completedAt),
				...(activeJobs.size ? { jobIds: [...activeJobs] } : {}),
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
		modelActivity = undefined;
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
		const label = receiptLabel(data, expanded, entry.timestamp);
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
		const { toolCallId } = event;
		if (!run.startTool(toolCallId, event.toolName, event.args)) return;
		if (ctx?.mode === "tui" && toolCallId && !event.parentToolCallId) {
			modelActivity = undefined;
			attachTree(toolCallId, event.toolName);
			// Pi preflights a parallel batch before any command actually executes.
			actions.start(event, event.toolName === "bash" ? "queued" : "active");
		}
		updateWorkingLine();
		startSliceTimer();
	});

	pi.on("tool_call", (event, ctx) => {
		// Pi has mounted the tool by this point, even without streaming deltas.
		if (
			ctx.mode === "tui" &&
			showsInlineTree(ctx) &&
			!event.parentToolCallId &&
			QUIET_TOOL_NAMES.has(event.toolName)
		)
			return actions.waitForFrame(event.toolCallId);
	});

	pi.on("tool_execution_update", (event, ctx) => {
		if (ctx.mode !== "tui" || event.parentToolCallId || !activeRun) return;
		if (actions.updateBash(event)) {
			workingContext = ctx;
			updateWorkingLine();
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!activeRun || event.toolName === STEP_TOOL) return;
		if (ctx) workingContext = ctx;
		activeRun.endTool(event.toolCallId, event.isError);
		actions.end(event);
		updateWorkingLine();
	});

	const waitForModel = (ctx: ExtensionContext): void => {
		if (ctx?.mode === "tui" && activeRun) modelActivity ??= { since: runClock() };
	};
	pi.on("turn_start", (_event, ctx) => {
		if (!activeRun) return;
		waitForModel(ctx);
		updateWorkingLine();
	});

	pi.on("before_provider_request", (_event, ctx) => {
		if (!activeRun) return;
		if (ctx) workingContext = ctx;
		waitForModel(ctx);
		activeRun.tokens.currentReceivedEstimate = 0;
		activeRun.tokens.streamedCharacters = 0;
		if (ctx?.mode === "tui")
			activeRun.tokens.currentSentEstimate = safeNumber(ctx.getContextUsage()?.tokens) ?? 0;
		updateWorkingLine();
	});

	pi.on("agent_start", (_event, ctx) => {
		workingContext = ctx;
		modelActivity = undefined;
		internalWake = !activeRun && isInternalWake(sessionEntries(ctx));
		if (internalWake) return;
		ensureRun(Date.now());
		updateWorkingLine();
		startSliceTimer();
	});

	pi.on("message_start", (event, ctx) => {
		if (event.message.role === "assistant") {
			actions.beginMessage();
			if (ctx?.mode === "tui") previewAssistant(event.message.content);
		}
		// A queued message is not a boundary until Pi actually delivers it.
		if (event.message.role !== "user") return;
		internalWake = false;
		if (!activeRun) return;
		if (activeRun.toolCount || activeRun.receiptAppended || anchor) {
			clearTree();
			modelActivity = undefined;
			activeRun = new ActivityRun(Date.now());
			workingContext = ctx;
			updateWorkingLine();
		}
	});

	pi.on("message_update", (event, ctx) => {
		if (!activeRun || event.message.role !== "assistant") return;
		if (ctx) workingContext = ctx;
		const delta = event.assistantMessageEvent;
		if (ctx?.mode === "tui") {
			if (modelActivity && !modelActivity.replying && delta?.type === "text_delta" && delta.delta)
				modelActivity = { since: runClock(), replying: true };
			previewAssistant(event.message.content, delta);
		}
		updateTokens(activeRun.tokens, event.message, delta);
		updateWorkingLine();
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		modelActivity = undefined;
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
		// Buffered providers may deliver the whole batch only with the final message.
		if (ctx?.mode === "tui" && event.message.stopReason === "toolUse")
			previewAssistant(event.message.content, event);
		finishTokens(activeRun.tokens, event.message);
		if (isTerminalAssistantMessage(event.message)) clearTree();
		updateWorkingLine();
	});

	// At turn_end Pi has finalized and persisted the answer, so live and replay order agree.
	pi.on("turn_end", ({ message }) => {
		if (activeRun && isTerminalAssistantMessage(message)) appendActivity(activeRun);
	});

	pi.on("agent_end", (_event, ctx) => {
		if (!activeRun) return;
		if (ctx) workingContext = ctx;
		updateWorkingLine();
	});

	pi.on("ui_prompt_start", (event, ctx) => {
		if (!activeRun) return;
		if (ctx) workingContext = ctx;
		activeRun.pause();
		stopSliceTimer();
		if (ctx?.mode === "tui")
			safeWorkingMessage(
				ctx,
				"",
				event.kind === "confirm" ? "Waiting for approval" : "Waiting for input",
			);
		else clearWorkingMessage(workingContext);
	});

	pi.on("ui_prompt_end", (_event, ctx) => {
		if (!activeRun || !activeRun.paused) return;
		const now = Date.now();
		activeRun.resume(now);
		if (activeRun.paused) return;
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
				if (!anchor) {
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
