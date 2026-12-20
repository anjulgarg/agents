import type { JobFinished } from "../jobs/contracts.ts";
import type {
	Theme,
	ToolExecutionStartEvent,
	ToolExecutionEndEvent,
	ToolExecutionUpdateEvent,
} from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { normalizeSearchQueries } from "./web-search-queries.ts";
import { diffStats } from "./diff-stats.ts";

const BASH_HOLD_MS = 1_000;
export const ACTION_ROWS = 4;
const CHILD_LINES = 5;
export const MINIMAL_TOOL_NAMES = ["read", "bash", "write", "edit", "find", "grep", "ls"] as const;
export const QUIET_TOOL_NAMES = new Set<string>([
	...MINIMAL_TOOL_NAMES,
	"tool_search",
	"lsp",
	"job",
	"codex_web_search",
	"ollama_web_search",
]);

// The quiet transcript renderer and progress tracker can load in either order.
export const INLINE_ACTIVITY_EVENT = "foreman:inline-activity";
export interface InlineActivity {
	toolCallId: string;
	render(width: number, theme: Theme): string[];
}

function cleanLabel(value: unknown): string {
	if (typeof value !== "string") return "";
	return stripVTControlCharacters(value)
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.trim();
}

export function activityLabel(value: unknown): string {
	return truncateToWidth(cleanLabel(value), 48);
}

// A preview is optional. Withhold the whole line rather than trying to parse
// shell quoting around a possible credential. Never persist this display text.
function commandPreview(value: unknown, partial = false): string | null {
	if (typeof value !== "string") return "";
	const command = stripVTControlCharacters(value)
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.trim();
	if (
		/(?:password|passwd|passphrase|secret|token|api[-_]?key|private[-_]?key|authorization|bearer|cookie|credential|access[-_]?key|--auth\b|(?:^|\s)-(?:u|p)\S*|:\/\/[^\s/]+@|\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[a-z0-9_-]{8,})/i.test(
			command,
		)
	)
		return null;
	if (partial) {
		// Screen the entire available prefix first. Withhold the unfinished word
		// (e.g. URL userinfo) until a boundary or toolcall_end confirms it.
		const end = /\s$/.test(value) ? command.length : command.lastIndexOf(" ");
		if (end <= 0) return "";
		return `${command.slice(0, end)} …`;
	}
	return command;
}

type BashBatch = { total: number; pending: number; failed: number };
type ActionStage = "preparing" | "queued" | "active";

type Action = {
	kind: string;
	label: string;
	path?: string;
	preparing?: boolean;
	group?: "read" | "search";
	batch?: BashBatch;
	command?: string | null; // null hides the child; an empty string is still streaming.
	lines?: number;
	queryCount?: number;
	stats?: ReturnType<typeof diffStats>;
	failed?: boolean;
};

function describe({ toolName, args }: ToolExecutionStartEvent): Action | undefined {
	const label = activityLabel(args?.label);
	const path = cleanLabel(args?.path);
	const file = typeof args?.path === "string" ? activityLabel(args.path.split(/[\\/]/).pop()) : "";
	switch (toolName) {
		case "read":
			return { kind: "read", path, label: file || "File", group: "read" };
		case "edit":
			return { kind: "edit", path, label: file || "File" };
		case "write": {
			// A write can overwrite existing content. Show its size, not invented additions.
			const content = args?.content;
			const lines =
				typeof content === "string"
					? (content.match(/\n/g)?.length ?? 0) + Number(!!content && !content.endsWith("\n"))
					: undefined;
			return { kind: "write", path, label: file || "File", lines };
		}
		case "grep":
		case "find":
		case "ls":
			return {
				kind: "search",
				label: toolName === "ls" ? "Directory" : "Project",
				path: cleanLabel(args?.pattern) || path,
				group: "search",
			};
		case "codex_web_search":
		case "ollama_web_search":
			return {
				kind: "web",
				label,
				queryCount: normalizeSearchQueries(args ?? {}).length,
			};
		case "lsp": {
			const action = cleanLabel(args?.action).replaceAll("_", " ");
			const position = args?.line ? `:${args.line}${args.column ? `:${args.column}` : ""}` : "";
			const target = [path + position, cleanLabel(args?.query)].filter(Boolean).join(" · ");
			return {
				kind: "lsp",
				label: action || "LSP",
				path: [action, target].filter(Boolean).join(" "),
			};
		}
		case "bash":
			return { kind: "bash", label: label || "Shell command" };
		// Progress, orchestration and job management already have their own UI.
		case "job":
		case "job_result":
		case "job_status":
		case "job_cancel":
		case "announce_step":
		case "tool_search":
		case "todo":
			return undefined;
		default: {
			const name = activityLabel(toolName);
			if (!name) return undefined;
			return {
				kind: name.startsWith("mcp__") ? "mcp" : name,
				path: cleanLabel(args?.label),
				label: label || (visibleWidth(name) > 8 ? name : ""),
			};
		}
	}
}

