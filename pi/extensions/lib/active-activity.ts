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
	sliceByColumn,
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
const TITLE_PAUSE_MS = 700;
const TITLE_STEP_MS = 200;
const SEPARATOR = " · ";
type Kind = "job" | "subagent";
type UI = ExtensionContext["ui"];
type Host = { tui: TUI; theme: Theme };

export interface ActivityRow {
	id: string;
	label: string;
	startedAt: number;
	status: string;
	presetName?: string;
	model?: string;
	thinking?: string;
	tokens?: string;
	open(): void;
}

function singleLine(text: string | undefined): string {
	return stripVTControlCharacters(text ?? "")
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim();
}

export function activityTitleParts(presetName?: string, label?: string) {
	const preset = singleLine(presetName);
	const title = singleLine(label);
	return { preset, title: preset && title === "Subagent" ? "" : title };
}

export function compactActivityModel(model?: string, thinking?: string): string {
	const id = singleLine(model);
	// A model ID can itself contain slashes. Remove only the provider segment.
	const unqualified = id.slice(id.indexOf("/") + 1);
	const display = unqualified.replace(/^(gpt-\d+(?:\.\d+)?)-(sol|luna|terra)$/, "$1 $2");
	return display ? [display, singleLine(thinking)].filter(Boolean).join(" ") : "";
}

export function activityDuration(startedAt: number, now: number): string {
	const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
	return elapsed < 60
		? `${elapsed}s`
		: `${Math.floor(elapsed / 60)}m ${String(elapsed % 60).padStart(2, "0")}s`;
}

/** Shift a clipped title once, in visible columns, then hold its final window. */
export function scrollActivityTitle(title: string, width: number, selectedForMs = 0): string {
	if (width <= 0) return "";
	const overflow = visibleWidth(title) - width;
	if (overflow <= 0) return title;
	const offset = Math.min(
		overflow,
		Math.max(0, 1 + Math.floor((selectedForMs - TITLE_PAUSE_MS) / TITLE_STEP_MS)),
	);
	return offset > 0
		? sliceByColumn(title, offset, width, true) || "…"
		: truncateToWidth(title, width, "…");
}

export function layoutActivityText(
	width: number,
	preset: string,
	title: string,
	metadata: {
		overflow?: string;
		marker?: string;
		status?: string;
		model?: string;
		tokens?: string;
		duration?: string;
	},
	selectedForMs?: number,
): { heading: string; suffix: string } {
	const { overflow, marker, status, model, tokens, duration } = metadata;
	const prefix = preset && title ? preset + SEPARATOR : preset;
	const prefixWidth = visibleWidth(prefix);
	const suffix = [
		[overflow, marker, status, model, tokens, duration],
		[overflow, marker, status, tokens, duration],
		[overflow, marker, status, duration],
		[marker, duration],
		[marker],
	]
		.map((parts) => parts.filter(Boolean).join("  ·  "))
		.find((text, i) => visibleWidth(text) + prefixWidth + [22, 22, 16, 6, 6][i] <= width);
	const paddedSuffix = suffix ? `  ${suffix}  ` : "";
	const headingWidth = width - visibleWidth(paddedSuffix);
	const titleWidth = headingWidth - prefixWidth;
	const heading =
		titleWidth > 0 ? prefix + scrollActivityTitle(title, titleWidth, selectedForMs) : preset;
	return { heading: fillLine(heading, headingWidth), suffix: paddedSuffix };
}

export function hasActiveActivity(pi: ExtensionAPI): boolean {
	let busy = false;
	pi.events.emit(CHANNEL, (owner: ActivityList) => {
		busy = owner.busy;
	});
	return busy;
}

class ActivityList {
	get busy() {
		return this.promptOpen || this.rows.length > 0;
	}

	private readonly sources = new Map<Kind, ActivityRow[]>();
	private readonly viewport = new ScrollViewportState();
	private rows: Array<{ key: string; kind: Kind; row: ActivityRow }> = [];
	private selected?: string;
	private scroll?: { title: string; startedAt: number };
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
		if (!this.rows.some(({ key }) => key === this.selected)) this.select();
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
		this.select();
		this.stop();
		this.host = undefined;
	}

	private select(key?: string): void {
		if (key !== this.selected) this.scroll = undefined;
		this.selected = key;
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
				this.select(this.rows[Math.min(index + (down ? 1 : -1), this.rows.length - 1)]?.key);
				tui?.requestRender();
				return { consume: true };
			}
			if (index >= 0 && (matchesKey(data, "enter") || matchesKey(data, "escape"))) {
				this.select();
				tui?.requestRender();
				if (matchesKey(data, "enter")) this.rows[index].row.open();
				return { consume: true };
			}
		}
		if (this.selected) {
			this.select();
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
			const duration = activityDuration(row.startedAt, now);
			const overflow =
				i === MAX_ROWS - 1 && end < this.rows.length ? `+${this.rows.length - end}` : "";
			const status = running ? "" : row.status;
			const { preset, title } = activityTitleParts(row.presetName, row.label);
			if (selected && kind === "subagent" && this.scroll?.title !== title)
				this.scroll = { title, startedAt: now };
			const { heading, suffix } = layoutActivityText(
				width - visibleWidth(prefix),
				preset,
				title,
				{
					overflow,
					marker: kind === "job" ? "job" : "",
					status,
					model: kind === "job" ? row.model : compactActivityModel(row.model, row.thinking),
					tokens: row.tokens,
					duration,
				},
				selected && this.scroll ? now - this.scroll.startedAt : undefined,
			);
			const line = truncateToWidth(
				prefix +
					(selected ? theme.bold(theme.fg("text", heading)) : theme.fg("muted", heading)) +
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
