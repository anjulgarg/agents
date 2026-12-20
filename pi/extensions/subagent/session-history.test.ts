import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	createEventBus,
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Message, Usage } from "@earendil-works/pi-ai";

import { ACTIVITY_ENTRY_TYPE, TranscriptActivity } from "../lib/conversation-activity.ts";
import { getActivityList, type ActivityRow } from "../lib/active-activity.ts";
import type { SubagentUpdate } from "./contracts.ts";
import { emptyUsage } from "./rpc-client.ts";
import { SubagentRuntime } from "./runtime.ts";
import {
	cumulativePersistentUsage,
	loadPersistentThreadHistory,
	mergePersistentMessages,
} from "./session-history.ts";

let failed = 0;

function check(name: string, condition: boolean, details = ""): void {
	if (condition) console.log(`PASS: ${name}`);
	else {
		failed++;
		console.error(`FAIL: ${name}${details ? `\n  ${details}` : ""}`);
	}
}

function usage(input: number, output: number, cost: number): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function testEphemeralPresetHistory(cwd: string, sessionDir: string): void {
	const manager = SessionManager.create(cwd, sessionDir, { id: "ephemeral-preset-parent" });
	manager.appendMessage({ role: "user", content: "Review the plan", timestamp: 100 });
	const createPi = (session: SessionManager) =>
		({
			events: createEventBus(),
			on: () => () => {},
			appendEntry: (type: string, data: unknown) => session.appendCustomEntry(type, data),
			sendMessage() {},
		}) as unknown as ExtensionAPI;
	const pi = createPi(manager);
	const settle: Array<() => void> = [];
	const runtime = new SubagentRuntime({
		pi,
		persistentStateRoot: sessionDir,
		cleanupTickMs: 0,
		createChild: (options) => {
			settle.push(() => options.onEvent?.({ type: "agent_settled" }));
			return {
				usage: emptyUsage(),
				output: () => "Reviewed",
				prompt: async () => {},
				steer: async () => {},
				abort: async () => {},
				kill() {},
			};
		},
	});
	try {
		let rows: ActivityRow[] = [];
		getActivityList(pi).update = (_kind, updated) => {
			rows = updated;
		};
		runtime.setActivityContext({ mode: "tui" } as ExtensionContext);
		const updates: SubagentUpdate[] = [];
		pi.events.on("subagent:update", (details) => updates.push(details as SubagentUpdate));
		const base = {
			task: "Review the plan",
			model: "test/model",
			thinking: "high",
			workspace: "shared",
			cwd,
			systemPromptFile: path.join(cwd, "prompt.md"),
		} as const;
		const { runId, taskIds } = runtime.supervisor.spawn([
			{ ...base, presetName: "reviewer", sessionName: "Plan review" },
			base,
		]);
		runtime.syncFromSupervisor();
		const row = rows.find(({ id }) => id === taskIds[0]);
		const ordinaryRow = rows.find(({ id }) => id === taskIds[1]);
		check(
			"activity receives preset and thinking separately from the label and model",
			row?.presetName === "reviewer" &&
				row.label === "Plan review" &&
				row.model === "test/model" &&
				row.thinking === "high" &&
				ordinaryRow?.label === "Subagent" &&
				ordinaryRow.presetName === undefined,
		);
		check(
			"live update and dashboard preserve preset metadata",
			updates.at(-1)?.results[0]?.presetName === "reviewer" &&
				runtime.allDashboardRuns()[0]?.results[0]?.presetName === "reviewer",
		);
		for (const finish of settle) finish();

		const reopened = SessionManager.open(manager.getSessionFile()!, sessionDir);
		const ctx = { sessionManager: reopened, mode: "print" } as unknown as ExtensionContext;
		const restored = new SubagentRuntime({
			pi: createPi(reopened),
			persistentStateRoot: sessionDir,
			cleanupTickMs: 0,
		});
		try {
			restored.restoreSession(ctx);
			const [preset, ordinary] = restored.allDashboardRuns()[0]?.results ?? [];
			const status = restored.statusWithHistory(ctx, runId);
			const result = restored.resultWithHistory(ctx, runId, taskIds[0]);
			check(
				"saved ephemeral preset reaches the restored dashboard, status, and result",
				preset?.presetName === "reviewer" &&
					preset.mode === "ephemeral" &&
					preset.done &&
					preset.sessionName === "Plan review" &&
					preset.model === "test/model" &&
					preset.thinking === "high" &&
					!Array.isArray(status) &&
					status.tasks[0]?.presetName === "reviewer" &&
					result.presetName === "reviewer" &&
					result.output === "Reviewed",
			);
			check(
				"saved history without a preset still restores without one",
				ordinary?.done === true &&
					!("presetName" in ordinary) &&
					!("presetName" in restored.resultWithHistory(ctx, runId, taskIds[1])),
			);
		} finally {
			restored.supervisor.dispose();
		}
	} finally {
		runtime.clearActivityWidget();
		runtime.supervisor.dispose();
	}
}