// The heading carries the verb and children show the actual work.
function inlineChild(action: Action, single: boolean): string {
	let detail = action.path || action.label || action.kind;
	if (action.preparing) return `Preparing ${action.kind}`;
	if (action.kind === "web") {
		const count = action.queryCount ?? 0;
		const queries = count ? `${count} ${count === 1 ? "query" : "queries"}` : "Preparing search";
		detail = single ? queries : `${action.label || "Web search"} · ${queries}`;
	} else if (action.batch) {
		const { total, pending, failed } = action.batch;
		if (total > 1 && !pending) detail = `Ran ${total} commands`;
		else detail = action.command ? `$ ${action.command}` : "Preparing command";
		if (failed && total > 1) detail += ` · ${failed} failed`;
	}
	return action.failed === undefined ? detail : `${action.failed ? "✗" : "✓"} ${detail}`;
}

// Completed file rows keep the entire path and one indivisible diff suffix.
function fileLines(
	action: Action,
	width: number,
	prefix: string,
	continuation: string,
	theme: Theme,
): string[] {
	const additions = action.lines ?? action.stats?.additions;
	const removals = action.stats?.removals;
	const counts = [
		additions ? theme.fg("toolDiffAdded", `+${additions}`) : "",
		removals ? theme.fg("toolDiffRemoved", `−${removals}`) : "",
	]
		.filter(Boolean)
		.join(" ");
	// Drop indentation before dropping content in extremely narrow panes.
	const compact = width < visibleWidth(prefix) + 4;
	const first = compact ? "" : prefix + "✓ ";
	const indent = compact ? "" : continuation + "  ";
	const room = width - visibleWidth(first);
	let path = action.path || action.label;
	if (room < 2) return childLines("✓ " + path, width, prefix, continuation);
	const lines: string[] = [];
	while (path) {
		let chunk = sliceByColumn(path, 0, room, true);
		if (!chunk) break;
		if (chunk.length < path.length) {
			const boundary = Math.max(chunk.lastIndexOf("/"), chunk.lastIndexOf("\\"));
			if (boundary >= 0) chunk = chunk.slice(0, boundary + 1);
		}
		lines.push(theme.fg("muted", (lines.length ? indent : first) + chunk));
		path = path.slice(chunk.length);
	}
	const size = visibleWidth(counts);
	if (size && size <= width) {
		const last = lines.length - 1;
		if (last >= 0 && visibleWidth(lines[last]) + 1 + size <= width) lines[last] += ` ${counts}`;
		else lines.push((size <= room ? theme.fg("muted", indent) : "") + counts);
	}
	return lines;
}

// Wrap sanitized text before coloring it. Keep the branch connected to its
// next sibling and only elide content when the last line actually overflows.
function childLines(text: string, width: number, prefix: string, continuation: string): string[] {
	const room = width - visibleWidth(prefix);
	if (room < 2) return [stripVTControlCharacters(truncateToWidth(prefix + text, width, "…"))];
	const lines: string[] = [];
	for (let i = 0; i < CHILD_LINES; i++) {
		const last = i === CHILD_LINES - 1;
		const chunk = last
			? stripVTControlCharacters(truncateToWidth(text, room, "…"))
			: sliceByColumn(text, 0, room, true);
		lines.push((i === 0 ? prefix : continuation) + chunk);
		if (last || chunk.length === text.length) break;
		text = text.slice(chunk.length);
	}
	return lines;
}

type OrderedAction = Action & {
	order: number;
	stage?: ActionStage;
	activeAt?: number;
	lastOutputAt?: number;
	painted?: boolean;
	onPaint?: () => void;
};

