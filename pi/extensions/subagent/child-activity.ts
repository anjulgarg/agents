import { parseStreamingJson, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import {
	ActivityRun,
	ActivityTree,
	updateTokens,
	finishTokens,
} from "../lib/conversation-activity.ts";
import type {
	JsonAgentSessionEvent,
	Theme,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
} from "@earendil-works/pi-coding-agent";

import { CHILD_ACCOUNT_STATUS, CHILD_MODEL_STATUS } from "../lib/foreman-quota.ts";
import type { RpcEvent } from "./rpc-client.ts";

type ChildModel = { provider: string; id: string; name: string; thinking: string };

/** Display-only observations from the running RPC process, never persisted or published as task details. */
export class ChildActivity {
	run = new ActivityRun(Date.now());
	private readonly clock = () => this.run.elapsed();
	private actions = new ActivityTree(this.clock);
	private args = new Map<number, string>();
	get tokens() {
		return this.run.tokens;
	}
	get step() {
		return this.actions.step;
	}
	startedAt?: number;
	// RPC execution cannot wait for the parent. Paint an unseen fast tool before consuming its result.
	paintPreview?: () => void;
	account?: string;
	model?: ChildModel;
	partialAssistant?: AssistantMessage;

	observe(event: RpcEvent, now = Date.now()): void {
		const message = event.message as Message | undefined;
		if (event.type === "agent_start" || event.type === "agent_settled") {
			this.startedAt = event.type === "agent_start" ? now : undefined;
			this.run = new ActivityRun(now);
			this.clearTree();
			this.partialAssistant = undefined;
		} else if (
			event.type === "message_start" &&
			message?.role === "user" &&
			(this.run.toolCount || this.actions.hasRows)
		) {
			this.startedAt = now;
			this.run = new ActivityRun(now);
			this.clearTree();
			this.partialAssistant = undefined;
		} else if (event.type === "message_start" && message?.role === "assistant") {
			this.partialAssistant = message;
			this.actions.beginMessage();
		} else if (event.type === "message_update") {
			const delta = event.assistantMessageEvent as
				| Extract<JsonAgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"]
				| undefined;
			updateTokens(this.tokens, message ?? event, delta);
			if (message?.role === "assistant") {
				this.partialAssistant = message;
				this.actions.previewMessage(message.content, this.run, delta);
				if (this.actions.yieldsToText(message.content, delta?.type === "text_start"))
					this.clearTree();
			} else if (delta && this.partialAssistant && "contentIndex" in delta) {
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
				if (call?.type === "toolCall")
					this.actions.previewCall(
						call.id,
						call.name,
						call.arguments,
						delta.type === "toolcall_end",
					);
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
					this.actions.previewCall(start.toolCallId, start.toolName, start.args, true);
				else if (this.run.startTool(start.toolCallId, start.toolName, start.args))
					this.actions.start(start, start.toolName === "bash" ? "queued" : "active");
			} else if (event.type === "tool_execution_update") {
				this.actions.updateBash(event as unknown as ToolExecutionUpdateEvent);
			} else if (event.type === "tool_execution_end" && typeof event.isError === "boolean") {
				if (this.paintPreview && !this.run.paused && this.actions.needsPreview(event.toolCallId)) {
					try {
						this.paintPreview();
					} catch {
						/* Rendering must never interrupt the RPC stream. */
					}
				}
				this.run.endTool(event.toolCallId, event.isError);
				this.actions.end(event as unknown as ToolExecutionEndEvent);
			}
		}
	}

	private clearTree() {
		this.actions = new ActivityTree(this.clock);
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
		return this.run.paused ? [] : this.actions.renderTree(width, theme);
	}
}
