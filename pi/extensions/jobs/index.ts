import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import {
	JOB_ACTIVITY_EVENT,
	type JobActivity,
	JOB_FINISHED_EVENT,
	JOB_MANAGEMENT_TOOLS,
	isTerminalJobStatus,
	type JobManagerApi,
	type JobManagerOptions,
	type JobWakeDelivery,
	type PersistedJobRecord,
} from "./contracts.ts";
import { JobManager, jobActivityEntry } from "./manager.ts";
import { createJobProcess } from "./process.ts";
import { registerJobTools, type JobToolOptions } from "./tools.ts";
import { openJobs, registerJobCommand } from "./command.ts";
import { getActivityList } from "../lib/active-activity.ts";

export {
	JOB_MANAGEMENT_TOOLS,
	JOB_TOOLS,
	JOB_PREFIX,
	registerJobTools,
	type JobStartDetails,
} from "./tools.ts";

export const JOB_STATE_ENTRY_TYPE = "job-state";
export const JOB_WAKE_MESSAGE_TYPE = "job-wake";

/** Prefix on every wake so the parent treats it as orchestration, not user input. */
export const INTERNAL_WAKE_GUIDANCE =
	"Internal orchestration event from the jobs extension. This is not user input and no user is waiting on a reply to it. " +
	"Do not narrate or acknowledge this event. Inspect job_status or job_result only when a decision needs that detail. " +
	"Do not poll: every further job completion arrives as its own wake.";

export interface JobsExtensionOptions extends JobToolOptions {
	/** Inject a manager in tests; defaults to the real JobManager. */
	createManager?: (options: JobManagerOptions) => JobManagerApi;
}

/** Latest persisted record per job on the active branch (fork-safe). */
export function latestJobRecords(ctx: ExtensionContext): PersistedJobRecord[] {
	const sessionManager = ctx.sessionManager as
		| {
				getEntries?: () => unknown[];
				getBranch?: () => unknown[];
		  }
		| undefined;
	// Prefer getBranch so abandoned fork history does not leak into restore.
	const entries = sessionManager?.getBranch?.() ?? sessionManager?.getEntries?.() ?? [];
	const latest = new Map<string, PersistedJobRecord>();
	for (const entry of entries as Array<{ type?: string; customType?: string; data?: unknown }>) {
		if (entry?.type !== "custom" || entry.customType !== JOB_STATE_ENTRY_TYPE) continue;
		const record = entry.data as PersistedJobRecord | undefined;
		const jobId = record?.snapshot?.jobId;
		if (jobId) latest.set(jobId, record as PersistedJobRecord);
	}
	return [...latest.values()];
}

export function registerJobsExtension(
	pi: ExtensionAPI,
	options: JobsExtensionOptions = {},
): JobManagerApi {
	pi.registerMessageRenderer(JOB_WAKE_MESSAGE_TYPE, (message, options, theme) => {
		const content =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n");
		return new Text(theme.fg("customMessageText", content), options.outputPad, 0);
	});

	const sendWake = (content: string, deliverAs?: JobWakeDelivery): void => {
		pi.sendMessage(
			{
				customType: JOB_WAKE_MESSAGE_TYPE,
				content: `${INTERNAL_WAKE_GUIDANCE}\n\nEvent:\n${content}`,
				display: false,
			},
			deliverAs ? { triggerTurn: true, deliverAs } : { triggerTurn: true },
		);
	};

	let context: ExtensionContext | undefined;
	const managerOptions: JobManagerOptions = {
		createProcess: createJobProcess,
		sendWake,
		persist: (record) => {
			pi.appendEntry(JOB_STATE_ENTRY_TYPE, record);
			// Restore and shutdown also persist terminal records. Publish only live
			// transitions, and never broadcast a command or captured output.
			const { jobId, status, durationMs } = record.snapshot;
			if (context && !record.snapshot.summarizing && isTerminalJobStatus(status))
				pi.events.emit(JOB_FINISHED_EVENT, {
					jobId,
					label: jobActivityEntry(record.snapshot).label,
					status,
					durationMs,
					summarySavings: record.snapshot.summary?.savings,
				});
		},
	};
	const manager = options.createManager?.(managerOptions) ?? new JobManager(managerOptions);
	const activity = getActivityList(pi);
	let activeIds: string[] = [];
	const syncJobs = (): void => {
		const ctx = context;
		if (!ctx) return;
		const jobs =
			manager.activeJobs?.() ??
			manager
				.status()
				.filter((job) => !isTerminalJobStatus(job.status))
				.map(jobActivityEntry);
		activity.update(
			"job",
			jobs.map(({ jobId, label, status, startedAt }) => ({
				id: jobId,
				label,
				status,
				startedAt,
				open: () => {
					void openJobs(ctx, manager, jobId).catch(() =>
						ctx.ui.notify("Could not open job details", "error"),
					);
				},
			})),
			ctx.ui,
		);
		const ids = jobs.map((job) => job.jobId);
		if (ids.length === activeIds.length && ids.every((id, i) => id === activeIds[i])) return;
		activeIds = ids;
		pi.events.emit(JOB_ACTIVITY_EVENT, { ids } satisfies JobActivity);
	};
	const clearJobs = () => {
		activity.update("job", []);
		if (activeIds.length) pi.events.emit(JOB_ACTIVITY_EVENT, { ids: [] } satisfies JobActivity);
		context = undefined;
		activeIds = [];
	};
	const useActivityContext = (ctx: ExtensionContext) => {
		if (ctx.mode === "tui") context = ctx;
		syncJobs();
	};

	const toolCleanup = registerJobTools(pi, manager, {
		isDirectory: options.isDirectory,
		onJobStarted: (job) => {
			options.onJobStarted?.(job);
			syncJobs();
		},
	});
	const unsubscribeManager = manager.subscribe?.(syncJobs);

	pi.on("session_start", (event, ctx) => {
		clearJobs();
		manager.restore(latestJobRecords(ctx));
		useActivityContext(ctx);
		// Keep the job tool set fixed for the whole session: changing the active tools after the
		// first job would invalidate the provider prompt cache.
		pi.setActiveTools([...new Set([...pi.getActiveTools(), "job", ...JOB_MANAGEMENT_TOOLS])]);
	});

	pi.on("before_agent_start", () => {
		manager.setParentSettled(false);
		manager.setWakeSuppressed(false);
	});

	pi.on("agent_settled", () => {
		manager.setParentSettled(true);
		manager.setWakeSuppressed(false);
	});

	// Wakes delivered mid-compaction would land in a context that is being
	// replaced, so hold them until compaction finishes, aborts, or fails.
	pi.on("session_before_compact", (event) => {
		manager.setWakeSuppressed(true);
		event.signal?.addEventListener(
			"abort",
			() => {
				manager.setWakeSuppressed(false);
			},
			{ once: true },
		);
	});

	pi.on("session_compact", () => {
		manager.setWakeSuppressed(false);
	});

	pi.on("session_compact_failed", () => {
		manager.setWakeSuppressed(false);
	});

	pi.on("session_tree", (_event, ctx) => {
		clearJobs();
		useActivityContext(ctx);
	});

	pi.on("session_shutdown", async () => {
		clearJobs();
		toolCleanup();
		unsubscribeManager?.();
		await manager.dispose();
	});

	return manager;
}

export default function (pi: ExtensionAPI): void {
	// Only the primary parent owns external jobs; children never start them.
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	const manager = registerJobsExtension(pi);
	registerJobCommand(pi, manager);
}