function activeToolLabel(action: OrderedAction, detailed: boolean, fallback?: string): string {
	switch (action.kind) {
		case "bash":
			return (detailed && (activityLabel(action.label) || fallback)) || "Running shell command";
		case "read":
			return `Reading ${detailed ? action.label : "file"}`;
		case "edit":
			return `Editing ${detailed ? action.label : "file"}`;
		case "write":
			return `Writing ${detailed ? action.label : "file"}`;
		case "search":
			return "Searching files";
		case "web":
			return (detailed && action.label) || "Searching the web";
		case "lsp":
			return "Using LSP";
		default:
			return detailed && action.label ? action.label : `Using ${action.kind}`;
	}
}

function liveBashHeading(rows: OrderedAction[], intent?: string): string {
	if (rows.length === 1) {
		const stage = rows[0].stage;
		if (stage === "active") return intent || "Running shell command";
		return intent
			? `${intent} · ${stage}`
			: `${stage === "queued" ? "Queued" : "Preparing"} shell command`;
	}
	const active = rows.filter((row) => row.stage === "active").length;
	const queued = rows.filter((row) => row.stage === "queued").length;
	const preparing = rows.length - active - queued;
	return [
		active ? `running ${active} shell command${active === 1 ? "" : "s"}` : "",
		queued ? `queued ${queued} shell command${queued === 1 ? "" : "s"}` : "",
		preparing ? `preparing ${preparing} shell command${preparing === 1 ? "" : "s"}` : "",
	]
		.filter(Boolean)
		.join(", ");
}

/** Foreground operations are matched by call ID, not completion order. */
export class LiveActions {
	private pending = new Map<string, OrderedAction>();
	private sequence = 0;
	private finished: OrderedAction[] = [];
	private jobCount = 0;
	private counts = { read: 0, search: 0 };
	private batch?: BashBatch;
	private displayed?: { order: number; until: number; title: string; command: string };
	private operations = new Map<string, number>();
	private additions = 0;
	private removals = 0;
	private failed = 0;
	private freshBatch = false;
	private startedAt?: number;
	private finishedAt?: number;

	constructor(private readonly clock: () => number = Date.now) {}

	get elapsed(): number {
		if (this.startedAt === undefined) return 0;
		return Math.max(0, (this.finishedAt ?? this.clock()) - this.startedAt);
	}

	// Keep the completed tree until the next call actually arrives: the next
	// assistant message might instead contain the final response.
	beginMessage(): void {
		this.freshBatch = this.allFinished;
	}

	private get focusedSearch(): OrderedAction | undefined {
		if (this.pending.size !== 1) return undefined;
		const current = this.pending.values().next().value;
		return current?.kind === "web" ? current : undefined;
	}

	status(detailed: boolean, fallback?: string) {
		if (!this.pending.size) return;
		const pending = [...this.pending.values()];
		const active = pending.filter((row) => row.stage === "active");
		if (active.length) {
			const shell = active.filter((row) => row.kind === "bash");
			const lastOutputAt = Math.max(0, ...shell.map((row) => row.lastOutputAt ?? 0));
			return {
				label:
					active.length === 1
						? activeToolLabel(active[0], detailed, fallback)
						: `Running ${active.length} tools`,
				elapsed: this.clock() - Math.min(...active.map((row) => row.activeAt ?? this.clock())),
				watchingOutput: shell.length > 0,
				lastOutputAt: lastOutputAt || undefined,
			};
		}
		const preparing = pending.some((row) => row.stage === "preparing");
		return {
			label: preparing ? "Preparing tools" : "Waiting to run tools",
			elapsed: this.elapsed,
			watchingOutput: false,
			lastOutputAt: undefined,
		};
	}

