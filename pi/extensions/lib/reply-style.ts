import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const REPLY_STYLES = ["off", "conversational"] as const;
export type ReplyStyle = (typeof REPLY_STYLES)[number];
export const REPLY_STYLE_LABELS: Record<ReplyStyle, string> = {
	off: "Off",
	conversational: "Conversational",
};
export const REPLY_STYLE_DESCRIPTIONS: Record<ReplyStyle, string> = {
	off: "Pi's default replies.",
	conversational:
		"Short, plain-English answers first, with full engineering rigor. Adds about 60 tokens per prompt.",
};

const SECTION = "reply_style";
const MESSAGE_TYPE = "reply-style";

/** Standing reply style, kept in the system prompt. */
export const CONVERSATIONAL_STYLE = `Talk to the user like a sharp colleague at their desk, not a report generator.

- Answer first, in plain sentences. Explain only what they need to act.
- Use prose by default. Use bullets or tables only for a real list or comparison. Use headers only for long answers.
- Use one idea per paragraph and short paragraphs.
- Don't recap what you just did step by step. Say what changed, what you're unsure about, and what they need to decide.
- Use everyday words. Define jargon briefly or leave it out.
- If something is long, give the gist first and offer the detail.
- Never lower the quality of the work to keep a reply short. Only the reply should be short.`;

/** Short reminder attached to every user prompt, where recency keeps it effective. */
export const REPLY_PREFERENCE =
	"Preference: answer concisely in simple english under 100 words. " +
	"Answer the question asked first. When there's a choice, give up to " +
	"3 options with one recommendation; no option surveys, no step recaps. " +
	"Full detail only when I ask.";

export type ReplyStyleRead =
	{ status: "configured"; style: ReplyStyle } | { status: "missing" } | { status: "invalid" };

export interface ReplyStyleStore {
	read(): ReplyStyleRead;
	write(style: ReplyStyle): void;
}

export function createReplyStyleStore(
	path = join(getAgentDir(), "state", "reply-style.json"),
): ReplyStyleStore {
	return {
		read() {
			let source: string;
			try {
				source = readFileSync(path, "utf8");
			} catch (error) {
				return (error as { code?: unknown })?.code === "ENOENT"
					? { status: "missing" }
					: { status: "invalid" };
			}
			try {
				const data = JSON.parse(source) as { version?: unknown; style?: unknown };
				const style = REPLY_STYLES.find((s) => s === data.style);
				return data.version === 1 && style
					? { status: "configured", style }
					: { status: "invalid" };
			} catch {
				return { status: "invalid" };
			}
		},
		write(style) {
			mkdirSync(dirname(path), { recursive: true });
			const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
			try {
				writeFileSync(temporary, `${JSON.stringify({ version: 1, style }, null, 2)}\n`, {
					encoding: "utf8",
					mode: 0o600,
				});
				renameSync(temporary, path);
			} finally {
				rmSync(temporary, { force: true });
			}
		},
	};
}

export function currentReplyStyle(store: ReplyStyleStore): ReplyStyle {
	const state = store.read();
	return state.status === "configured" ? state.style : "off";
}

/** Apply the selected reply style to the parent agent. Subagents keep their full reports. */
export function registerReplyStyle(pi: ExtensionAPI, store: ReplyStyleStore): void {
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	pi.on("before_agent_start", (event) => {
		const enabled = currentReplyStyle(store) === "conversational";
		const sections = event.systemPromptOptions?.sections;
		if (sections) {
			if (enabled) sections[SECTION] = CONVERSATIONAL_STYLE;
			else delete sections[SECTION];
		}
		// Only prompts the user typed get the reminder; job and subagent wakes do not.
		if (!enabled || event.messageType !== "user") return;
		return { message: { customType: MESSAGE_TYPE, content: REPLY_PREFERENCE, display: false } };
	});
}
