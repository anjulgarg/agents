import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { CodexQuota } from "./codex-usage.ts";

const RESET_FG = "\x1b[39m";
const BRANCH_ICON = "";
const WORKTREE_ICON = "󰙅";

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;
const RAIL_LIGHT = "─";
const RAIL_HEAVY = "━";
/** Heavy left half, so the rail creeps by half a column instead of jumping. */
const RAIL_HALF = "╸";
/** An editor border rule, including its `↓ N more` overflow form. */
const EDITOR_RULE_PATTERN = /^[─━╸]+(?: ↓ \d+ more [─━╸]*)?$/u;

export interface GitContext {
	branch?: string;
	isLinkedWorktree: boolean;
}

export function statusColor(index: number, text: string): string {
	return `\x1b[38;5;${index}m${text}${RESET_FG}`;
}

export function wrapFooterSegments(segments: readonly string[], width: number): string[] {
	if (width <= 0) return [""];
	const separator = " · ";
	const lines: string[] = [];
	let current = "";

	for (const segment of segments) {
		if (visibleWidth(segment) > width) {
			if (current) lines.push(current);
			const wrapped = wrapTextWithAnsi(segment, width);
			lines.push(...wrapped.slice(0, -1));
			current = wrapped.at(-1) ?? "";
			continue;
		}

		if (!current) {
			current = segment;
			continue;
		}

		const candidate = `${current}${separator}${segment}`;
		if (visibleWidth(candidate) <= width) current = candidate;
		else {
			lines.push(current);
			current = segment;
		}
	}

	if (current || lines.length === 0) lines.push(current);
	return lines;
}

export function formatCwd(cwd: string): string {
	const home = process.env.HOME;
	return home && (cwd === home || cwd.startsWith(`${home}/`)) ? `~${cwd.slice(home.length)}` : cwd;
}

export function formatGitBranch(branch: string, isLinkedWorktree: boolean): string {
	return `${isLinkedWorktree ? WORKTREE_ICON : BRANCH_ICON} ${branch}`;
}

export function formatModelStatus(
	model: string,
	thinkingLevel: string,
	fastMode = false,
	provider?: string,
): string {
	const displayModel = provider === "openrouter" ? model.replace(/^[^:]+:\s*/, "").trim() : model;
	return `${fastMode ? "⚡ " : ""}${displayModel.toLowerCase()} ${thinkingLevel.toLowerCase()}`;
}

export function formatExtensionStatuses(statuses: ReadonlyMap<string, string>): string[] {
	return [...statuses.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([, text]) =>
			text
				.replace(/[\r\n\t]/g, " ")
				.replace(/ +/g, " ")
				.trim(),
		)
		.filter(Boolean);
}

export function formatEditorTopBorder(width: number, sessionTitle: string | undefined): string {
	const title = sessionTitle?.trim();
	if (!title || width < 8) return "─".repeat(Math.max(0, width));
	const compactTitle = truncateToWidth(title, Math.max(1, width - 6), "…");
	const suffix = ` ${compactTitle} ──`;
	return `${"─".repeat(Math.max(2, width - visibleWidth(suffix)))}${suffix}`;
}

/**
 * Locate the editor's bottom rule. Autocomplete rows render below it, so the
 * rule is not reliably the last line; index 0 is the top border and is skipped.
 */
export function findEditorRuleIndex(lines: readonly string[]): number {
	for (let index = lines.length - 1; index > 0; index--) {
		if (EDITOR_RULE_PATTERN.test((lines[index] ?? "").replace(ANSI_PATTERN, ""))) return index;
	}
	return -1;
}

/**
 * Split a border rule at `percent`, promoting spent columns to a heavy rule.
 * Only rule glyphs change, so the `↓ N more` indicator survives the overlay.
 */
