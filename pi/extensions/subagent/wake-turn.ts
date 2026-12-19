import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { SUBAGENT_WAKE_MESSAGE_TYPE } from "./contracts.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

export function sessionEntries(ctx: ExtensionContext): unknown[] {
	const manager = ctx.sessionManager as unknown as
		{ getBranch?: () => unknown[]; getEntries?: () => unknown[] } | undefined;
	const entries = manager?.getBranch?.() ?? manager?.getEntries?.() ?? [];
	return Array.isArray(entries) ? entries : [];
}

export function isHiddenSubagentWakeEntry(entry: unknown): boolean {
	if (!isRecord(entry)) return false;
	if (entry.type === "custom_message") {
		return entry.customType === SUBAGENT_WAKE_MESSAGE_TYPE && entry.display === false;
	}
	if (entry.type === "message" && isRecord(entry.message)) {
		return (
			entry.message.role === "custom" &&
			entry.message.customType === SUBAGENT_WAKE_MESSAGE_TYPE &&
			entry.message.display === false
		);
	}
	return false;
}

export function isNoopAssistantEntry(entry: unknown): boolean {
	if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) return false;
	if (entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) return false;
	const text = entry.message.content
		.filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "text")
		.map((part) => (typeof part.text === "string" ? part.text : ""))
		.join("\n")
		.trim();
	return text === "" || text === "(blank)";
}

// Tool results, checkpoints and todo context can sit between the trigger and
// the terminal answer. A user message or a previous answer ends the search.
export function isInternalWake(entries: unknown[], before = entries.length): boolean {
	for (let index = before - 1; index >= 0; index--) {
		const entry = entries[index];
		if (!isRecord(entry)) continue;
		if (entry.type === "compaction" || entry.type === "branch_summary") return false;
		const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
		if (message?.role === "user") return false;
		if (
			message?.role === "assistant" &&
			(message.stopReason !== "toolUse" || !isNoopAssistantEntry(entry))
		)
			return false;
		if (isHiddenSubagentWakeEntry(entry)) return true;
		const custom =
			entry.type === "custom_message" ? entry : message?.role === "custom" ? message : undefined;
		if (
			custom?.display === false &&
			(custom.customType === "job-wake" || custom.customType === "todo-reconciliation")
		)
			return true;
	}
	return false;
}

/** Historical activity entries immediately precede their terminal answer. */
export function silentWakeReceipts(entries: unknown[], receiptType: string): Set<string> {
	const hidden = new Set<string>();
	for (let i = 1; i < entries.length; i++) {
		const receipt = entries[i - 1];
		if (
			!isRecord(receipt) ||
			receipt.type !== "custom" ||
			receipt.customType !== receiptType ||
			typeof receipt.id !== "string"
		)
			continue;
		if (isNoopAssistantEntry(entries[i]) && isInternalWake(entries, i - 1)) hidden.add(receipt.id);
	}
	return hidden;
}
