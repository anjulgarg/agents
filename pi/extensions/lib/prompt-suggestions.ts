import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, renderFakeCursor, visibleWidth } from "@earendil-works/pi-tui";
import {
	createGlobalUtilityModelStore,
	featureStore,
	preferenceRequestOptions,
	promptHistoryTarget,
	resolvePreferredModel,
	type ModelPreferenceStore,
} from "../model-preference.ts";
import { completeDirectRequest, withCancellation } from "./direct-completion.ts";
import {
	buildPromptSuggestionContext,
	promptSuggestionSuffix,
} from "./prompt-suggestion-context.ts";

export const SUGGESTIONS_CHANGED = "foreman:prompt-suggestions-changed";

export function canSuggest(text: string) {
	return (
		text.length <= 500 &&
		!/^\s*[!/@]/.test(text) &&
		!/(?:^|\s)(?:@|~?\/|\.{1,2}\/|\S+\/)[^\s]*$/.test(text) &&
		!/[\r\n\x00-\x1f]|\[paste #/i.test(text)
	);
}

export class PromptSuggestions {
	private timer?: ReturnType<typeof setTimeout>;
	private request?: AbortController;
	private result?: { draft: string; suffix: string };
	private emptySuffix?: string;
	constructor(
		private readonly ctx: ExtensionContext,
		private readonly draft: () => string | undefined,
		private readonly redraw: () => void,
		private readonly store: ModelPreferenceStore = featureStore("prompt-suggestions"),
		private readonly utility: ModelPreferenceStore = createGlobalUtilityModelStore(),
		private readonly typingDelayMs = 150,
	) {}
	cancel({ keepEmptySuggestion = false } = {}) {
		if (!keepEmptySuggestion) this.emptySuffix = undefined;
		clearTimeout(this.timer);
		this.request?.abort();
		this.request = undefined;
		if (this.result) {
			this.result = undefined;
			this.redraw();
		}
	}
	get suffix() {
		return this.result && this.draft() === this.result.draft ? this.result.suffix : undefined;
	}
	schedule({ draftEdit = false } = {}) {
		this.cancel({ keepEmptySuggestion: draftEdit });
		const draft = this.draft();
		if (draft === undefined || !canSuggest(draft)) return;
		if (draft === "") {
			if (!draftEdit) void this.predict(draft);
			else if (this.emptySuffix && this.ctx.isIdle() && !this.ctx.hasPendingMessages()) {
				this.show(draft, this.emptySuffix);
			}
			return;
		}
		this.timer = setTimeout(() => {
			void this.predict(draft);
		}, this.typingDelayMs);
	}
	private show(draft: string, suffix: string) {
		if (draft === "") this.emptySuffix = suffix;
		this.result = { draft, suffix };
		this.redraw();
	}
	private async predict(draft: string) {
		const controller = new AbortController();
		this.request = controller;
		try {
			if (this.draft() !== draft || !this.ctx.isIdle() || this.ctx.hasPendingMessages()) return;
			const setting = this.store.read();
			if (setting.status !== "configured" || (!setting.model && !setting.inherit)) return;
			const { preferred } = resolvePreferredModel(
				this.ctx,
				setting.inherit ? this.utility : this.store,
			);
			// Never reroute a private draft if the explicitly selected model disappears.
			if (
				!preferred ||
				(!setting.inherit && preferred.source !== "configured") ||
				preferred.model.api === "pi-virtual"
			)
				return;
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
			const stillCurrent = () =>
				!signal.aborted &&
				this.draft() === draft &&
				this.ctx.isIdle() &&
				!this.ctx.hasPendingMessages();
			const { model } = preferred;
			const approval = setting.promptHistoryTarget;
			const stillApproved = () => {
				const current = this.store.read();
				return (
					current.status === "configured" &&
					(current.model || current.inherit) &&
					current.promptHistoryTarget === approval
				);
			};
			const branch = this.ctx.sessionManager.getBranch();
			let withHistory = draft === "" && !!approval && promptHistoryTarget(model) === approval;
			let context = buildPromptSuggestionContext(branch, draft, withHistory);
			if (!context) return;
			if (withHistory) {
				const auth = await withCancellation(
					this.ctx.modelRegistry.getApiKeyAndHeaders(model),
					signal,
				);
				if (!stillCurrent() || !stillApproved() || !auth.ok) return;
				// Request-time authentication may override the model's configured endpoint.
				if (auth.baseUrl && auth.baseUrl !== model.baseUrl) {
					withHistory = false;
					context = buildPromptSuggestionContext(branch, draft);
					if (!context) return;
				}
			}
			const options = preferenceRequestOptions(preferred);
			const response = await completeDirectRequest(this.ctx.modelRegistry, model, context, {
				...options,
				signal,
				maxRetries: 0,
				maxTokens: 256,
				...(withHistory
					? {
							onPayload: (payload, destination) => {
								if (promptHistoryTarget(destination) !== approval || !stillApproved())
									throw new Error("Prompt history approval or destination changed");
								return options.onPayload?.(payload);
							},
						}
					: {}),
			});
			if (!stillCurrent()) return;
			const suffix = promptSuggestionSuffix(response, draft);
			if (suffix) this.show(draft, suffix);
		} catch {
			/* Optional predictions never interrupt typing or log private drafts. */
		} finally {
			if (this.request === controller) this.request = undefined;
		}
	}
}

// Paint only the rendered buffer. Pi's actual text, undo stack and submit path stay untouched.
export function renderSuggestion(
	lines: string[],
	width: number,
	suffix: string,
	dim: (s: string) => string,
) {
	const index = lines.findIndex((line) => line.includes(CURSOR_MARKER));
	if (index < 0 || width < 2) return;
	const prefix = lines[index].split(CURSOR_MARKER)[0];
	const result = [prefix + CURSOR_MARKER];
	let used = visibleWidth(prefix);
	let first = true;
	for (const { segment } of new Intl.Segmenter().segment(suffix)) {
		const cells = visibleWidth(segment);
		if (used + cells > width) {
			if (first) result[0] += renderFakeCursor(" ");
			result.push("");
			used = 0;
		}
		result[result.length - 1] += first && result.length === 1 ? renderFakeCursor(segment) : segment;
		first = false;
		used += cells;
	}
	const start = prefix.length + CURSOR_MARKER.length;
	lines.splice(
		index,
		1,
		prefix + CURSOR_MARKER + dim(result[0].slice(start)),
		...result.slice(1).map(dim),
	);
}