	heading(fallback?: string): string {
		const search = this.focusedSearch;
		if (search) return search.label || fallback || "Searching the web";
		const done = this.allFinished;
		const only = this.operations.size === 1;
		const single = only && this.operations.values().next().value === 1 && !(done && this.jobCount);
		const row = single ? (this.pending.values().next().value ?? this.finished[0]) : undefined;
		if (row?.preparing) return `Preparing ${row.kind}`;
		const parts: string[] = [];
		for (const [kind, n] of this.operations) {
			const plural = n === 1 ? "" : "s";
			const files = row?.label || `${n} file${plural}`;
			switch (kind) {
				case "bash": {
					const commands = [...this.pending.values()].filter((action) => action.kind === "bash");
					if (commands.length) {
						const title = liveBashHeading(commands, row && (activityLabel(row.label) || fallback));
						if (row) return title;
						parts.push(title);
						break;
					}
					if (row) {
						if (row.batch && row.batch.total > 1) return `Ran ${row.batch.total} shell commands`;
						const intent = row.label || fallback;
						if (!row.failed && intent) return intent;
					}
					parts.push(`ran ${n} shell command${plural}`);
					break;
				}
				case "edit": {
					const stats =
						this.additions || this.removals ? ` +${this.additions} −${this.removals}` : "";
					const text = row
						? `${done ? "edited" : "editing"} ${files}`
						: `${done ? "made" : "making"} ${n} edit${plural}`;
					parts.push(text + stats);
					break;
				}
				case "write":
					parts.push(`${done ? "wrote" : "writing"} ${files}`);
					break;
				case "read":
					parts.push(`${done ? "read" : "reading"} ${files}`);
					break;
				case "lsp":
					parts.push(`${done ? "ran" : "running"} ${n} LSP call${plural}`);
					break;
				case "web":
					if (row) {
						const intent =
							row.label || fallback || (done ? "Searched the web" : "Searching the web");
						return row.failed ? `Failed: ${row.label || "Web search"}` : intent;
					}
					parts.push(`${done ? "ran" : "running"} ${n} web search${n === 1 ? "" : "es"}`);
					break;
				case "search":
					parts.push(`${done ? "ran" : "running"} ${n} search${n === 1 ? "" : "es"}`);
					break;
				default:
					parts.push(
						row?.label || fallback || `${done ? "ran" : "running"} ${n} ${kind} call${plural}`,
					);
			}
		}
		if (this.jobCount)
			parts.push(`finished ${this.jobCount} background job${this.jobCount === 1 ? "" : "s"}`);
		const text = parts.join(", ") || fallback || "Background jobs";
		if (done && this.failed)
			return single
				? `Failed: ${row?.label || "operation"}`
				: `${this.failed} failed in this batch`;
		return text.charAt(0).toUpperCase() + text.slice(1);
	}

	get hasRows(): boolean {
		return this.pending.size > 0 || this.finished.length > 0;
	}

	get allFinished(): boolean {
		return this.pending.size === 0 && this.finished.length > 0;
	}

	protected hasPending(id: string): boolean {
		return this.pending.has(id);
	}

	// Keep one row per Bash group. Prefer a call in execution to a later preview.
	private visiblePending(): OrderedAction[] {
		const visible = new Map<BashBatch | OrderedAction, OrderedAction>();
		for (const row of this.pending.values()) {
			const key = row.batch ?? row;
			if (row.stage === "active" || visible.get(key)?.stage !== "active") visible.set(key, row);
		}
		const previews: OrderedAction[] = [];
		const active: OrderedAction[] = [];
		for (const row of visible.values()) (row.stage === "active" ? active : previews).push(row);
		return [...previews, ...active];
	}

	// A local tool can finish before Pi's next frame. Never wait for a hidden,
	// coalesced, or already drawn child. The host also checks its expansion mode.
	needsPreview(id: string): boolean {
		const action = this.pending.get(id);
		if (!action || action.painted || action.command === null || action.preparing) return false;
		if (action.batch && this.holdingPrevious(action)) return false;
		const visible = this.visiblePending().filter((row) => row.command !== null);
		return visible.slice(visible.length > ACTION_ROWS ? -(ACTION_ROWS - 1) : 0).includes(action);
	}
	private markPainted(action: OrderedAction) {
		action.painted = true;
		action.onPaint?.();
		action.onPaint = undefined;
	}

	waitForFrame(id: string): Promise<void> | undefined {
		if (!this.needsPreview(id)) return;
		const action = this.pending.get(id)!;
		return new Promise<void>((resolve) => {
			const timeout = setTimeout(resolve, 40);
			action.onPaint = () => {
				clearTimeout(timeout);
				resolve();
			};
		});
	}

	// Never scan partial file contents or expose incomplete command arguments.
	preview(
		toolCallId: string,
		toolName: string,
		args: Record<string, unknown>,
		complete = false,
	): boolean {
		return this.start(
			{
				type: "tool_execution_start",
				toolCallId,
				toolName,
				args: {
					action: args?.action,
					line: args?.line,
					column: args?.column,
					path: args?.path,
					pattern: args?.pattern,
					query: args?.query,
					queries: args?.queries,
					label: args?.label,
					command: args?.command,
				},
			},
			complete ? "queued" : "preparing",
		);
	}

