import { stripVTControlCharacters } from "node:util";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type TUI,
	type Component,
} from "@earendil-works/pi-tui";
import { subscribeProcessAnimation } from "./animation-coordinator.ts";
import { fillLine, ScrollViewportState } from "./tui/index.ts";

const CHANNEL = "foreman:active-activity";
const MAX_ROWS = 4;
const FRAMES = ["◐", "◓", "◑", "◒"];
type Kind = "job" | "subagent";
type UI = ExtensionContext["ui"];
type Host = { tui: TUI; theme: Theme };

export interface ActivityRow {
	id: string;
	label: string;
	startedAt: number;
	status: string;
	model?: string;
	tokens?: string;
	open(): void;
}

class ActivityList {
	private readonly sources = new Map<Kind, ActivityRow[]>();
	private readonly viewport = new ScrollViewportState();
	private rows: Array<{ key: string; kind: Kind; row: ActivityRow }> = [];
	private selected?: string;
	private host?: Host;
	private removeWidget?: () => void;
	private cleanup?: () => void;
	private closed = false;
	promptOpen = false;

	attach(tui: TUI, theme: Theme): void {
		this.removeWidget?.();
		this.removeWidget = undefined;
		this.host = { tui, theme };
	}

	update(kind: Kind, rows: ActivityRow[], ui?: UI): void {
		if (this.closed) return;
		this.sources.set(kind, rows);
		this.rows = [...this.sources]
			.flatMap(([kind, rows]) => rows.map((row) => ({ key: `${kind}:${row.id}`, kind, row })))
			.sort((a, b) => a.row.startedAt - b.row.startedAt);
		if (!this.rows.some(({ key }) => key === this.selected)) this.selected = undefined;
		if (!this.rows.length) return this.stop();
		if (ui && !this.host) {
			ui.setWidget(
				CHANNEL,
				(tui, theme) => {
					this.host = { tui, theme };
					return { render: this.render, invalidate() {} };
				},
				{ placement: "belowEditor" },
			);
			this.removeWidget = () => {
				ui.setWidget(CHANNEL, undefined);
				this.host = undefined;
			};
		}
		if (ui && !this.cleanup) {
			const unsubscribe = ui.onTerminalInput((data) => this.input(data));
			const stopAnimation = subscribeProcessAnimation(() => this.host?.tui.requestRender());
			this.cleanup = () => {
				unsubscribe();
				stopAnimation();
			};
		}
		this.host?.tui.requestRender();
	}

	private stop(): void {
		this.cleanup?.();
		this.cleanup = undefined;
		this.removeWidget?.();
		this.removeWidget = undefined;
		this.host?.tui.requestRender();
	}

	dispose(): void {
		this.closed = true;
		this.sources.clear();
		this.rows = [];
		this.selected = undefined;
		this.stop();
		this.host = undefined;
	}

	private input(data: string): { consume: true } | undefined {
		const down = matchesKey(data, "down");
		if (isKeyRelease(data) || (!this.selected && !down)) return;
		const tui = this.host?.tui;
		const editor = (
			tui as (TUI & { getFocusedComponent?(): Component | null }) | undefined
		)?.getFocusedComponent?.();
		const index = this.rows.findIndex(({ key }) => key === this.selected);
		if (
			!this.promptOpen &&
			!tui?.hasOverlay() &&
			editor instanceof CustomEditor &&
			!editor.isShowingAutocomplete() &&
			!editor.getText()
		) {
			if (down || (index >= 0 && matchesKey(data, "up"))) {
				this.selected = this.rows[Math.min(index + (down ? 1 : -1), this.rows.length - 1)]?.key;
				tui?.requestRender();
				return { consume: true };
			}
			if (index >= 0 && (matchesKey(data, "enter") || matchesKey(data, "escape"))) {
				this.selected = undefined;
				tui?.requestRender();
				if (matchesKey(data, "enter")) this.rows[index].row.open();
				return { consume: true };
			}
		}
		if (this.selected) {
			this.selected = undefined;
			tui?.requestRender();
		}
	}

	render = (width: number): string[] => {
		const theme = this.host?.theme;
		if (!theme || !this.rows.length) return [];
		const index = this.rows.findIndex(({ key }) => key === this.selected);
		this.viewport.update(this.rows.length, MAX_ROWS);
		const { start, end } = index < 0 ? this.viewport.home() : this.viewport.reveal(index);
		const now = Date.now();
		const frame = FRAMES[Math.floor(now / 360) % FRAMES.length];
		return this.rows.slice(start, end).map(({ row, kind }, i) => {
			const selected = start + i === index;
			const running = row.status === "running";
			const icon = running ? frame : row.status === "queued" ? "○" : "◌";
			const prefix = theme.fg(selected || running ? "accent" : "dim", selected ? "›" : icon) + " ";
			const elapsed = Math.max(0, Math.floor((now - row.startedAt) / 1000));
			const duration =
				elapsed < 60
					? `${elapsed}s`
					: `${Math.floor(elapsed / 60)}m ${String(elapsed % 60).padStart(2, "0")}s`;
			const overflow =
				i === MAX_ROWS - 1 && end < this.rows.length ? `+${this.rows.length - end}` : "";
			const status = running ? "" : row.status;
			const marker = kind === "job" ? "job" : "";
			const tokens = row.tokens;
			const metadata = [
				[overflow, marker, status, row.model, tokens, duration],
				[overflow, marker, status, tokens, duration],
				[overflow, marker, status, duration],
				[marker, duration],
				[marker],
			]
				.map((parts) => parts.filter(Boolean).join("  ·  "))
				.find((text, i) => visibleWidth(text) + [24, 24, 18, 8, 8][i] <= width);
			const suffix = metadata ? `  ${metadata}  ` : "";
			const label = stripVTControlCharacters(row.label)
				.replace(/[\s\p{Cc}]+/gu, " ")
				.trim();
			const title = fillLine(label, width - visibleWidth(prefix) - visibleWidth(suffix));
			const line = truncateToWidth(
				prefix +
					(selected ? theme.bold(theme.fg("text", title)) : theme.fg("muted", title)) +
					theme.fg(selected ? "accent" : "dim", suffix),
				width,
				"",
			);
			return selected ? theme.bg("selectedBg", line) : line;
		});
	};
}

/** The optional extensions share one list through Pi's synchronous, runtime-scoped bus. */
export function getActivityList(pi: ExtensionAPI): ActivityList {
	let list: ActivityList | undefined;
	pi.events.emit(CHANNEL, (owner: ActivityList) => {
		list = owner;
	});
	if (list) return list;
	const owner = new ActivityList();
	const unsubscribe = pi.events.on(CHANNEL, (request) => {
		if (typeof request === "function") request(owner);
	});
	pi.on("ui_prompt_start", () => {
		owner.promptOpen = true;
	});
	pi.on("ui_prompt_end", () => {
		owner.promptOpen = false;
	});
	pi.on("session_shutdown", () => {
		unsubscribe();
		owner.dispose();
	});
	return owner;
}