const root = await fs.promises.mkdtemp(
	path.join(await fs.promises.realpath(os.tmpdir()), "subagent-session-history-"),
);
const cwd = path.join(root, "workspace");
const sessionDir = path.join(root, "sessions");
await fs.promises.mkdir(cwd);

try {
	testEphemeralPresetHistory(cwd, sessionDir);
	const sessionId = "persistent-child-history";
	const manager = SessionManager.create(cwd, sessionDir, { id: sessionId });
	const firstUser: Message = { role: "user", content: "first prompt", timestamp: 100 };
	const firstAssistant: Message = {
		role: "assistant",
		content: [{ type: "text", text: "first answer" }],
		api: "openai-responses",
		provider: "openai",
		model: "test",
		usage: usage(10, 2, 0.01),
		stopReason: "stop",
		timestamp: 200,
	};
	const nestedTool: Message = {
		role: "toolResult",
		toolCallId: "nested-1",
		toolName: "nested",
		content: [{ type: "text", text: "nested result" }],
		usage: usage(5, 1, 0.02),
		isError: false,
		timestamp: 300,
	};
	const secondUser: Message = { role: "user", content: "second prompt", timestamp: 400 };
	const secondAssistant: Message = {
		role: "assistant",
		content: [{ type: "text", text: "second answer" }],
		api: "openai-responses",
		provider: "openai",
		model: "test",
		usage: usage(20, 4, 0.03),
		stopReason: "stop",
		timestamp: 500,
	};
	for (const message of [firstUser, firstAssistant, nestedTool, secondUser, secondAssistant]) {
		manager.appendMessage(message);
	}

	manager.appendCustomEntry(ACTIVITY_ENTRY_TYPE, {
		durationMs: 123,
		status: "completed",
		toolCount: 1,
		changedFiles: ["a.ts"],
		receivedTokens: 4,
	});
	manager.appendSessionInfo("inspect-auth");
	const history = await loadPersistentThreadHistory({ sessionId, sessionDir });
	check("retains the child session name on resume", history?.sessionName === "inspect-auth");
	check(
		"loads every message from the durable persistent child branch",
		history?.messages.length === 5 &&
			history.messages[0]?.role === "user" &&
			history.messages[0].content === "first prompt" &&
			history.messages.at(-1)?.role === "assistant",
		JSON.stringify(history?.messages.map((message) => message.role)),
	);
	const replay = new TranscriptActivity(0);
	const receipt = history?.messages.map((message) => replay.observe(message)).at(-1);
	check(
		"replay uses saved active time and counts without adding messages",
		receipt?.durationMs === 123 && receipt.changedFiles.length === 1 && !!receipt.completedAt,
	);
	const cumulative = cumulativePersistentUsage(history?.messages ?? []);
	check(
		"reconstructs cumulative turns, tokens, nested usage, and cost",
		cumulative.turns === 2 &&
			cumulative.input === 35 &&
			cumulative.output === 7 &&
			Math.abs(cumulative.cost - 0.06) < 1e-9,
		JSON.stringify(cumulative),
	);

	const liveAssistant: Message = {
		...secondAssistant,
		content: [{ type: "text", text: "second answer updated live" }],
	};
	const thirdAssistant: Message = {
		...secondAssistant,
		content: [{ type: "text", text: "third answer" }],
		usage: usage(30, 6, 0.04),
		timestamp: 600,
	};
	const merged = mergePersistentMessages(history?.messages ?? [], [liveAssistant, thirdAssistant]);
	const mergedUsage = cumulativePersistentUsage(merged);
	check(
		"merges live resumed events without duplicating durable messages",
		merged.length === 6 &&
			mergedUsage.turns === 3 &&
			mergedUsage.input === 65 &&
			mergedUsage.output === 13 &&
			Math.abs(mergedUsage.cost - 0.1) < 1e-9,
		JSON.stringify({ roles: merged.map((message) => message.role), usage: mergedUsage }),
	);
} finally {
	await fs.promises.rm(root, { recursive: true, force: true });
}

if (failed > 0) {
	console.error(`\n${failed} failing`);
	process.exitCode = 1;
} else console.log("\nAll subagent session-history tests passed.");
