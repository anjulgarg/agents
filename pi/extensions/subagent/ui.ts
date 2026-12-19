import { stripVTControlCharacters } from "node:util";
import type { TaskState } from "./supervisor.ts";
import type { Message } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	CustomEditor,
	type KeybindingsManager,
	type ExtensionContext,
	ToolExecutionComponent,
	UserMessageComponent,
	getMarkdownTheme,
	getSelectListTheme,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	Editor,
	getCapabilities,
	type TuiMouseEvent,
	isKeyRelease,
	Markdown,
	matchesKey,
	Text,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	fillLine,
	getContentWidth,
	insetLine,
	renderFooter,
	renderHeader,
	renderFullscreenScreen,
	renderSplitPane,
	ScrollViewportController,
	seedSessionTopology,
	SelectableViewportController,
	TOOL_CHAT_PADDING,
} from "../lib/tui/index.ts";
import {
	createMinimalToolPresentations,
	MINIMAL_TOOL_NAMES,
	type MinimalToolName,
	type MinimalToolPresentations,
	type ToolRenderContext,
} from "../lib/minimal-tool-presentation.ts";
import { subscribeProcessAnimation } from "../lib/animation-coordinator.ts";
import { WORKING_FRAME_INTERVAL_MS } from "../announce-step.ts";
import { wrapFooterSegments, type GitContext } from "../lib/foreman-chrome.ts";
import type { CodexQuota } from "../lib/codex-usage.ts";
import type { ChildActivity } from "./child-activity.ts";
import {
	childActivityLines,
	childStatus,
	childWidgetLines,
	frameChildTranscript,
	oneLine,
	renderChildEditor,
} from "./child-chrome.ts";
import { isTransientProviderFailure } from "../lib/provider-retry.ts";
import type { SubagentDetails, SubagentResultView, UsageStats } from "./contracts.ts";

const THREAD_STATUS_FRAMES = ["◐", "◓", "◑", "◒"] as const;
const CHAT_PADDING = TOOL_CHAT_PADDING;
/** Tools whose consecutive calls may soft-group, mirroring the parent minimal mode. */
const GROUPED_TOOL_NAMES = ["read", "find", "grep", "ls", "edit"];
const TITLE_SEPARATOR = " · ";

/** Ordered content identity of one message, so in-place live growth reseeds topology. */
function messageContentIdentity(content: unknown): string {
	if (typeof content === "string") return `text:${content.length}`;
	if (!Array.isArray(content)) return "none";
	const parts = content.map((part) => {
		if (!part || typeof part !== "object") return "?";
		const record = part as Record<string, unknown>;
		if (record.type === "toolCall") {
			return `tool:${String(record.id ?? "")}:${String(record.name ?? "")}`;
		}
		return `part:${String(record.type ?? "")}`;
	});
	return `parts:${content.length}:${parts.join(",")}`;
}

/**
 * Wrap a shared minimal presentation as a render-only ToolDefinition so
 * ToolExecutionComponent renders the exact parent compact rows. Tools outside
 * MINIMAL_TOOL_NAMES return undefined and keep Pi's generic renderer.
 */
function renderOnlyToolDefinition(
	toolName: string,
	presentations: MinimalToolPresentations,
): ToolDefinition | undefined {
	if (!MINIMAL_TOOL_NAMES.includes(toolName as MinimalToolName)) return undefined;
	const presentation = presentations[toolName as MinimalToolName];
	return {
		name: toolName,
		label: toolName,
		renderShell: "self",
		parameters: {},
		execute: () => {
			throw new Error("read-only subagent transcript");
		},
		renderCall: (args: unknown, theme: Theme, context: unknown) =>
			presentation.renderCall(
				(args ?? {}) as Record<string, unknown>,
				theme,
				context as ToolRenderContext,
			),
		renderResult: (result: unknown, options: unknown, theme: Theme, context: unknown) =>
			presentation.renderResult(
				result as Parameters<MinimalToolPresentations[MinimalToolName]["renderResult"]>[0],
				options as Parameters<MinimalToolPresentations[MinimalToolName]["renderResult"]>[1],
				theme,
				context as ToolRenderContext,
			),
	} as unknown as ToolDefinition;
}

export class CompactSubagentLine implements Component {
	constructor(private readonly text: string) {}

	render(width: number): string[] {
		const available = Math.max(1, width - CHAT_PADDING);
		return [` ${truncateToWidth(this.text, available, "")}`];
	}

	invalidate(): void {}
}

export class EmptySubagentRender implements Component {
	render(_width: number): string[] {
		return [];
	}

	invalidate(): void {}
}

export interface CompactUsageParts {
	turns: string;
	tokens: string;
	cost: string;
}

function finiteUsageValue(value: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.min(value, Number.MAX_SAFE_INTEGER)
		: 0;
}

function formatCompactTokenCount(tokens: number, precision: "auto" | "whole" = "auto"): string {
	const round = (scaled: number) =>
		precision === "auto" && scaled < 10 ? Math.round(scaled * 10) / 10 : Math.round(scaled);
	const units = [
		{ value: 1_000_000_000_000, suffix: "t" },
		{ value: 1_000_000_000, suffix: "b" },
		{ value: 1_000_000, suffix: "m" },
		{ value: 1_000, suffix: "k" },
	] as const;
	for (const [index, unit] of units.entries()) {
		if (tokens < unit.value) continue;
		const rounded = round(tokens / unit.value);
		if (rounded >= 1000 && index > 0) {
			const higher = units[index - 1]!;
			return `${round(tokens / higher.value)}${higher.suffix}`;
		}
		return `${rounded}${unit.suffix}`;
	}
	return String(Math.round(tokens));
}

