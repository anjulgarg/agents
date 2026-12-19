import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

// Both extensions are optional. Pi delivers events synchronously, so the caller
// can use a normal below-editor widget when no Foreman footer is installed.
const CHANNEL = "foreman:subagent-footer";
export type MountSubagents = (tui: TUI, theme: Theme) => Component & { dispose(): void };

interface FooterRequest {
	mount: MountSubagents;
	remove?: () => void;
}

export function createSubagentFooter(pi: ExtensionAPI) {
	let host: { tui: TUI; theme: Theme } | undefined;
	let rows: Component | undefined;
	const unsubscribe = pi.events.on(CHANNEL, (data) => {
		const request = data as FooterRequest;
		if (!host || !request?.mount || request.remove) return;
		const { tui, theme } = host;
		const list = request.mount(tui, theme);
		rows = list;
		request.remove = () => {
			list.dispose();
			if (rows === list) rows = undefined;
			tui.requestRender();
		};
		tui.requestRender();
	});
	pi.on("session_shutdown", () => unsubscribe());
	return {
		attach(tui: TUI, theme: Theme) {
			host = { tui, theme };
		},
		render(width: number) {
			return rows?.render(width) ?? [];
		},
	};
}

export function mountSubagentFooter(
	pi: ExtensionAPI,
	mount: MountSubagents,
): (() => void) | undefined {
	const request: FooterRequest = { mount };
	pi.events.emit(CHANNEL, request);
	return request.remove;
}
