import {
	estimateTokens,
	getMarkdownTheme,
	type CompactionEntry,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";

const TYPE = "foreman-compaction-receipt";
interface Receipt {
	compactionId?: string;
	idle?: boolean;
	status: string;
	metrics: string;
	note?: string;
	details: string;
}

export function registerCompactionReceipt(
	pi: ExtensionAPI,
	getSession: () => ExtensionContext["sessionManager"] | undefined,
): void {
	pi.registerEntryRenderer?.<Receipt>(TYPE, ({ data, parentId }, { expanded }, theme) => {
		if (!data || typeof data.status !== "string" || typeof data.metrics !== "string") return;
		if (data.idle && !expanded)
			return new Text(
				theme.fg("muted", `∷ Compacted while idle · ${data.metrics.split(" · ")[0]}`),
				1,
				0,
			);
		const receipt = new Container();
		let header = theme.fg("accent", "◆ Compacted");
		for (const part of data.status.split(" · ")) {
			const color = part.includes("reused")
				? "success"
				: part.includes("fallback")
					? "warning"
					: "muted";
			header += theme.fg("muted", " · ") + theme.fg(color, part);
		}
		receipt.addChild(new Text(header, 1, 0));
		// Pi already shows the summary when Ctrl+O expands the transcript.
		const id = data.compactionId ?? parentId;
		const entry = !expanded && id ? getSession()?.getEntry(id) : undefined;
		if (entry?.type === "compaction" && entry.summary)
			receipt.addChild(new Markdown(entry.summary, 3, 1, getMarkdownTheme()));
		const rows: string[] = [];
		for (const line of [data.metrics, data.note, expanded && data.details]) {
			if (typeof line === "string" && line) rows.push(theme.fg("muted", `  ${line}`));
		}
		receipt.addChild(new Text(rows.join("\n"), 1, 0));
		return receipt;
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
		idle?: boolean;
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
		compactionId: entry.id,
		idle: info.idle,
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