/** Compact cumulative usage labels shared by running and completed threads. */
export function formatCompactUsageParts(usage: UsageStats): CompactUsageParts {
	const tokens = Math.min(
		Number.MAX_SAFE_INTEGER,
		finiteUsageValue(usage.input) +
			finiteUsageValue(usage.output) +
			finiteUsageValue(usage.cacheRead) +
			finiteUsageValue(usage.cacheWrite),
	);
	const cost = finiteUsageValue(usage.cost);
	return {
		turns: `↻ ${Math.round(finiteUsageValue(usage.turns))}`,
		tokens: `⇅ ${formatCompactTokenCount(tokens)}`,
		cost: `$${cost.toFixed(4)}`,
	};
}

/** Preserve the verbose dashboard detail summary for the parent view. */
export function formatUsage(usage: UsageStats): string {
	const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	return `${usage.turns} turns, ${tokens} tokens, $${usage.cost.toFixed(4)}`;
}

export function formatCompactUsage(usage: UsageStats): string {
	const parts = formatCompactUsageParts(usage);
	return [parts.turns, parts.tokens, parts.cost].join(TITLE_SEPARATOR);
}

const MAX_ACTIVE_ROWS = 5;

function taskLabel(task: string): string {
	return stripVTControlCharacters(task).replace(/\s+/g, " ").trim();
}

/** Keep the parent editor installed so list navigation never replaces its draft or history. */
export class ActiveSubagents implements Component {
	private selected?: string;
	private readonly unsubscribe: () => void;
	private readonly stopAnimation: () => void;

	constructor(
		private tui: TUI,
		private theme: Theme,
		ui: ExtensionContext["ui"],
		private tasks: TaskState[],
		private open: (id: string) => void,
	) {
		this.unsubscribe = ui.onTerminalInput((data) => this.input(data));
		this.stopAnimation = subscribeProcessAnimation(
			() => this.tui.requestRender(),
			WORKING_FRAME_INTERVAL_MS,
		);
	}

	update(tasks: TaskState[]): void {
		this.tasks = tasks;
		if (!tasks.some((task) => task.taskId === this.selected)) this.selected = undefined;
		this.tui.requestRender();
	}

	private input(data: string): { consume: true } | undefined {
		if (isKeyRelease(data) || (!this.selected && !matchesKey(data, "down"))) return;
		const editor = (
			this.tui as TUI & { getFocusedComponent?(): Component | null }
		).getFocusedComponent?.();
		if (!(editor instanceof CustomEditor) || editor.isShowingAutocomplete() || editor.getText()) {
			this.selected = undefined;
			return;
		}
		const index = this.tasks.findIndex((task) => task.taskId === this.selected);
		if (matchesKey(data, "down"))
			this.selected = this.tasks[Math.min(index + 1, this.tasks.length - 1)]?.taskId;
		else if (index < 0) return;
		else if (matchesKey(data, "up")) this.selected = this.tasks[index - 1]?.taskId;
		else {
			this.selected = undefined;
			this.tui.requestRender();
			if (matchesKey(data, "enter")) this.open(this.tasks[index].taskId);
			else if (!matchesKey(data, "escape")) return;
		}
		this.tui.requestRender();
		return { consume: true };
	}

	render(width: number): string[] {
		const start = Math.max(
			0,
			this.tasks.findIndex((task) => task.taskId === this.selected) - MAX_ACTIVE_ROWS + 1,
		);
		const now = Date.now();
		const frame = THREAD_STATUS_FRAMES[Math.floor(now / 360) % THREAD_STATUS_FRAMES.length];
		const hidden = this.tasks.length - start - MAX_ACTIVE_ROWS;
		return this.tasks.slice(start, start + MAX_ACTIVE_ROWS).map((task, i) => {
			const selected = task.taskId === this.selected;
			const running = task.status === "running";
			const icon = running ? frame : task.status === "queued" ? "○" : "◌";
			const prefix =
				this.theme.fg(selected || running ? "accent" : "dim", selected ? "›" : icon) + " ";
			const elapsed = Math.max(0, Math.floor((now - task.startedAt) / 1000));
			const duration =
				elapsed < 60
					? `${elapsed}s`
					: `${Math.floor(elapsed / 60)}m ${String(elapsed % 60).padStart(2, "0")}s`;
			const overflow = i === MAX_ACTIVE_ROWS - 1 && hidden > 0 ? `+${hidden}` : "";
			const status = running ? "" : task.status;
			const usage = task.child?.usage ?? task.usage;
			const input = formatCompactTokenCount(finiteUsageValue(usage.input), "whole");
			const output = formatCompactTokenCount(finiteUsageValue(usage.output), "whole");
			const tokens = task.status === "queued" ? "" : `ꜛ${input} ꜜ${output}`;
			// Preserve the title and elapsed time before adding the pair of token counts.
			const metadata = [tokens, ""]
				.map((counts) => [overflow, status, counts, duration].filter(Boolean).join("  ·  "))
				.find((text, index) => visibleWidth(text) + (index === 0 ? 24 : 18) <= width);
			const suffix = metadata ? `  ${metadata}  ` : "";
			const available = Math.max(0, width - visibleWidth(prefix) - visibleWidth(suffix));
			const label = taskLabel(task.task.trim().split(/\r?\n/, 1)[0]);
			const title = fillLine(label, available);
			const row =
				prefix +
				(selected ? this.theme.bold(this.theme.fg("text", title)) : this.theme.fg("muted", title)) +
				this.theme.fg(selected ? "accent" : "dim", suffix);
			const line = truncateToWidth(row, width, "");
			return selected ? this.theme.bg("selectedBg", line) : line;
		});
	}

