import {
	ACTIVITY_ENTRY_TYPE,
	activityEntryData,
	answerDivider,
	CHAT_PADDING,
	ActivityRun,
	ActivityTree,
	WORKING_FRAMES,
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
	progressLabel,
	INLINE_ACTIVITY_EVENT,
	isQuietTool,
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
const DEFAULT_LIVE_LABEL = "Waiting";
const MODEL_DELAY_MS = { Waiting: 500, Thinking: 0, Responding: 300 };
const THINKING_HOLD_MS = 800;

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
	state = DEFAULT_LIVE_LABEL,
): void {
	if (!context || (context.mode !== "tui" && context.mode !== "rpc")) return;
	try {
		if (context.mode === "tui") {
			const label = `${state.replace(/[.!?…]+$/, "") || DEFAULT_LIVE_LABEL}…`;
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
	type ModelPhase = { since: number; phase: keyof typeof MODEL_DELAY_MS };
	let intent: { label: string; since: number } | undefined;
	let modelActivity: ModelPhase | undefined;
	let visiblePhase: ModelPhase | undefined;
	let phaseTimer: ReturnType<typeof setTimeout> | undefined;
	const cancelPhaseTimer = () => {
		clearTimeout(phaseTimer);
		phaseTimer = undefined;
	};
	const clearModelActivity = () => {
		cancelPhaseTimer();
		modelActivity = undefined;
		visiblePhase = undefined;
	};
	let hiddenReceipts = new Set<string>();
	let internalWake = false;

	const runClock = () => (activeRun ? activeRun.elapsed() : 0);
	let actions = new ActivityTree(runClock, "foreground");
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
		if (anchor || !id || !isQuietTool(name)) return;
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
		actions = new ActivityTree(runClock, "foreground");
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

	// Keep the last label and its clock together until the next phase is stable.
	const refreshModelPhase = (total: number): void => {
		if (!modelActivity || modelActivity.phase === visiblePhase?.phase) return;
		const readyAt = Math.max(
			modelActivity.since + MODEL_DELAY_MS[modelActivity.phase],
			visiblePhase?.phase === "Thinking" ? visiblePhase.since + THINKING_HOLD_MS : 0,
		);
		if (total >= readyAt) {
			cancelPhaseTimer();
			visiblePhase = modelActivity;
		} else if (phaseTimer === undefined) {
			phaseTimer = setTimeout(() => {
				phaseTimer = undefined;
				refreshWorkingLine();
			}, readyAt - total);
		}
	};

	const updateWorkingLine = (now = Date.now()): void => {
		if (!activeRun || activeRun.paused) return;
		if (workingContext?.mode === "tui") {
			const total = activeRun.elapsed(now);
			refreshModelPhase(total);
			const phase = visiblePhase?.phase === "Responding" ? undefined : intent;
			const elapsed = total - (phase?.since ?? visiblePhase?.since ?? 0);
			const state = phase?.label ?? visiblePhase?.phase;
			const details = total - elapsed >= 1000 ? [`${formatDuration(total)} total`] : [];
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
				"Announce high-level intent in 2–4 words when a phase starts or changes. Batch with real work, never alone; use tool labels for individual operations.",
			parameters: Type.Object({ step: Type.String() }),
			async execute(_id, { step }, signal) {
				const label = progressLabel(step);
				if (activeRun && label && !signal?.aborted && intent?.label !== label) {
					intent = { label, since: runClock() };
					updateWorkingLine();
				}
				return { content: [{ type: "text", text: "ok" }], details: undefined };
			},
			...hiddenStep,
		});
		stepRegistered = true;
	};

	const refreshWorkingLine = (): void => {
		try {
			updateWorkingLine();
		} catch {
			// Status updates are best-effort and must not surface as agent errors.
		}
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
				refreshWorkingLine();
			},
			tenths ? 100 : ACTIVITY_TIMER_INTERVAL_MS,
		);
	};

	const ensureRun = (now: number): ActivityRun => {
		if (!activeRun) activeRun = new ActivityRun(now);
		return activeRun;
	};

	const appendActivity = (run: ActivityRun, beforeAnswer: boolean): void => {
		if (!run.toolCount || run.receiptAppended) return;
		run.receiptAppended = true;
		try {
			pi.appendEntry<ActivityEntry>(ACTIVITY_ENTRY_TYPE, {
				...run.summary(),
				...(beforeAnswer ? { beforeAnswer: true } : {}),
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
		intent = undefined;
		clearModelActivity();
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
		if (expanded) return new Text(theme.fg("muted", label), CHAT_PADDING, 0);
		const suffix = () => jobSuffix(data.jobIds?.filter((id) => activeJobs.has(id)).length ?? 0);
		if (data.beforeAnswer) return answerDivider(data, entry.timestamp, theme, CHAT_PADDING, suffix);
		// Older receipts were persisted after the answer. Keep them as footers.
		return {
			render(width: number) {
				return new Text(theme.fg("muted", label + suffix()), CHAT_PADDING, 0).render(width);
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
			clearModelActivity();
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
			isQuietTool(event.toolName)
		)
			return actions.waitForFrame(event.toolCallId);
	});

	pi.on("tool_execution_update", (event, ctx) => {
		if (ctx.mode !== "tui" || event.parentToolCallId || !activeRun || event.toolName !== "bash")
			return;
		if (actions.markBashRunning(event.toolCallId)) {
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

	const setModelPhase = (phase: ModelPhase["phase"]): void => {
		if (modelActivity?.phase === phase) return;
		cancelPhaseTimer();
		modelActivity = { since: runClock(), phase };
		if (!visiblePhase && phase === DEFAULT_LIVE_LABEL) visiblePhase = modelActivity;
	};
	const waitForModel = (ctx: ExtensionContext): void => {
		if (ctx?.mode === "tui" && activeRun) setModelPhase("Waiting");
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
		intent = undefined;
		clearModelActivity();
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
		if (intent || activeRun.toolCount || activeRun.receiptAppended || anchor) {
			intent = undefined;
			clearTree();
			clearModelActivity();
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
			// Pi marks final-answer text as stop while commentary is still pending.
			// Without that signal, retain the announced intent until settlement.
			if (intent) {
				if (delta?.type === "text_delta" && delta.delta && event.message.stopReason === "stop")
					setModelPhase("Responding");
			} else if (modelActivity) {
				if (delta?.type === "thinking_start" || delta?.type === "thinking_delta")
					setModelPhase("Thinking");
				else if (delta?.type === "thinking_end" && modelActivity.phase === "Thinking")
					setModelPhase("Waiting");
				else if (delta?.type === "text_delta" && delta.delta) setModelPhase("Responding");
			}
			previewAssistant(event.message.content, delta);
		}
		updateTokens(activeRun.tokens, event.message, delta);
		updateWorkingLine();
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		// Keep the final label until settlement.
		if (isTerminalAssistantMessage(event.message)) {
			cancelPhaseTimer();
			modelActivity = undefined;
		} else clearModelActivity();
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
		if (isTerminalAssistantMessage(event.message)) {
			clearTree();
			// Pi inserts custom entries before the streaming component and then persists
			// the finalized assistant message. Live and restored order therefore agree.
			if (ctx?.mode === "tui") appendActivity(activeRun, true);
		}
		updateWorkingLine();
	});

	// RPC child history associates the receipt with the preceding persisted message.
	pi.on("turn_end", ({ message }) => {
		if (activeRun && workingContext?.mode !== "tui" && isTerminalAssistantMessage(message))
			appendActivity(activeRun, false);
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
		cancelPhaseTimer();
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
