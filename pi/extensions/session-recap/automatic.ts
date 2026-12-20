import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AWAY_MS, prepareRecap } from "./core.ts";

const IN = "\x1b[I",
	OUT = "\x1b[O";
// Pi's fullscreen viewport consumes focus sequences before extension input listeners.
// Observe only these signals, never buffer keystrokes or take over stdin.
export function watchFocus(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	focus: (focused: boolean) => void,
) {
	if (!process.stdin.isTTY || !process.stdout.isTTY) return () => {};
	const flag = process.argv.indexOf("--tui-mode");
	const regular = (flag >= 0 ? process.argv[flag + 1] : pi.getSettings().tuiMode) === "regular";
	if (regular) process.stdout.write("\x1b[?1004h");
	const observe = (chunk: Buffer | string) => {
		if (chunk.length === 3 && chunk.toString() === OUT) focus(false);
		else if (chunk.includes(IN)) focus(true);
	};
	// Only fullscreen needs the passive observer. Regular Pi already splits
	// batched terminal input and bracketed pastes before calling extensions.
	if (!regular) process.stdin.on("data", observe);
	const unsubscribe = ctx.ui.onTerminalInput((data) => {
		if (data === OUT || data === IN) {
			focus(data === IN);
			return { consume: true };
		}
		// Typing on resume or following a lost focus-in cancels background work.
		if (data.length === 1 || data.startsWith("\x1b[200~")) focus(true);
	});
	return () => {
		if (!regular) process.stdin.off("data", observe);
		unsubscribe();
		if (regular) process.stdout.write("\x1b[?1004l");
	};
}

export class AwayRecap {
	private awaySince?: number;
	private timer?: ReturnType<typeof setTimeout>;
	private settledAt = 0;
	constructor(
		private readonly ctx: ExtensionContext,
		private readonly enabled: () => boolean,
		private readonly generate: () => void,
		private readonly cancel: () => void,
	) {}
	focus(focused: boolean) {
		if (focused) {
			this.awaySince = undefined;
			this.stop();
		} else if (this.awaySince === undefined) {
			this.awaySince = Date.now();
			this.schedule();
		}
	}
	stop() {
		clearTimeout(this.timer);
		this.cancel();
	}
	settled() {
		this.settledAt = Date.now();
		this.schedule();
	}
	resume() {
		this.schedule(true);
	}
	schedule(resume = false) {
		clearTimeout(this.timer);
		if (
			(!resume && this.awaySince === undefined) ||
			!this.enabled() ||
			!this.ctx.isIdle() ||
			this.ctx.hasPendingMessages()
		)
			return;
		const { eligible, lastFinished, cursorEntryId } = prepareRecap(
			this.ctx.sessionManager.getBranch(),
		);
		if (!eligible) return;
		const due = Math.max(lastFinished, this.settledAt, this.awaySince ?? 0) + AWAY_MS;
		if (resume && Date.now() < due) return;
		this.timer = setTimeout(
			() => {
				if (!this.enabled() || !this.ctx.isIdle() || this.ctx.hasPendingMessages()) return;
				const fresh = prepareRecap(this.ctx.sessionManager.getBranch());
				if (fresh.eligible && fresh.cursorEntryId === cursorEntryId) this.generate();
			},
			Math.max(0, due - Date.now()),
		);
		this.timer.unref();
	}
}
