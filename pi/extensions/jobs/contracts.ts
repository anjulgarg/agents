import type { OutputSummary, Summarizer } from "../lib/output-summary.ts";
export const JOB_FINISHED_EVENT = "foreman:job-finished";
export type JobFinished = Pick<JobSnapshot, "jobId" | "label" | "status" | "durationMs"> & {
	summarySavings?: string;
};
export const JOB_ACTIVITY_EVENT = "foreman:job-activity";
export const JOB_STATUS_KEY = "foreman-jobs";
export interface JobActivity {
	ids: string[];
}

export type JobActivityEntry = Pick<JobSnapshot, "jobId" | "label" | "status" | "startedAt">;

export const JOB_MANAGEMENT_TOOLS = ["job_status", "job_result", "job_cancel"] as const;

export type JobStatus =
	| "queued"
	| "running"
	| "stopping"
	| "completed"
	| "failed"
	| "cancelled"
	| "timed_out"
	| "interrupted";

export function isTerminalJobStatus(status: JobStatus): boolean {
	return (
		status === "completed" ||
		status === "failed" ||
		status === "cancelled" ||
		status === "timed_out" ||
		status === "interrupted"
	);
}

export type JobSpec = {
	summarize?: Summarizer;
	command: string;
	cwd: string;
	label?: string;
	timeoutMs: number;
};

export type JobSnapshot = {
	summary?: OutputSummary;
	summarizing?: boolean;
	jobId: string;
	command: string;
	label: string;
	cwd: string;
	status: JobStatus;
	pid?: number;
	startedAt: number;
	finishedAt?: number;
	durationMs: number;
	timeoutMs: number;
	exitCode?: number;
	signal?: string;
	error?: string;
	cancelReason?: string;
	outputBytes: number;
	outputLines: number;
	lastOutputAt?: number;
	outputTail: string;
	truncated: boolean;
};

export type JobResult = {
	snapshot: JobSnapshot;
	output: string;
	truncated: boolean;
};

export type PersistedJobRecord = {
	snapshot: JobSnapshot;
};

export type JobProcessHooks = {
	onOutput: (chunk: Buffer, stream: "stdout" | "stderr") => void;
	onExit: (exitCode: number | null, signal: NodeJS.Signals | null) => void;
	onError: (error: Error) => void;
};

export interface JobProcessHandle {
	readonly pid?: number;
	terminate(): Promise<boolean>;
	forceKill(): void;
}

export type JobProcessFactory = (spec: JobSpec, hooks: JobProcessHooks) => JobProcessHandle;

export type JobWakeDelivery = "steer" | undefined;

export type JobManagerOptions = {
	createProcess: JobProcessFactory;
	sendWake: (content: string, deliverAs?: JobWakeDelivery) => void;
	persist?: (record: PersistedJobRecord) => void;
	now?: () => number;
	maxActiveJobs?: number;
	maxOutputBytes?: number;
};

export interface JobManagerApi {
	start(spec: JobSpec): JobSnapshot;
	status(jobId?: string): JobSnapshot[];
	/** Uncapped live projection, independent of the bounded history returned by status(). */
	activeJobs?(): JobActivityEntry[];
	result(jobId: string): JobResult;
	cancel(jobId: string, reason: string): Promise<JobSnapshot>;
	restore(records: PersistedJobRecord[]): boolean;
	setParentSettled(settled: boolean): void;
	setWakeSuppressed(suppressed: boolean): void;
	registerInvalidator(jobId: string, invalidate: () => void): () => void;
	/** Optional lifecycle notifications for UI projections and final receipts. */
	subscribe?(listener: () => void): () => void;
	dispose(): Promise<void>;
}