export function splitContextRail(rule: string, percent: number): { filled: string; free: string } {
	const columns = [...rule];
	const cells = (Math.min(100, Math.max(0, percent)) / 100) * columns.length;
	let cut = Math.floor(cells);
	const filled = columns
		.slice(0, cut)
		.map((column) => (column === RAIL_LIGHT ? RAIL_HEAVY : column));
	if (cells - cut >= 0.5 && columns[cut] === RAIL_LIGHT) {
		filled.push(RAIL_HALF);
		cut += 1;
	}
	return { filled: filled.join(""), free: columns.slice(cut).join("") };
}

export interface SessionUsageTotals {
	/** Uncached prompt tokens. */
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Pi-compatible cache hit rate for the latest assistant response. */
	latestCacheHitRate?: number;
	/** Total session cost in USD, zero for subscription-backed models. */
	cost: number;
}

/** Pi's CH%: cache hit rate for the latest assistant response. */
export function formatCacheHitRate(totals: SessionUsageTotals): string | undefined {
	if (
		(totals.cacheRead <= 0 && totals.cacheWrite <= 0) ||
		totals.latestCacheHitRate === undefined
	) {
		return undefined;
	}
	return `ch ${totals.latestCacheHitRate.toFixed(1)}%`;
}

/** Total session cost, hidden while it is zero (subscription-backed models). */
export function formatSessionCost(totals: SessionUsageTotals): string | undefined {
	if (!(totals.cost > 0)) return undefined;
	return `$${totals.cost.toFixed(2)}`;
}

function quotaColor(remaining: number, healthyColor: number): number {
	if (remaining <= 10) return 203;
	if (remaining <= 30) return 220;
	return healthyColor;
}

export interface ForemanStatus {
	branch?: string;
	isLinkedWorktree?: boolean;
	cwd: string;
	model: string;
	thinking: string;
	provider?: string;
	fastMode?: boolean;
	context?: string;
	quota?: CodexQuota;
	usage: SessionUsageTotals;
	statuses: ReadonlyMap<string, string>;
}

export function formatContextUsage(tokens: number, limit: number, percent: number): string {
	return `${Math.round(tokens / 1000)}k/${Math.round(limit / 1000)}k (${Math.round(percent)}%)`;
}

/** Parent and child share the same palette, segment order, and wrapping. */
export function foremanStatusSegments(status: ForemanStatus): string[] {
	const { branch, cwd, model, thinking, provider, fastMode, context, quota, usage } = status;
	const hitRate = formatCacheHitRate(usage);
	const cost = formatSessionCost(usage);
	return [
		branch
			? statusColor(150, formatGitBranch(branch, status.isLinkedWorktree ?? false))
			: undefined,
		statusColor(117, formatCwd(cwd)),
		statusColor(183, formatModelStatus(model, thinking, fastMode, provider)),
		context ? statusColor(117, context) : undefined,
		quota?.fiveHourRemaining !== undefined
			? statusColor(quotaColor(quota.fiveHourRemaining, 222), `5h ${quota.fiveHourRemaining}%`)
			: undefined,
		quota?.weeklyRemaining !== undefined
			? statusColor(quotaColor(quota.weeklyRemaining, 150), `7d ${quota.weeklyRemaining}%`)
			: undefined,
		hitRate ? statusColor(122, hitRate) : undefined,
		cost ? statusColor(211, cost) : undefined,
		...formatExtensionStatuses(status.statuses),
	].filter((segment): segment is string => Boolean(segment));
}

export function applyForemanEditorChrome(
	lines: string[],
	width: number,
	borderColor: (text: string) => string,
	title: string | undefined,
	percent: number | undefined,
): string[] {
	if (lines.length > 0 && title) lines[0] = borderColor(formatEditorTopBorder(width, title));
	if (percent !== undefined) {
		const index = findEditorRuleIndex(lines);
		if (index > 0) {
			const { filled, free } = splitContextRail(lines[index]!.replace(ANSI_PATTERN, ""), percent);
			lines[index] = borderColor(filled + free);
		}
	}
	return lines;
}
