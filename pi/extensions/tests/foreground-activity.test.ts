import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createBashToolDefinition,
	DefaultResourceLoader,
	type ExtensionUIContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import announceStep from "../announce-step.ts";

const preamble = "I’ll check formatting and types.";
const longStep = "Checking the latest browser compatibility information for the release candidate";
const checks = [
	{ label: "Checking formatting", command: "npm run format:check" },
	{ label: "Checking types", command: "npm run typecheck" },
];
const provider = "progress-test";
const api = "progress-test-api";
const modelId = "scripted-progress";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function response(request: number, narrate: boolean, announce: boolean) {
	const stream = createAssistantMessageEventStream();
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api,
		provider,
		model: modelId,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { ...cost, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		stream.push({ type: "start", partial });
		if (request % 2 === 0) {
			stream.push({
				type: "done",
				reason: "stop",
				message: {
					...partial,
					stopReason: "stop",
					content: [{ type: "text", text: "Both checks passed." }],
				},
			});
			return;
		}
		const content: AssistantMessage["content"] = [];
		if (narrate) {
			const text = { type: "text", text: preamble } as const;
			stream.push({
				type: "text_start",
				contentIndex: 0,
				partial: { ...partial, content: [{ ...text, text: "" }] },
			});
			stream.push({
				type: "text_delta",
				contentIndex: 0,
				delta: preamble,
				partial: { ...partial, content: [text] },
			});
			content.push(text);
		}
		if (announce)
			content.push({
				type: "toolCall",
				id: `step-${request}`,
				name: "announce_step",
				arguments: { step: longStep },
			});
		for (const [index, args] of checks.entries())
			content.push({
				type: "toolCall",
				id: `check-${request}-${index}`,
				name: "bash",
				arguments: args,
			});
		// This tool deliberately makes the complete batch sequential. Both Bash calls
		// are known before the first starts, but only one executes at a time.
		content.push({
			type: "toolCall",
			id: `boundary-${request}`,
			name: "test_boundary",
			arguments: {},
		});
		stream.push({
			type: "done",
			reason: "toolUse",
			message: { ...partial, stopReason: "toolUse", content },
		});
	});
	return stream;
}

const root = await mkdtemp(join(tmpdir(), "foreman-foreground-"));
try {
	await copyFile(new URL("../../AGENTS.md", import.meta.url), join(root, "AGENTS.md"));
	const trace: string[] = [];
	const status: Array<string | undefined> = [];
	const errors: unknown[] = [];
	let requests = 0;
	let narrate = true;
	let announce = false;
	const modelRuntime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: null,
	});
	modelRuntime.registerProvider(provider, {
		api,
		apiKey: "offline-fixture",
		baseUrl: "http://test.invalid",
		models: [
			{
				id: modelId,
				name: "Scripted progress model",
				reasoning: false,
				input: ["text"],
				cost,
				contextWindow: 10_000,
				maxTokens: 1_000,
			},
		],
		streamSimple() {
			trace.push("request");
			return response(++requests, narrate, announce);
		},
	});
	const model = modelRuntime.getModel(provider, modelId);
	assert.ok(model);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir: root,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [
			announceStep,
			(pi) => {
				const bash = createBashToolDefinition(root, {
					operations: {
						async exec(command, _cwd, { onData }) {
							trace.push(command);
							onData(Buffer.from("PRIVATE_FIXTURE_OUTPUT\n"));
							return { exitCode: 0 };
						},
					},
				});
				pi.registerTool({
					...bash,
					parameters: Type.Object({
						...bash.parameters.properties,
						label: Type.Optional(Type.String()),
					}),
				});
				pi.registerTool({
					name: "test_boundary",
					label: "Test boundary",
					description: "Make this test batch sequential",
					executionMode: "sequential",
					parameters: Type.Object({}),
					async execute() {
						trace.push("boundary");
						return { content: [], details: undefined };
					},
				});
			},
		],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: root,
		modelRuntime,
		model,
		sessionManager: SessionManager.inMemory(root),
		settingsManager,
		resourceLoader,
		tools: ["bash", "test_boundary", "announce_step"],
	});
	try {
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				theme: { fg: (_color: string, text: string) => text },
				getToolsExpanded: () => true,
				setWorkingMessage: (message?: string) => status.push(message),
				setWorkingIndicator() {},
			} as unknown as ExtensionUIContext,
			onError: (event) => {
				errors.push(event);
			},
		});
		assert.ok(session.systemPrompt.includes("tool calls in the same assistant response"));
		session.subscribe((event) => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
				trace.push(event.assistantMessageEvent.delta);
			if (event.type === "tool_execution_end" && event.toolName === "announce_step")
				trace.push(event.isError ? JSON.stringify(event.result) : "step accepted");
			if (event.type === "agent_settled") trace.push("settled");
		});
		for ([narrate, announce] of [
			[false, false],
			[true, false],
			[true, true],
		] as const) {
			trace.length = 0;
			status.length = 0;
			await session.prompt("Run the two checks.");
			assert.deepEqual(trace, [
				"request",
				...(narrate ? [preamble] : []),
				...(announce ? ["step accepted"] : []),
				...checks.map(({ command }) => command),
				"boundary",
				"request",
				"settled",
			]);
			assert.ok(status.some((line) => line?.startsWith("Waiting…")));
			assert.ok(
				!status.some((line) => line && /^(Working|Responding)…/.test(line)),
				"instant replies should not flash Working or Responding",
			);
			assert.equal(
				status.some((line) => line?.startsWith("Checking the latest")),
				announce,
			);
			for (const { label } of checks) {
				assert.ok(!status.some((line) => line?.startsWith(`${label}…`)), status.join("\n"));
			}
			assert.ok(
				!status.some(
					(line) => line && /PRIVATE_FIXTURE_OUTPUT|no output yet|last output/.test(line),
				),
			);
			assert.equal(status.at(-1), undefined);
			assert.deepEqual(errors, []);
			console.log(
				`PASS: real Pi runs the same tool batch without extra requests ${narrate ? "with" : "without"} narration${announce ? " and a long label" : ""}`,
			);
		}
	} finally {
		session.dispose();
	}
} finally {
	await rm(root, { recursive: true, force: true });
}
