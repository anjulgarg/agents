import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { boundSessionEvidence, type SessionEvidenceEvent } from "../lib/session-evidence.ts";
import { finalFollowUpCall } from "../lib/next-prompt-message.ts";

export const RECAP_ENTRY_TYPE = "session-recap";
const MAX_SOURCE = 6000;
export const MAX_RECAP = 400;
export const AWAY_MS = 5 * 60_000;

// Only v2 was generated from filtered conversation text. Never display or feed
// legacy Markdown (which could include tool activity) into the next recap.
export interface RecapState {
	v: 2;
	recap: string;
	cursorEntryId: string;
	generatedAt: number;
}
export function validSummary(text: unknown): text is string {
	return (
		typeof text === "string" &&
		!!text.trim() &&
		[...text].length <= MAX_RECAP &&
		!/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(text)
	);
}
export function isRecap(data: unknown): data is RecapState {
	const s = data as Partial<RecapState> | undefined;
	return (
		s?.v === 2 &&
		validSummary(s.recap) &&
		typeof s.cursorEntryId === "string" &&
		!!s.cursorEntryId &&
		Number.isFinite(s.generatedAt)
	);
}
function commentary(signature?: string) {
	if (!signature?.startsWith("{")) return false;
	try {
		return JSON.parse(signature)?.phase === "commentary";
	} catch {
		return false;
	}
}
function clip(text: string) {
	const compact = text.replace(/\s+/g, " ").trim();
	return compact.length <= 2200 ? compact : `${compact.slice(0, 1200)} … ${compact.slice(-990)}`;
}
export function prepareRecap(branch: readonly SessionEntry[]) {
	const messages: SessionEvidenceEvent[] = [];
	let previous: RecapState | undefined;
	let turns = 0,
		recapped = 0,
		lastFinished = 0;
	let awaitingReply = false;
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === RECAP_ENTRY_TYPE && isRecap(entry.data)) {
			if (entry.data.cursorEntryId === messages.at(-1)?.entryId) {
				previous = entry.data;
				recapped = turns;
				messages.length = 0;
			}
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "user" && message.role !== "assistant") continue;
		const hasFollowUp = !!finalFollowUpCall(message);
		if (
			!hasFollowUp &&
			message.role === "assistant" &&
			(message.stopReason !== "stop" ||
				message.endTurn === false ||
				message.content.some((p) => p.type === "toolCall"))
		)
			continue;
		const text = clip(
			typeof message.content === "string"
				? message.content
				: message.content
						.flatMap((part) =>
							part.type === "text" && (hasFollowUp || !commentary(part.textSignature))
								? [part.text]
								: [],
						)
						.join(" "),
		);
		if (!text) continue;
		if (message.role === "user") awaitingReply = true;
		else if (awaitingReply) {
			turns++;
			awaitingReply = false;
			lastFinished = Date.parse(entry.timestamp);
		}
		messages.push({
			entryId: entry.id,
			text: `${message.role === "user" ? "USER" : "ASSISTANT"}: ${text}`,
		});
	}
	const cursorEntryId = messages.at(-1)?.entryId;
	const prefix = previous ? `PREVIOUS RECAP: ${previous.recap}\n` : "";
	return {
		previous,
		cursorEntryId,
		source: prefix + boundSessionEvidence(messages, MAX_SOURCE - prefix.length),
		lastFinished,
		eligible:
			!!cursorEntryId &&
			!awaitingReply &&
			turns >= 3 &&
			turns - recapped >= 2 &&
			Number.isFinite(lastFinished) &&
			lastFinished > 0,
	};
}
