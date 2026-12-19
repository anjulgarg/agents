import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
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
	startedAt?: number;
	step?: string;
	account?: string;
	model?: ChildModel;
	partialAssistant?: AssistantMessage;

	observe(event: RpcEvent, now = Date.now()): void {
		if (event.type === "agent_start") {
			this.startedAt = now;
			this.step = undefined;
			this.actions = new LiveActions();
		} else if (event.type === "agent_settled") {
			this.startedAt = undefined;
			this.step = undefined;
			this.actions = new LiveActions();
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
		return this.actions.render(width, theme);
	}
}