	invalidate(): void {}
	dispose(): void {
		this.unsubscribe();
		this.stopAnimation();
	}
}

interface DashboardItem {
	key: string;
	runId: string;
	taskId: string;
	startedAt: number;
	result: SubagentResultView;
}

export class SubagentDashboard implements Component {
	private readonly selection = new SelectableViewportController();
	private readonly transcript = new ScrollViewportController();
	private transcriptFocused = false;
	private followTail = true;
	private killArmed = false;
	private selectedKey?: string;
	private unsubscribe: () => void;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private getRuns: () => SubagentDetails[],
		subscribe: (listener: () => void) => () => void,
		private done: () => void,
		private killTask: (runId: string, taskId: string) => void,
		private open?: (taskId: string) => void,
	) {
		this.unsubscribe = subscribe(() => {
			if (this.followTail) this.transcript.end(true);
			this.tui.requestRender();
		});
	}

	private items(): DashboardItem[] {
		const items = buildThreadGroups(this.getRuns())
			.flatMap((group) =>
				group.items.map(({ runId, startedAt, result }) => ({
					key: result.sessionId ?? result.taskId,
					runId,
					startedAt,
					result,
					taskId: result.taskId,
				})),
			)
			.sort((a, b) => b.startedAt - a.startedAt || a.result.index - b.result.index);
		const index = items.findIndex((item) => item.key === this.selectedKey);
		if (index >= 0) this.selection.selected = index;
		else this.killArmed = false;
		this.selectedKey = items[this.selection.selected]?.key;
		return items;
	}

	private listLines(items: DashboardItem[], width: number, height: number): string[] {
		const lines = [this.theme.fg("muted", this.theme.bold("Agents"))];
		const visibleItems = Math.max(1, Math.floor(Math.max(0, height - 1) / 2));
		const range = this.selection.update(items.length, visibleItems);
		if (items.length === 0) {
			lines.push(this.theme.fg("muted", "No subagent runs in this session."));
			return lines;
		}
		for (let index = range.start; index < range.end; index++) {
			const item = items[index];
			const icon = !item.result.done ? "◌" : item.result.error ? "✗" : "✓";
			const prefix = index === this.selection.selected ? "› " : "  ";
			const statusColor = !item.result.done ? "warning" : item.result.error ? "error" : "success";
			const title = `${prefix}${this.theme.fg(statusColor, icon)} #${index + 1} ${taskLabel(item.result.task)}`;
			lines.push(truncateToWidth(title, width, "…"));
			lines.push(
				truncateToWidth(
					this.theme.fg(
						"dim",
						`    ${item.result.model}:${item.result.thinking} · ${item.result.workspace} · ${item.result.mode ?? "ephemeral"}${item.result.sessionId ? ` · ${item.result.sessionId}` : ""}`,
					),
					width,
					"…",
				),
			);
		}
		return lines;
	}

	private detailLines(item: DashboardItem | undefined, _width: number, height: number): string[] {
		if (!item) {
			this.transcript.update(0, height);
			return [this.theme.fg("muted", "Select a subagent")];
		}
		const lines: string[] = [
			this.theme.fg("muted", this.theme.bold("Transcript")),
			this.theme.fg(
				"muted",
				`status=${item.result.status} · mode=${item.result.mode ?? "ephemeral"}${item.result.sessionId ? ` · sessionId=${item.result.sessionId}` : ""} · taskId=${item.result.taskId}`,
			),
			this.theme.fg("dim", taskLabel(item.result.task)),
		];
		if (item.result.worktree) {
			lines.push(this.theme.fg("muted", item.result.worktree.branch));
			lines.push(this.theme.fg("muted", item.result.worktree.path));
		}
		if (item.result.error) lines.push(this.theme.fg("error", item.result.error));
		else if (!item.result.done) lines.push(this.theme.fg("warning", "◌ Running..."));
		else if (item.result.output) lines.push(...item.result.output.split("\n"));
		else lines.push(this.theme.fg("muted", "(no output yet; use subagent_result after wake)"));
		if (item.result.done) lines.push(this.theme.fg("dim", formatUsage(item.result.usage)));

		this.transcript.update(lines.length, Math.max(0, height));
		if (this.followTail) this.transcript.end(true);
		const visible = this.transcript.range;
		return lines.slice(visible.start, visible.end);
	}

	private footerHints(): Array<{ key: string; label: string }> {
		if (this.killArmed)
			return [
				{ key: "k", label: "again to KILL selected" },
				{ key: "Esc", label: "cancel" },
			];
		if (this.transcriptFocused)
			return [
				{ key: "↑↓", label: "scroll" },
				{ key: "PgUp/PgDn", label: "page" },
				{ key: "Home/End", label: "jump" },
				{ key: "Tab/Esc", label: "list" },
				{ key: "k", label: "kill running" },
			];
		return [
			{ key: "↑↓", label: "select" },
			{ key: "Enter", label: "open" },
			{ key: "Tab", label: "details" },
			{ key: "k", label: "kill running" },
			{ key: "Esc", label: "close" },
		];
	}

	render(width: number): string[] {
		const items = this.items();
		const contentWidth = getContentWidth(width);
		const height = Math.max(1, this.tui.terminal.rows);
		const renderedHeader = renderHeader({
			width,
			title: "Subagents",
			subtitle: `${items.length} agent${items.length === 1 ? "" : "s"}`,
			theme: this.theme,
		});
		const renderedFooter = renderFooter({
			width,
			hints: this.footerHints(),
			padding: 1,
			theme: this.theme,
		});
		const bodyHeight = Math.max(0, height - renderedHeader.length - renderedFooter.length);
		const body = renderSplitPane({
			width: contentWidth,
			height: bodyHeight,
			left: (paneWidth, paneHeight) => this.listLines(items, paneWidth, paneHeight),
			right: (paneWidth, paneHeight) =>
				this.detailLines(items[this.selection.selected], paneWidth, paneHeight),
			narrowPane: this.transcriptFocused ? "right" : "left",
			breakpoint: 100,
			leftRatio: 0.36,
			minLeftWidth: 32,
			maxLeftWidth: 46,
			minRightWidth: 1,
			divider: this.theme.fg(this.transcriptFocused ? "accent" : "borderMuted", " │ "),
		});
		return renderFullscreenScreen({
			width,
			height,
			title: "Subagents",
			subtitle: `${items.length} agent${items.length === 1 ? "" : "s"}`,
			body,
			keyHints: this.footerHints(),
			footerPadding: 1,
			theme: this.theme,
		});
	}

	handleInput(data: string): void {
		const items = this.items();
		if (matchesKey(data, "escape")) {
			if (this.killArmed) {
				this.killArmed = false;
				this.tui.requestRender();
				return;
			}
			if (this.transcriptFocused) {
				this.transcriptFocused = false;
				this.tui.requestRender();
			} else this.done();
			return;
		}
		if (data === "k" || data === "K") {
			const item = items[this.selection.selected];
			if (!item || item.result.done) {
				this.killArmed = false;
				this.tui.requestRender();
				return;
			}
			if (!this.killArmed) {
				this.killArmed = true;
				this.tui.requestRender();
				return;
			}
			this.killTask(item.runId, item.taskId);
			this.killArmed = false;
			this.tui.requestRender();
			return;
		}
		this.killArmed = false;
		if (matchesKey(data, "enter") && this.open) {
			const item = items[this.selection.selected];
			if (item) this.open(item.taskId);
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "enter")) {
			if (items.length > 0) {
				this.transcriptFocused = !this.transcriptFocused;
				if (this.transcriptFocused) {
					this.followTail = !items[this.selection.selected].result.done;
					if (this.followTail) this.transcript.end(true);
					else this.transcript.home();
				}
			}
			this.tui.requestRender();
			return;
		}
		if (this.transcriptFocused) {
			if (matchesKey(data, "up")) this.transcript.scrollBy(-1);
			else if (matchesKey(data, "down")) this.transcript.scrollBy(1);
			else if (matchesKey(data, "pageUp")) this.transcript.pageBy(-1);
			else if (matchesKey(data, "pageDown")) this.transcript.pageBy(1);
			else if (matchesKey(data, "home")) this.transcript.home();
			else if (matchesKey(data, "end")) this.transcript.end(true);
			this.followTail = this.transcript.followEnd;
		} else if (matchesKey(data, "up")) {
			this.selection.moveBy(-1, items.length);
			this.selectedKey = items[this.selection.selected]?.key;
			this.transcript.end(true);
			this.followTail = true;
		} else if (matchesKey(data, "down")) {
			this.selection.moveBy(1, items.length);
			this.selectedKey = items[this.selection.selected]?.key;
			this.transcript.end(true);
			this.followTail = true;
		}
		this.tui.requestRender();
	}

	invalidate(): void {}

	dispose(): void {
		this.unsubscribe();
	}
}

