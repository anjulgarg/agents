import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CodexQuota } from "./codex-usage.ts";

export const CHILD_ACCOUNT_STATUS = "foreman:child-codex-account";
export const CHILD_MODEL_STATUS = "foreman:child-model";
const QUOTA_CHANNEL = "foreman:child-quota";

export function codexAccountFingerprint(account: string | undefined): string | undefined {
	const id = account?.trim();
	return id ? createHash("sha256").update(id).digest("hex") : undefined;
}

interface QuotaRequest {
	provider: string;
	account: string;
	quota?: CodexQuota;
}

/** Only an observed account can ask for the already loaded quota; no auth or network lookup. */
export function readSharedQuota(
	pi: ExtensionAPI,
	provider: string | undefined,
	account: string | undefined,
): CodexQuota | undefined {
	if (provider !== "openai-codex" || !account) return;
	const request: QuotaRequest = { provider, account };
	pi.events.emit(QUOTA_CHANNEL, request);
	return request.quota;
}

export function serveSharedQuota(
	pi: ExtensionAPI,
	read: () => { provider: string; account: string; quota: CodexQuota } | undefined,
): () => void {
	return pi.events.on(QUOTA_CHANNEL, (data) => {
		const request = data as QuotaRequest | undefined;
		const snapshot = read();
		if (snapshot && request?.provider === snapshot.provider && request.account === snapshot.account)
			request.quota = { ...snapshot.quota };
	});
}
