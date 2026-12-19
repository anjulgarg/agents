import type { Message } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Editor, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { WORKING_FRAMES } from "../announce-step.ts";
import {
	applyForemanEditorChrome,
	foremanStatusSegments,
	formatContextUsage,
	wrapFooterSegments,
	type GitContext,
} from "../lib/foreman-chrome.ts";
import type { CodexQuota } from "../lib/codex-usage.ts";
import { STATUS_KEY as TOKEN_SPEED_STATUS_KEY } from "../token-speed.ts";
import { fillLine } from "../lib/tui/index.ts";
import type { ChildActivity } from "./child-activity.ts";
import type { ContextUsageSnapshot, SubagentResultView } from "./contracts.ts";

export function oneLine(text: string): string {
	return stripVTControlCharacters(text)
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim();
}

export function childContextLabel(context: ContextUsageSnapshot | undefined): string | undefined {
	if (!context || !Number.isFinite(context.contextWindow) || context.contextWindow <= 0) return;
	const { tokens, contextWindow, percent } = context;
	if (
		tokens === null ||
		!Number.isFinite(tokens) ||
		tokens < 0 ||
		percent === null ||
		!Number.isFinite(percent)
	)
		return `unknown/${Math.round(contextWindow / 1000)}k`;
	return formatContextUsage(tokens, contextWindow, percent);
}

export function childStatus(
	result: SubagentResultView,
	messages: readonly Message[],
	width: number,
	metadata: { git?: GitContext; modelName?: string; activity?: ChildActivity; quota?: CodexQuota },
): string[] {
	const { activity, git, quota, modelName } = metadata;
	const assistant = messages.findLast(
		(message) => message.role === "assistant" && message !== activity?.partialAssistant,
	);
	// Streaming usage can arrive before message_end; only a completed response has a stop reason
	// and finalized usage. Never substitute the cumulative cache ratio for the latest prompt.
	const latestUsage = assistant?.role === "assistant" ? assistant.usage : undefined;
	const promptTokens =
		latestUsage && latestUsage.input + latestUsage.cacheRead + latestUsage.cacheWrite;
	const [provider, ...parts] = result.model.split("/");
	const status = result.uiState?.statuses ?? {};
	const statuses = new Map(
		Object.entries(status).filter(
			([key]) =>
				key !== "mcp" && key !== "plan-mode" && key !== "working" && key !== TOKEN_SPEED_STATUS_KEY,
		),
	);
	if (status[TOKEN_SPEED_STATUS_KEY])
		statuses.set(TOKEN_SPEED_STATUS_KEY, status[TOKEN_SPEED_STATUS_KEY]);
	return wrapFooterSegments(
		foremanStatusSegments({
			branch: git?.branch ? oneLine(git.branch) : undefined,
			isLinkedWorktree: git?.isLinkedWorktree,
			cwd: oneLine(result.cwd),
			model: oneLine(
				activity?.model?.name ||
					modelName ||
					(parts.length ? parts.join("/") : provider) ||
					"No model",
			),
			thinking: oneLine(activity?.model?.thinking || result.thinking),
			provider: activity?.model?.provider ?? (parts.length ? provider : undefined),
			context: childContextLabel(result.contextUsage),
			quota,
			usage: {
				...result.usage,
				latestCacheHitRate:
					promptTokens && promptTokens > 0 && latestUsage
						? (latestUsage.cacheRead / promptTokens) * 100
						: undefined,
			},
			statuses,
		}),
		width,
	);
}

function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function childActivityLines(
	result: SubagentResultView,
	width: number,
	theme: Theme,
	frame: number,
	startedAt: number,
	activity?: ChildActivity,
): string[] {
	if (result.done) return [];
	const phase =
		result.status === "queued"
			? "Queued"
			: result.status === "stopping"
				? "Stopping and cleaning up"
				: result.status === "starting"
					? "Starting"
					: undefined;
	const step =
		phase ??
		activity?.step ??
		(!activity?.startedAt && result.uiState?.statuses.working
			? oneLine(result.uiState.statuses.working).replace(/[.!?…]+$/, "")
			: "Working");
	const animation = theme.fg("accent", WORKING_FRAMES[frame % WORKING_FRAMES.length]!);
	const suffix = theme.fg(
		"muted",
		` · ${formatElapsed(Date.now() - (activity?.startedAt ?? startedAt))}`,
	);
	const line = `${animation} ${truncateToWidth(theme.fg("muted", `${step}...`), Math.max(1, width - visibleWidth(animation + suffix) - 1), "…")}${suffix}`;
	return [line, ...(phase ? [] : (activity?.renderActions(width, theme) ?? []))];
}

export function childWidgetLines(
	result: SubagentResultView,
	placement: "aboveEditor" | "belowEditor",
	width: number,
): string[] {
	return Object.values(result.uiState?.widgets ?? {})
		.filter((widget) => widget.placement === placement)
		.flatMap((widget) => new Text(widget.lines.join("\n"), 0, 0).render(width));
}

/** Preserve both rules and the cursor even when Pi's five-line minimum exceeds the terminal. */
export function renderChildEditor(
	editor: Editor,
	width: number,
	height: number,
	title: string,
	percent: number | undefined,
): string[] {
	const focused = editor.focused;
	editor.focused = true;
	const lines = editor.render(width);
	editor.focused = focused;
	const cursor = Math.max(
		1,
		lines.findIndex((line) => line.includes(CURSOR_MARKER)),
	);
	if (!focused) lines[cursor] = lines[cursor]!.replace(CURSOR_MARKER, "");
	applyForemanEditorChrome(lines, width, editor.borderColor, title, percent);
	if (height === 1) return [lines[cursor]!];
	if (height === 2) return [lines[0]!, lines[cursor]!];
	if (lines.length <= height) return lines;
	const start = Math.max(1, cursor - (height - 3));
	return [lines[0]!, ...lines.slice(start, start + height - 2), lines.at(-1)!];
}

/** A clipped Kitty placement must never paint over the pinned editor or another conversation. */
export function frameChildTranscript(
	lines: readonly string[],
	start: number,
	end: number,
	width: number,
): string[] {
	const visible = lines.slice(start, end).map((line, index) => {
		const kitty = /\x1b_G([^;]+);/.exec(line);
		if (!kitty) return fillLine(line, width);
		const rows = Number(/(?:^|,)r=(\d+)(?:,|$)/.exec(kitty[1]!)?.[1]);
		const columns = Number(/(?:^|,)c=(\d+)(?:,|$)/.exec(kitty[1]!)?.[1]);
		return rows > 0 && index + rows <= end - start && columns > 0 && columns <= width
			? fillLine(line, width)
			: fillLine("[Image outside viewport]", width);
	});
	return visible;
}
