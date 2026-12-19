import {
	estimateTokens,
	type CompactionEntry,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const TYPE = "foreman-compaction-receipt";
interface Receipt {
	status: string;
	metrics: string;
	note?: string;
	details: string;
}

export function registerCompactionReceipt(pi: ExtensionAPI): void {
	pi.registerEntryRenderer?.<Receipt>(TYPE, ({ data }, { expanded }, theme) => {
		if (!data || typeof data.status !== "string" || typeof data.metrics !== "string") return;
		const color = data.status.includes("reused")
			? "success"
			: data.status.includes("fallback")
				? "warning"
				: "muted";
		const rows = [theme.fg(color, `◆ Compacted · ${data.status}`)];
		for (const line of [data.metrics, data.note, expanded && data.details]) {
			if (typeof line === "string" && line) rows.push(theme.fg("muted", `  ${line}`));
		}
		return new Text(rows.join("\n"), 1, 0);
	});
}

function tokens(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function appendCompactionReceipt(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	entry: CompactionEntry,
	info: {
		strategy: string;
		elapsed: string;
		details: string;
		reusedMs?: number;
		fallback?: string;
	},
): void {
	// Pi has no fresh provider usage yet. Estimate the summary and retained messages as Pi does.
	const after = ctx.sessionManager
		.buildSessionProjection()
		.messages.reduce((sum, m) => sum + estimateTokens(m), 0);
	const before = entry.tokensBefore;
	const delta = before > 0 ? Math.round((100 * (after - before)) / before) : 0;
	const change = before > 0 ? ` (${delta > 0 ? "+" : ""}${delta}%)` : "";
	const cost = entry.usage?.cost;
	const price =
		cost && Number.isFinite(cost.total) && (cost.total > 0 || cost.totalFromProvider)
			? `${cost.totalFromProvider ? "" : "~"}$${cost.total.toFixed(4)}`
			: "cost unavailable";
	const reused = info.reusedMs !== undefined;
	const status = info.fallback
		? "native fallback"
		: reused
			? "adaptive · checkpoint reused"
			: info.strategy === "adaptive"
				? "adaptive · checkpoint miss"
				: info.strategy;
	pi.appendEntry(TYPE, {
		status,
		metrics: `${tokens(before)} → ~${tokens(after)} tokens${change} · ${info.elapsed}s · ${reused ? "$0.00 now" : price}`,
		note:
			info.reusedMs !== undefined
				? `Checkpoint generated in ${(info.reusedMs / 1000).toFixed(1)}s · ${price}`
				: info.fallback
					? `Reason: ${info.fallback}`
					: undefined,
		details: info.details,
	} satisfies Receipt);
}