	start(event: ToolExecutionStartEvent, stage: ActionStage = "active"): boolean {
		const action = describe(event);
		if (!action) return false;
		const now = this.clock();
		const previous = this.pending.get(event.toolCallId);
		// Sibling streaming deltas can replay completed arguments as partial snapshots.
		if (stage === "preparing" && previous?.stage === "queued") stage = "queued";
		const partial = stage === "preparing";
		action.preparing = partial && !action.path && ["read", "write", "edit"].includes(action.kind);
		if (this.freshBatch) {
			this.startedAt = undefined;
			this.freshBatch = false;
			this.operations.clear();
			this.additions = this.removals = this.failed = 0;
			this.finished = this.finished.filter((row) => row.kind === "job");
			this.counts = { read: 0, search: 0 };
		}
		if (!previous) {
			this.startedAt ??= now;
			this.finishedAt = undefined;
			this.operations.set(action.kind, (this.operations.get(action.kind) ?? 0) + 1);
		}
		if (action.kind === "bash") {
			// Deltas and execution share the same slot. Only a new ID counts.
			if (!previous) {
				this.batch ??= { total: 0, pending: 0, failed: 0 };
				this.batch.total++;
				this.batch.pending++;
				this.finished = this.finished.filter((row) => row.batch !== this.batch);
			}
			action.batch = previous?.batch ?? this.batch;
			action.command = commandPreview(event.args?.command, partial);
			const label = cleanLabel(event.args?.label) || previous?.label || "";
			action.label =
				label !== cleanLabel(event.args?.command) &&
				commandPreview(event.args?.label ?? label) !== null
					? label
					: "";
		} else if (!previous) this.batch = undefined;
		if (!action.batch || action.command === null) this.displayed = undefined;
		this.pending.set(event.toolCallId, {
			...action,
			order: previous?.order ?? this.sequence++,
			stage,
			activeAt: stage === "active" ? (previous?.activeAt ?? now) : undefined,
			lastOutputAt: previous?.lastOutputAt,
			painted:
				previous?.label === action.label &&
				previous.path === action.path &&
				previous.queryCount === action.queryCount &&
				previous.command === action.command &&
				previous.painted,
		});
		return true;
	}

	updateBash(
		event: Pick<ToolExecutionUpdateEvent, "toolCallId" | "toolName" | "partialResult">,
	): boolean {
		if (event.toolName !== "bash") return false;
		const action = this.pending.get(event.toolCallId);
		if (!action || action.kind !== "bash") return false;
		// Pi emits an empty update from inside Bash.execute, before any stdout/stderr.
		const starting = action.stage !== "active";
		if (starting) {
			action.stage = "active";
			action.activeAt = this.clock();
		}
		const firstOutput = action.lastOutputAt === undefined;
		const content: unknown = event.partialResult?.content;
		const hasOutput =
			Array.isArray(content) &&
			content.some(
				(part) => part?.type === "text" && typeof part.text === "string" && part.text.length > 0,
			);
		if (hasOutput) action.lastOutputAt = Date.now();
		// Refresh immediately for transitions; the working clock covers subsequent chunks.
		return starting || (firstOutput && hasOutput);
	}

	end(event: ToolExecutionEndEvent): boolean {
		const action = this.pending.get(event.toolCallId);
		this.pending.delete(event.toolCallId);
		if (!action) return false;
		if (this.pending.size === 0) this.finishedAt = this.clock();
		action.failed = event.isError;
		if (event.isError) {
			this.failed++;
			this.displayed = undefined;
		}
		if (action.batch) {
			action.label = activityLabel(action.label);
			if (this.displayed?.order === action.order && action.stage === "active") {
				this.displayed.title = action.label ? `Completed: ${action.label}` : "Ran shell command";
			}
			const savings = event.result?.details?.summarySavings;
			if (typeof savings === "string")
				action.label = `${action.label || "Shell command"} · ${savings}`;
			if (event.isError) action.batch.failed++;
			if (--action.batch.pending > 0) return true;
			action.failed = action.batch.failed > 0;
			if (action.batch.total > 1) action.command = undefined;
		}
		if (!event.isError && action.kind === "edit") {
			action.stats = diffStats(event.result?.details?.diff);
			this.additions += action.stats?.additions ?? 0;
			this.removals += action.stats?.removals ?? 0;
		}
		if (!event.isError && action.group) {
			const group = action.group;
			const count = ++this.counts[group];
			if (count > 1) action.label = group === "read" ? `${count} file reads` : `${count} searches`;
			this.finished = this.finished.filter((row) => row.group !== group || row.failed);
		}
		this.record(action);
		return true;
	}

