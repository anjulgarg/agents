import { parseStreamingJson, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	createTokenCounters,
	updateTokens,
	finishTokens,
	renderActivityTree,
} from "../announce-step.ts";
import type {
	JsonAgentSessionEvent,
	Theme,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { activityLabel, LiveActions } from "../lib/live-actions.ts";
import { CHILD_ACCOUNT_STATUS, CHILD_MODEL_STATUS } from "../lib/foreman-quota.ts";
import type { RpcEvent } from "./rpc-client.ts";

type ChildModel = { provider: string; id: string; name: string; thinking: string };

/** Display-only observations from the running RPC process, never persisted or published as task details. */
export class ChildActivity {
	private actions = new LiveActions();
	private args = new Map<number, string>();
	tokens = createTokenCounters();
	startedAt?: number;
	step?: string;
	account?: string;
	model?: ChildModel;
	partialAssistant?: AssistantMessage;

	observe(event: RpcEvent, now = Date.now()): void {
		const message = event.message as AssistantMessage | undefined;
		if (event.type === "agent_start" || event.type === "agent_settled") {
			this.startedAt = event.type === "agent_start" ? now : undefined;
			this.tokens = createTokenCounters();
			this.clearTree();
			this.partialAssistant = undefined;
		} else if (event.type === "message_start" && message?.role === "assistant") {
			this.partialAssistant = message;
			if (this.actions.allFinished) {
				this.actions.beginMessage();
				this.step = undefined;
			}
		} else if (event.type === "message_update") {
			const delta = event.assistantMessageEvent as
				| Extract<JsonAgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"]
				| undefined;
			updateTokens(this.tokens, message ?? event, delta);
			if (message?.role === "assistant") this.partialAssistant = message;
			else if (delta && this.partialAssistant && "contentIndex" in delta) {
				// RPC sends deltas, not the cumulative snapshots used by the parent.
				const index = delta.contentIndex;
				// A replacement snapshot invalidates the transcript cache even on equal-length edits.
				const parts = [...this.partialAssistant.content];
				this.partialAssistant = { ...this.partialAssistant, content: parts };
				const part = parts[index];
				if (
					delta.type === "text_start" ||
					delta.type === "text_delta" ||
					delta.type === "text_end"
				) {
					if (this.actions.allFinished) this.clearTree();
					parts[index] = {
						type: "text",
						text:
							delta.type === "text_end"
								? delta.content
								: (part?.type === "text" ? part.text : "") +
									(delta.type === "text_delta" ? delta.delta : ""),
					};
				} else if (delta.type === "thinking_start")
					parts[index] = { type: "thinking", thinking: "" };
				else if (delta.type === "toolcall_start")
					parts[index] = { type: "toolCall", name: delta.toolName, id: delta.id, arguments: {} };
				else if (delta.type === "toolcall_end") parts[index] = delta.toolCall;
				else if (delta.type === "toolcall_delta" && part?.type === "toolCall") {
					// Parse only the bounded argument prefix for previews, never a growing write payload.
					const raw = this.args.get(index) ?? "";
					if (raw.length >= 4096) return;
					const next = (raw + delta.delta).slice(0, 4096);
					this.args.set(index, next);
					parts[index] = { ...part, arguments: parseStreamingJson(next) };
				}
				const call = parts[index];
				if (call?.type === "toolCall") {
					if (call.name === "announce_step")
						this.step = activityLabel(call.arguments?.step) || this.step;
					else
						this.actions.preview(call.id, call.name, call.arguments, delta.type === "toolcall_end");
				}
			}
		} else if (event.type === "message_end" && message?.role === "assistant") {
			finishTokens(this.tokens, message);
			this.args.clear();
			this.partialAssistant = undefined;
			if (!message.content.some((part) => part.type === "toolCall")) this.clearTree();
		} else if (typeof event.toolCallId === "string" && typeof event.toolName === "string") {
			if (event.type === "tool_execution_start") {
				const start = event as unknown as ToolExecutionStartEvent;
				if (start.toolName === "announce_step")
					this.step = activityLabel(start.args?.step) || this.step;
				else this.actions.start(start);
			} else if (event.type === "tool_execution_end" && typeof event.isError === "boolean") {
				this.actions.end(event as unknown as ToolExecutionEndEvent);
			}
		}
	}

	private clearTree() {
		this.step = undefined;
		this.actions = new LiveActions();
		this.args.clear();
	}

	/** Consume private status messages before they can enter the generic UI snapshot. */
	consumeMetadata(event: RpcEvent): boolean {
		if (event.method !== "setStatus") return false;
		const text = event.statusText;
		if (event.statusKey === CHILD_ACCOUNT_STATUS) {
			this.account = typeof text === "string" && /^[a-f\d]{64}$/.test(text) ? text : undefined;
			return true;
		}
		if (event.statusKey !== CHILD_MODEL_STATUS) return false;
		this.model = undefined;
		if (typeof text === "string" && text.length <= 1024) {
			try {
				const data = JSON.parse(text) as Partial<ChildModel>;
				const { provider, id, name, thinking } = data;
				if (
					typeof provider === "string" &&
					typeof id === "string" &&
					typeof name === "string" &&
					typeof thinking === "string"
				)
					this.model = { provider, id, name, thinking };
			} catch {
				/* Ignore malformed metadata. */
			}
		}
		return true;
	}

	renderActions(width: number, theme: Theme): string[] {
		return renderActivityTree(this.actions, width, theme, this.step);
	}
}
