export const FAST_CREDIT_WARNING = "Fast mode uses 2x to 2.5x Codex credits.";

// Pi's model catalog does not expose the priority tier advertised by Codex.
const CODEX_FAST_MODEL_IDS = new Set([
	"gpt-5.4",
	"gpt-5.5",
	"gpt-6-astra",
	"gpt-6-luna",
	"gpt-6-sol",
	"gpt-6.1-sol",
	"gpt-6.1-terra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.3-astra",
]);

export function supportsCodexFast(model?: { provider: string; id: string }): boolean {
	if (model?.provider !== "openai-codex") return false;
	return CODEX_FAST_MODEL_IDS.has(model.id) || model.id.startsWith("gpt-5.6-");
}

export function priorityPayload(payload: unknown): unknown {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
	return { ...payload, service_tier: "priority" };
}