interface SubagentThreadItem {
	runId: string;
	startedAt: number;
	result: SubagentResultView;
}

export interface SubagentThreadGroup {
	key: string;
	startedAt: number;
	items: SubagentThreadItem[];
}

const ACTIVE_STANDALONE_GROUP_KEY = "standalone:active";

function compareThreadItems(a: SubagentThreadItem, b: SubagentThreadItem): number {
	return (
		a.startedAt - b.startedAt ||
		a.result.index - b.result.index ||
		a.runId.localeCompare(b.runId) ||
		a.result.taskId.localeCompare(b.result.taskId)
	);
}

export function buildThreadGroups(runs: SubagentDetails[]): SubagentThreadGroup[] {
	const groups = new Map<string, SubagentThreadGroup>();
	for (const run of [...runs].sort(
		(a, b) => a.startedAt - b.startedAt || a.runId.localeCompare(b.runId),
	)) {
		for (const result of run.results) {
			const persistentSessionId =
				result.mode === "persistent" && result.sessionId ? result.sessionId : undefined;
			const key = persistentSessionId ? `session:${persistentSessionId}` : `run:${run.runId}`;
			let group = groups.get(key);
			if (!group) {
				group = { key, startedAt: run.startedAt, items: [] };
				groups.set(key, group);
			}
			const item = { runId: run.runId, startedAt: run.startedAt, result };
			const existing = persistentSessionId
				? group.items.findIndex((candidate) => candidate.result.sessionId === persistentSessionId)
				: -1;
			if (existing >= 0) group.items[existing] = item;
			else group.items.push(item);
		}
	}

	const activeStandaloneGroups = [...groups.values()].filter(
		(group) => group.key.startsWith("run:") && group.items.some((item) => !item.result.done),
	);
	if (activeStandaloneGroups.length >= 2) {
		for (const group of activeStandaloneGroups) groups.delete(group.key);
		groups.set(ACTIVE_STANDALONE_GROUP_KEY, {
			key: ACTIVE_STANDALONE_GROUP_KEY,
			startedAt: Math.min(...activeStandaloneGroups.map((group) => group.startedAt)),
			items: activeStandaloneGroups.flatMap((group) => group.items),
		});
	}

	return [...groups.values()]
		.map((group) => ({
			...group,
			items: group.items.sort(compareThreadItems),
		}))
		.sort((a, b) => a.startedAt - b.startedAt || a.key.localeCompare(b.key));
}