	finishJob(job: JobFinished): void {
		const duration = job.durationMs < 100 ? "<0.1s" : `${(job.durationMs / 1000).toFixed(1)}s`;
		const status =
			job.status === "completed" || job.status === "failed"
				? ""
				: ` · ${job.status.replace("_", " ")}`;
		this.jobCount++;
		this.displayed = undefined;
		this.record({
			kind: "job",
			order: this.sequence++,
			failed: job.status !== "completed",
			label: `${cleanLabel(job.label) || "Background command"}${status} · ${duration}${job.summarySavings ? ` · ${job.summarySavings}` : ""}`,
		});
	}

	get canYieldToJobs(): boolean {
		return this.allFinished && !this.hasOutcomes && !this.failed && !this.batch?.failed;
	}

	get hasOutcomes(): boolean {
		return this.jobCount > 0;
	}

	private record(action: OrderedAction) {
		this.finished.push(action);
		if (this.finished.length > ACTION_ROWS) {
			this.finished.shift();
			if (!this.finished.some((row) => row.kind === "job")) this.jobCount = 0;
		}
	}

	private holdingPrevious(action: OrderedAction): boolean {
		return (
			action.stage !== "active" &&
			!!this.displayed &&
			this.displayed.order !== action.order &&
			this.clock() < this.displayed.until
		);
	}

	// Pace only the foreground Bash presentation. Keep consuming events, not a
	// queue of stale frames. The existing loader redraws when the hold expires.
	frame(width: number, theme: Theme, fallback?: string) {
		const title = this.heading(fallback);
		if (
			this.pending.size === 1 &&
			!this.finished.length &&
			this.pending.values().next().value?.preparing
		)
			return { title, rows: [] };
		// Only remove a child if the heading already reports this exact success.
		if (
			!this.jobCount &&
			this.allFinished &&
			this.operations.size === 1 &&
			this.batch &&
			this.batch.total > 1 &&
			!this.batch.failed
		)
			return { title, rows: [] };
		if (!this.jobCount && this.batch && this.operations.size === 1 && this.operations.has("bash")) {
			const current =
				this.visiblePending().at(-1) ?? this.finished.findLast((row) => row.batch === this.batch);
			if (current && this.displayed && this.holdingPrevious(current)) {
				return {
					title: this.displayed.title,
					rows: this.render(width, theme, this.displayed.command),
				};
			}
			if (current?.command && !current.failed) {
				const until =
					this.displayed?.order === current.order
						? this.displayed.until
						: this.clock() + BASH_HOLD_MS;
				this.displayed = { order: current.order, until, title, command: current.command };
			}
		}
		return { title, rows: this.render(width, theme) };
	}

	render(width: number, theme: Theme, heldCommand?: string): string[] {
		const running = this.visiblePending().filter((row) => row.command !== null);
		const room = Math.max(0, ACTION_ROWS - running.length);
		const overflow = running.length > ACTION_ROWS ? running.length - ACTION_ROWS + 1 : 0;
		const finished = this.finished.filter(
			(row) => row.command !== null && (!this.jobCount || !row.batch || row.failed),
		);
		const actions = [
			...finished.slice(Math.max(0, finished.length - room)),
			...running.slice(overflow),
		];
		actions.sort((a, b) => a.order - b.order);
		// Overflow is represented by a shared count. Those calls cannot paint
		// individually, so never wait for a separate frame for each hidden child.
		for (let i = 0; i < overflow; i++) this.markPainted(running[i]);
		const rows = overflow ? [undefined, ...actions] : actions;
		return rows.flatMap((action, index) => {
			const last = index === rows.length - 1;
			const branch = last ? "└─ " : "├─ ";
			const prefix = rows.length === 1 ? "  ⎿  " : `  ${branch}`;
			const continuation = last ? "     " : "  │  ";
			if (action?.failed === false && (action.kind === "edit" || action.kind === "write"))
				return fileLines(action, width, prefix, continuation, theme);
			let line: string;
			if (!action)
				line = `+ ${overflow} more ${running.slice(0, overflow).every((row) => row.stage === "active") ? "running" : "calls"}`;
			else if (heldCommand && action.batch && action.batch === this.batch)
				line = `$ ${heldCommand}`;
			else {
				line = inlineChild(
					action,
					action === this.focusedSearch ||
						(this.operations.size === 1 && this.operations.get("web") === 1),
				);
				if (action.failed === undefined) this.markPainted(action);
			}
			return childLines(line, width, prefix, continuation).map((part) => theme.fg("muted", part));
		});
	}
}
