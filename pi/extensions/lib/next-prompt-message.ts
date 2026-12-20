import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";

export const NEXT_PROMPT_TOOL = "suggest_next_prompt";

/** A normal answer followed by exactly one suggestion call can end the run. */
export function finalFollowUpCall(message: unknown): ToolCall | undefined {
	const reply = message as AssistantMessage | undefined;
	if (
		reply?.role !== "assistant" ||
		reply.stopReason !== "toolUse" ||
		!Array.isArray(reply.content)
	)
		return;
	let hasAnswer = false;
	let call: ToolCall | undefined;
	for (const part of reply.content) {
		if (part?.type === "toolCall") {
			if (!hasAnswer || call || part.name !== NEXT_PROMPT_TOOL) return;
			call = part;
		} else if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
			if (call) return;
			hasAnswer = true;
		}
	}
	return call;
}