function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** Retryable provider failures are internal recovery attempts, not thread output. */
function visibleThreadMessages(messages: readonly Message[]): Message[] {
	return messages.filter(
		(message) => message.role !== "assistant" || !isTransientProviderFailure(message),
	);
}

function threadKey(item: SubagentThreadItem): string {
	return item.result.sessionId ? `session:${item.result.sessionId}` : `task:${item.result.taskId}`;
}

export interface ThreadState {
	editor: Editor;
	scroll: ScrollViewportController;
	pending?: boolean;
	error?: string;
}

export interface ThreadInteraction {
	states: Map<string, ThreadState>;
	sessionState(id: string): string | undefined;
	send(item: SubagentThreadItem, text: string): Promise<void>;
	killTask?(runId: string, taskId: string): void;
	killAll?(): void;
	keybindings?: KeybindingsManager;
	hideThinking?: boolean;
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
	editorPadding?: number;
	toolsExpanded?: boolean;
	activity?(item: SubagentThreadItem): ChildActivity | undefined;
	git?(result: SubagentResultView, requestRender: () => void): GitContext | undefined;
	modelName?(model: string): string | undefined;
	quota?(provider?: string, account?: string): CodexQuota | undefined;
}

/** Full-screen child conversation. */
export class SubagentThreadView implements Component {
	private readonly selection = new SelectableViewportController();
	focused = false;
	private controls = false;
	private selectedThread?: string;
	private readonly presentation = createMinimalToolPresentations();
	private seededSequenceKey = "";
	private expanded: boolean;
	private details = false;
	private killArmed?: "task" | "all";
	private selectedGroupKey?: string;
	private readonly selectedByGroup = new Map<string, number>();
	private spinnerFrame = 0;
	private visibleRunning = false;
	private readonly unsubscribeAnimation: () => void;
	private readonly unsubscribe: () => void;
	private cachedTranscript?: {
		key: string;
		width: number;
		expanded: boolean;
		showImages: boolean;
		fallback: string | undefined;
		messages: Message[];
		lines: string[];
	};

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly getRuns: () => SubagentDetails[],
		subscribe: (listener: () => void) => () => void,
		private readonly done: () => void,
		private readonly interaction: ThreadInteraction,
		initialTaskId?: string,
		initialGroupKey?: string,
	) {
		this.expanded = interaction.toolsExpanded ?? false;
		const groups = this.groups();
		const initialGroup =
			groups.find((group) => group.key === initialGroupKey) ??
			groups.find((group) => group.items.some((item) => item.result.taskId === initialTaskId)) ??
			groups[0];
		if (initialGroup) {
			this.selectedGroupKey = initialGroup.key;
			const initial = initialGroup.items.findIndex((item) => item.result.taskId === initialTaskId);
			this.selection.selected = initial >= 0 ? initial : 0;
			this.selectedByGroup.set(initialGroup.key, this.selection.selected);
			this.selectedThread = threadKey(initialGroup.items[this.selection.selected]);
		}
		this.unsubscribe = subscribe(() => this.tui.requestRender());
		this.unsubscribeAnimation = subscribeProcessAnimation(() => {
			if (!this.visibleRunning) return;
			this.spinnerFrame++;
			this.tui.requestRender();
		}, WORKING_FRAME_INTERVAL_MS);
	}

	private groups(): SubagentThreadGroup[] {
		return buildThreadGroups(this.getRuns());
	}

	private currentGroup(
		groups: SubagentThreadGroup[],
	): { group: SubagentThreadGroup; index: number } | undefined {
		if (groups.length === 0) return undefined;
		// A standalone group can split when a sibling finishes. Follow the conversation, not its row.
		let index = groups.findIndex((group) =>
			group.items.some((item) => threadKey(item) === this.selectedThread),
		);
		if (index < 0) index = groups.findIndex((group) => group.key === this.selectedGroupKey);
		if (index < 0) index = groups.length - 1;
		const group = groups[index];
		this.selectedGroupKey = group.key;
		const selected = group.items.findIndex((item) => threadKey(item) === this.selectedThread);
		this.selection.selected =
			selected >= 0
				? selected
				: Math.min(this.selectedByGroup.get(group.key) ?? 0, Math.max(0, group.items.length - 1));
		this.selection.update(group.items.length, Math.max(1, group.items.length));
		const item = group.items[this.selection.selected];
		this.selectedThread = threadKey(item);
		return { group, index };
	}

	private conversation(item: SubagentThreadItem): ThreadState {
		const key = threadKey(item);
		const existing = this.interaction.states.get(key);
		if (existing) return existing;
		const scroll = new ScrollViewportController();
		scroll.end(true);
		const editor = new Editor(
			this.tui,
			{
				borderColor: (text) => this.theme.fg("border", text),
				selectList: getSelectListTheme(),
			},
			{ paddingX: this.interaction.editorPadding ?? 0 },
		);
		editor.disableSubmit = true;
		// The first user message is the assignment, not an interactive submission.
		const users = (item.result.messages ?? []).filter((message) => message.role === "user");
		for (const message of users.slice(1)) editor.addToHistory(messageText(message));
		const state = { editor, scroll };
		this.interaction.states.set(key, state);
		return state;
	}

	private disabledReason({ result }: SubagentThreadItem): string | undefined {
		if (!result.done) return result.status === "running" ? undefined : `Agent ${result.status}`;
		if (!result.sessionId || result.mode !== "persistent") return "One-shot agent finished";
		const status = this.interaction.sessionState(result.sessionId);
		return status === "idle" ? undefined : `Session ${status ?? "unavailable"}`;
	}

	private async submit(item: SubagentThreadItem, state: ThreadState): Promise<void> {
		const text = state.editor.getExpandedText();
		if (!text.trim() || state.pending || this.disabledReason(item)) return;
		state.pending = true;
		state.error = undefined;
		this.tui.requestRender();
		try {
			await this.interaction.send(item, text);
			state.editor.addToHistory(text);
			state.editor.setText("");
			state.scroll.end(true);
		} catch (error) {
			state.error = error instanceof Error ? error.message : String(error);
		} finally {
			state.pending = false;
			this.tui.requestRender();
		}
	}

	private sequenceIdentity(item: SubagentThreadItem, messages: readonly Message[]): string {
		const last = messages.at(-1);
		let lastIdentity = "none";
		if (last && typeof last === "object") {
			const record = last as unknown as Record<string, unknown>;
			lastIdentity = JSON.stringify({
				role: record.role,
				ts: record.timestamp,
				id: record.toolCallId ?? record.id,
				// A live partial assistant message grows in place: without its
				// ordered content identity a newly streamed tool call would not
				// reseed grouping before message_end.
				content: messageContentIdentity(record.content),
			});
		}
		return `${item.runId}:${item.result.taskId}:${messages.length}:${lastIdentity}`;
	}

	private contentLines(item: SubagentThreadItem, messages: Message[], width: number): string[] {
		const sequenceKey = this.sequenceIdentity(item, messages);
		const fallback = messages.length ? undefined : item.result.output;
		// Kitty placements are deletable by Pi when an overlay scrolls or closes. iTerm2
		// images cannot be reliably cleared from a pinned overlay; keep its text fallback.
		const showImages =
			this.interaction.showImages !== false && getCapabilities().images === "kitty";
		const cached = this.cachedTranscript;
		if (
			cached?.key === sequenceKey &&
			cached.width === width &&
			cached.showImages === showImages &&
			cached.fallback === fallback &&
			cached.expanded === this.expanded &&
			messages.length === cached.messages.length &&
			messages.every((message, i) => message === cached.messages[i])
		)
			return cached.lines;
		this.cachedTranscript = undefined;
		const pad = this.interaction.outputPad ?? CHAT_PADDING;
		const markdownTheme = getMarkdownTheme();
		if (this.seededSequenceKey !== sequenceKey) {
			this.seededSequenceKey = sequenceKey;
			this.presentation.tracker.reset();
			this.presentation.reset();
			seedSessionTopology(messages, this.presentation.tracker, GROUPED_TOOL_NAMES, {
				nonBreakingToolNames: ["announce_step"],
			});
		}
		const components: Component[] = [];
		const pendingTools = new Map<string, ToolExecutionComponent>();
		if (messages[0]?.role !== "user")
			components.push(new UserMessageComponent(item.result.task, markdownTheme, pad));

		for (const message of messages) {
			if (message.role === "user") {
				components.push(new UserMessageComponent(messageText(message), markdownTheme, pad));
				continue;
			}
			if (message.role === "assistant") {
				components.push(
					new AssistantMessageComponent(
						message,
						this.interaction.hideThinking ?? false,
						markdownTheme,
						"Thinking...",
						pad,
					),
				);
				for (const part of message.content) {
					if (part.type !== "toolCall" || part.name === "announce_step") continue;
					const tool = new ToolExecutionComponent(
						part.name,
						part.id,
						part.arguments,
						{ showImages, imageWidthCells: this.interaction.imageWidthCells, outputPad: pad },
						renderOnlyToolDefinition(part.name, this.presentation.presentations),
						this.tui,
						item.result.cwd,
					);
					tool.setExpanded(this.expanded);
					components.push(tool);
					pendingTools.set(part.id, tool);
				}
				continue;
			}
			if (message.role !== "toolResult") continue;
			const tool = pendingTools.get(message.toolCallId);
			if (tool) {
				const content = showImages
					? message.content.filter(
							(part) => part.type !== "image" || /^[a-z0-9+/]+={0,2}$/i.test(part.data),
						)
					: message.content;
				tool.updateResult({ ...message, content });
				pendingTools.delete(message.toolCallId);
			}
		}

		if (fallback) components.push(new Markdown(fallback, pad, 0, markdownTheme));
		const lines = components.flatMap((component) => component.render(width));
		if (!pendingTools.size) {
			// Quiet animation and scrolling reuse the transcript, including Pi's Kitty IDs.
			// Pending tools render each frame for shimmer. Live RPC updates replace the message.
			// Notifications and errors stay independent of transcript changes.
			this.cachedTranscript = {
				key: sequenceKey,
				width,
				expanded: this.expanded,
				showImages,
				fallback,
				messages,
				lines: [...lines],
			};
		}
		return lines;
	}

	private notificationLines(item: SubagentThreadItem, width: number): string[] {
		const lines: string[] = [];
		const uiState = item.result.uiState;
		for (const notification of uiState?.notifications ?? []) {
			const color =
				notification.type === "error"
					? "error"
					: notification.type === "warning"
						? "warning"
						: "muted";
			lines.push("", ...new Text(this.theme.fg(color, notification.message), 1, 0).render(width));
		}
		if (item.result.error)
			lines.push("", ...new Text(this.theme.fg("error", item.result.error), 1, 0).render(width));
		return lines;
	}

	private controlsText(item: SubagentThreadItem, anyRunning: boolean, width: number): string[] {
		if (this.killArmed === "all")
			return [width < 34 ? "KILL all? K" : "Shift+K again to KILL ALL agents", "Esc cancel"];
		if (this.killArmed === "task")
			return [width < 28 ? "KILL child? k" : "k again to KILL this agent", "Esc cancel"];
		if (!this.controls) return [];
		return [
			"Tab editor",
			"Esc parent",
			"←/→ switch",
			"↑/↓ recall in editor",
			"PgUp/PgDn scroll",
			"Ctrl+O details",
			...(!this.disabledReason(item)
				? [item.result.done ? "Enter resume in editor" : "Enter steer in editor"]
				: []),
			...(!item.result.done && this.interaction.killTask ? ["k kill"] : []),
			...(anyRunning && this.interaction.killAll ? ["Shift+K kill all"] : []),
		];
	}

	render(width: number): string[] {
		const groups = this.groups();
		const current = this.currentGroup(groups);
		const height = Math.max(1, this.tui.terminal.rows);
		if (!current) {
			this.visibleRunning = false;
			return renderFullscreenScreen({
				width,
				height,
				title: "Subagents",
				body: [this.theme.fg("muted", "No subagents in this session.")],
				keyHints: [{ key: "Esc", label: "return" }],
				footerPadding: 1,
				theme: this.theme,
			});
		}
		const item = current.group.items[this.selection.selected];
		const { result } = item;
		const state = this.conversation(item);
		const siblings = groups.flatMap((group) => group.items);
		const activity = this.interaction.activity?.(item);
		this.visibleRunning = !result.done;
		const position = `Subagent ${siblings.indexOf(item) + 1}/${siblings.length}`;
		const title = `${position} · ${oneLine(result.task.split(/\r?\n/, 1)[0] ?? "") || "Untitled task"}`;
		const knownPercent = result.contextUsage?.percent;
		const disabled = this.disabledReason(item);
		const feedback =
			this.controls || this.details || Boolean(state.error || state.pending || disabled);
		state.editor.focused = this.focused && !this.controls && !disabled && !state.pending;
		const editor = renderChildEditor(
			state.editor,
			Math.max(1, width),
			height >= 6 ? height - 3 : Math.max(1, height - Number(feedback)),
			title,
			result.contextUsage?.tokens != null &&
				result.contextUsage.contextWindow > 0 &&
				typeof knownPercent === "number" &&
				Number.isFinite(knownPercent)
				? knownPercent
				: undefined,
		);
		const room = height - editor.length;
		const innerWidth = Math.max(1, getContentWidth(width));
		const inset = (lines: readonly string[]) => lines.map((line) => insetLine(line, width));
		const messages = visibleThreadMessages(result.messages ?? []);
		const git =
			this.interaction.git?.(result, () => this.tui.requestRender()) ??
			(result.worktree ? { branch: result.worktree.branch, isLinkedWorktree: true } : undefined);
		const status = childStatus(result, messages, innerWidth, {
			git,
			activity,
			modelName: this.interaction.modelName?.(result.model),
			quota: this.interaction.quota?.(
				activity?.model?.provider ?? result.model.split("/")[0],
				activity?.account,
			),
		});
		const controls = this.controlsText(
			item,
			siblings.some(({ result }) => !result.done),
			innerWidth,
		);
		const details = this.details
			? [`${result.mode ?? "ephemeral"} · ${formatCompactUsage(result.usage)}`]
			: [];
		const notice = state.error
			? [this.theme.fg("error", oneLine(state.error))]
			: state.pending
				? [this.theme.fg("muted", "Sending…")]
				: disabled
					? [this.theme.fg(result.error ? "error" : "muted", disabled)]
					: [];
		// Optional widgets and extra status lines yield before the editor. A very
		// short terminal can trade its last transcript row for feedback or controls.
		let remaining = Math.max(0, room - Number(!feedback || room > 2));
		const take = (lines: string[]) => {
			const used = lines.slice(0, remaining);
			remaining -= used.length;
			return used;
		};
		const emergency = take(
			wrapFooterSegments(this.killArmed ? [...controls, ...notice] : notice, innerWidth).filter(
				Boolean,
			),
		);
		const work = childActivityLines(
			result,
			innerWidth,
			this.theme,
			this.spinnerFrame,
			item.startedAt,
			activity,
		);
		const hints = wrapFooterSegments(
			[...(!this.killArmed ? controls : []), ...details].map((line) =>
				this.theme.fg("muted", line),
			),
			innerWidth,
		).filter(Boolean);
		const help = take(hints.slice(0, 1));
		const working = take(work.slice(0, 1));
		const footer = take(status.slice(0, 1));
		help.push(...take(hints.slice(1)));
		footer.push(...take(status.slice(1)));
		const actions = take(work.slice(1));
		const above = take(childWidgetLines(result, "aboveEditor", innerWidth));
		const below = take(childWidgetLines(result, "belowEditor", innerWidth));
		const spacing = take([""]);
		const before = inset([...spacing, ...working, ...actions, ...above, ...emergency, ...help]);
		const after = inset([...below, ...footer]);
		const content = this.contentLines(item, messages, Math.max(1, width)).concat(
			this.notificationLines(item, Math.max(1, width)),
		);
		const transcriptHeight = Math.max(0, room - before.length - after.length);
		state.scroll.update(content.length, transcriptHeight);
		const range = state.scroll.range;
		const body = frameChildTranscript(content, range.start, range.end, width);
		const padding = Array.from({ length: transcriptHeight - body.length }, () =>
			fillLine("", width),
		);
		return [
			...body,
			...padding,
			...before,
			...editor.map((line) => fillLine(line, width)),
			...after,
		];
	}

	private scrollTranscript(scroll: ScrollViewportController, lines: number): void {
		if (scroll.hasOverflow) scroll.scrollBy(lines);
		if (lines > 0 && scroll.offset >= scroll.maxOffset) scroll.end(true);
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return;
		const current = this.currentGroup(this.groups());
		if (current)
			this.scrollTranscript(
				this.conversation(current.group.items[this.selection.selected]).scroll,
				event.wheelDelta,
			);
		// Like Pi's primary viewport, the child owns the wheel even over pinned chrome.
		return { handled: true };
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape")) {
			if (this.killArmed) {
				this.killArmed = undefined;
				this.tui.requestRender();
			} else this.done();
			return;
		}
		const groups = this.groups();
		const current = this.currentGroup(groups);
		if (!current) return;
		const item = current.group.items[this.selection.selected];
		const state = this.conversation(item);
		const kb = this.interaction.keybindings;
		const key = (
			binding: Parameters<KeybindingsManager["matches"]>[1],
			fallback?: Parameters<typeof matchesKey>[1],
		) => kb?.matches?.(data, binding) ?? (fallback !== undefined && matchesKey(data, fallback));
		if (matchesKey(data, "tab")) {
			this.controls = !this.controls;
			this.killArmed = undefined;
		} else if (this.controls && (matchesKey(data, "k") || matchesKey(data, "shift+k"))) {
			const all = matchesKey(data, "shift+k");
			const target = all ? "all" : "task";
			const canKill = all
				? this.interaction.killAll &&
					groups.some((group) => group.items.some(({ result }) => !result.done))
				: this.interaction.killTask && !item.result.done;
			// Never arm or confirm without room to show at least the compact warning.
			if (!canKill || this.tui.terminal.rows < 2 || getContentWidth(this.tui.terminal.columns) < 13)
				this.killArmed = undefined;
			else if (this.killArmed !== target) this.killArmed = target;
			else {
				this.killArmed = undefined;
				if (all) this.interaction.killAll?.();
				else this.interaction.killTask?.(item.runId, item.result.taskId);
			}
		} else {
			this.killArmed = undefined;
			const scroll = state.scroll;
			const page = Math.max(1, scroll.pageSize - 4); // Pi keeps four lines of page overlap.
			if (key("tui.altScreen.pageUp", "pageUp")) this.scrollTranscript(scroll, -page);
			else if (key("tui.altScreen.pageDown", "pageDown")) this.scrollTranscript(scroll, page);
			else if (key("tui.altScreen.lineUp")) this.scrollTranscript(scroll, -1);
			else if (key("tui.altScreen.lineDown")) this.scrollTranscript(scroll, 1);
			else if (key("tui.altScreen.halfPageUp"))
				this.scrollTranscript(scroll, -Math.max(1, Math.floor(scroll.pageSize / 2)));
			else if (key("tui.altScreen.halfPageDown"))
				this.scrollTranscript(scroll, Math.max(1, Math.floor(scroll.pageSize / 2)));
			else if (key("tui.altScreen.top", "ctrl+home") || (this.controls && matchesKey(data, "home")))
				scroll.home();
			else if (
				key("tui.altScreen.bottom", "ctrl+end") ||
				(this.controls && matchesKey(data, "end"))
			)
				scroll.end(true);
			else if (key("app.tools.expand", "ctrl+o")) {
				this.details = !this.details;
				this.expanded = this.details;
			} else if (
				(this.controls || !state.editor.getText()) &&
				(matchesKey(data, "left") || matchesKey(data, "right"))
			) {
				const items = groups.flatMap((group) => group.items);
				const delta = matchesKey(data, "left") ? -1 : 1;
				this.selectedThread = threadKey(
					items[(items.indexOf(item) + delta + items.length) % items.length],
				);
			} else if (
				this.controls &&
				(matchesKey(data, "shift+left") || matchesKey(data, "shift+right"))
			) {
				this.selectedByGroup.set(current.group.key, this.selection.selected);
				const delta = matchesKey(data, "shift+left") ? -1 : 1;
				const next = groups[(current.index + delta + groups.length) % groups.length];
				this.selectedThread = threadKey(
					next.items[this.selectedByGroup.get(next.key) ?? 0] ?? next.items[0]!,
				);
			} else if (!this.controls && !state.pending) {
				if (key("tui.input.submit", "enter")) void this.submit(item, state);
				else if (!this.disabledReason(item)) state.editor.handleInput(data);
			}
		}
		this.tui.requestRender();
	}

	invalidate(): void {
		this.cachedTranscript = undefined;
	}

	dispose(): void {
		this.unsubscribeAnimation();
		this.unsubscribe();
		this.cachedTranscript = undefined;
	}
}
