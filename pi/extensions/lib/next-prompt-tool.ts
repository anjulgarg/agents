import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ModelPreferenceStore } from "../model-preference.ts";
import { finalFollowUpCall, NEXT_PROMPT_TOOL } from "./next-prompt-message.ts";
import { safeSuggestionSuffix } from "./prompt-suggestion-context.ts";
import { promptSuggestionsEnabled } from "./prompt-suggestions.ts";

export function registerNextPromptTool(
	pi: ExtensionAPI,
	store: ModelPreferenceStore,
	canOffer: () => boolean,
	show: (prompt: string | undefined) => void,
) {
	let offered = false;
	let finalCallId: string | undefined;
	let pending: string | undefined;
	const reset = () => {
		finalCallId = pending = undefined;
	};
	const renderEmpty = () => new Container();
	pi.registerTool({
		name: NEXT_PROMPT_TOOL,
		label: "Suggest next prompt",
		exposure: "model-only",
		defaultActive: false,
		description:
			"Optionally suggest one concrete prompt the user might naturally type next. Write your normal final answer first, then call this tool once in the same response, with no other tool calls. Only use it when you're done working and there's an obvious, useful next step. Skip it instead of making a generic suggestion, guessing a user decision, or asking for approval. No commands, credentials, or permissions. It only displays editable ghost text; it does not submit anything.",
		parameters: Type.Object({
			prompt: Type.String({ description: "One short line phrased in the user's voice." }),
		}),
		async execute(id, _params, signal) {
			const terminate = !signal?.aborted && offered && finalCallId === id;
			return {
				content: [
					{
						type: "text",
						text: terminate
							? "Suggestion received."
							: "No suggestion shown. Continue your work normally.",
					},
				],
				details: undefined,
				terminate,
			};
		},
		renderShell: "self",
		renderCall: renderEmpty,
		renderResult: renderEmpty,
	});

	pi.on("before_agent_start", (event, ctx) => {
		reset();
		offered =
			ctx.mode === "tui" &&
			event.messageType === "user" &&
			canOffer() &&
			promptSuggestionsEnabled(store.read());
		const active = pi.getActiveTools();
		if (offered && !active.includes(NEXT_PROMPT_TOOL)) {
			pi.setActiveTools([...active, NEXT_PROMPT_TOOL]);
		} else if (!offered && active.includes(NEXT_PROMPT_TOOL)) {
			pi.setActiveTools(active.filter((name) => name !== NEXT_PROMPT_TOOL));
		}
	});
	// A retry, queued prompt, or requested continuation invalidates an earlier candidate.
	pi.on("turn_start", reset);
	pi.on("agent_start", reset);
	pi.on("message_end", ({ message }) => {
		if (offered && message.role === "assistant") finalCallId = finalFollowUpCall(message)?.id;
	});
	pi.on("turn_end", ({ message, toolResults, outcome }) => {
		if (!offered || !finalCallId || outcome !== "completed") return;
		const call = finalFollowUpCall(message);
		if (
			call?.id !== finalCallId ||
			!toolResults.some((result) => result.toolCallId === call.id && !result.isError)
		)
			return;
		const { prompt } = call.arguments;
		if (typeof prompt === "string") pending = safeSuggestionSuffix(prompt.trim(), "");
	});
	pi.on("agent_settled", ({ aborted }, ctx) => {
		const prompt =
			!aborted &&
			offered &&
			canOffer() &&
			!ctx.hasPendingMessages() &&
			promptSuggestionsEnabled(store.read())
				? pending
				: undefined;
		reset();
		offered = false;
		if (!aborted && ctx.mode === "tui") show(prompt);
	});
	return reset;
}
