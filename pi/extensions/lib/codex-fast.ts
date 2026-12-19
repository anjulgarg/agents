export const FAST_CREDIT_WARNING = "Fast mode uses 2x to 2.5x Codex credits.";

export function supportsCodexFast(model?: { provider: string; id: string }): boolean {
	if (model?.provider !== "openai-codex") return false;
	return model.id === "gpt-5.4" || model.id === "gpt-5.5" || model.id.startsWith("gpt-5.6-");
}

export function priorityPayload(payload: unknown): unknown {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
	return { ...payload, service_tier: "priority" };
}
