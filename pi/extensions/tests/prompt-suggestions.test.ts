import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	getCurrentTools,
	type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionUIContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { NEXT_PROMPT_TOOL } from "../lib/next-prompt-message.ts";
import { registerNextPromptTool } from "../lib/next-prompt-tool.ts";
import { isTerminalAssistantMessage, TranscriptActivity } from "../lib/conversation-activity.ts";
import { extractSessionEvidence } from "../lib/session-evidence.ts";
import { prepareRecap } from "../session-recap/core.ts";
import type { ModelPreferenceStoreReadResult } from "../model-preference.ts";

const provider = "suggestions-test";
const api = "suggestions-test-api";
const modelId = "scripted-primary";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const suggestion = "Add a regression test for the parser.";
const answer = { type: "text", text: "I fixed the parser." } as const;
const suggest = (prompt: string) => ({
	type: "toolCall" as const,
	id: "suggestion-1",
	name: NEXT_PROMPT_TOOL,
	arguments: { prompt },
});
const otherTool = { type: "toolCall", id: "work-1", name: "test_work", arguments: {} } as const;
let responses: AssistantMessage["content"][] = [];
let sentTools: string[][] = [];
let shown: (string | undefined)[] = [];
let setting: ModelPreferenceStoreReadResult = { status: "missing" };
let canOffer = true;
let continueNext = false;
let queueNext = false;
let abortNext = false;
let otherCalls = 0;
const errors: unknown[] = [];
const root = await mkdtemp(join(tmpdir(), "foreman-suggestions-"));
try {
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
				name: "Scripted primary model",
				reasoning: false,
				input: ["text"],
				cost,
				contextWindow: 10_000,
				maxTokens: 1000,
			},
		],
		streamSimple(_model, context) {
			sentTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
			const content = responses.shift();
			assert.ok(content, "an unexpected extra model request");
			const stream = createAssistantMessageEventStream();
			const reason = content.some((part) => part.type === "toolCall") ? "toolUse" : "stop";
			stream.push({
				type: "done",
				reason,
				message: {
					role: "assistant",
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
					content,
					stopReason: reason,
					timestamp: Date.now(),
				},
			});
			return stream;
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
			(pi) => {
				registerNextPromptTool(
					pi,
					{ read: () => setting, write() {} },
					() => canOffer,
					(prompt) => shown.push(prompt),
				);
				pi.registerTool({
					name: "test_work",
					label: "Test work",
					description: "Test the mixed-batch guard.",
					parameters: Type.Object({}),
					async execute() {
						otherCalls++;
						return {
							content: [{ type: "text", text: "Finished work" }],
							details: undefined,
							terminate: true,
						};
					},
				});
				pi.on("turn_end", (_event, ctx) => {
					assert.deepEqual(shown, [], "no suggestion is published before settlement");
					if (abortNext) {
						abortNext = false;
						ctx.abort();
					}
					if (queueNext) {
						queueNext = false;
						pi.sendUserMessage("Actually, review the changes first.", { deliverAs: "followUp" });
					}
					if (continueNext) {
						continueNext = false;
						return { continue: true };
					}
				});
			},
		],
	});
	await resourceLoader.reload();
	const manager = SessionManager.inMemory(root);
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: root,
		modelRuntime,
		model,
		sessionManager: manager,
		settingsManager,
		resourceLoader,
	});
	try {
		await session.bindExtensions({
			mode: "tui",
			uiContext: {} as ExtensionUIContext,
			onError: (e) => errors.push(e),
		});
		async function run(
			expected: string | undefined,
			declared: boolean,
			...turns: typeof responses
		) {
			shown = [];
			sentTools = [];
			responses = [...turns];
			const aborted = abortNext;
			await session.prompt("Fix the parser.");
			assert.deepEqual(responses, []);
			assert.equal(sentTools.length, turns.length, "number of primary model requests");
			assert.deepEqual(
				sentTools.map((tools) => tools.includes(NEXT_PROMPT_TOOL)),
				turns.map(() => declared),
			);
			assert.deepEqual(shown, aborted ? [] : [expected]);
			assert.deepEqual(errors, []);
		}
		await run(suggestion, true, [answer, suggest(suggestion)]);
		const branch = manager.getBranch();
		assert.ok(
			branch.some(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					isTerminalAssistantMessage(entry.message),
			),
		);
		const evidence = extractSessionEvidence(branch)
			.map((item) => item.text)
			.join("\n");
		assert.match(evidence, /AGENT: I fixed the parser/);
		assert.doesNotMatch(evidence, /suggest_next_prompt|regression test/);
		assert.match(prepareRecap(branch).source, /ASSISTANT: I fixed the parser/);
		const activity = new TranscriptActivity(0);
		assert.ok(
			branch.every(
				(entry) =>
					entry.type !== "message" ||
					!["user", "assistant", "toolResult"].includes(entry.message.role) ||
					!activity.observe(entry.message as Parameters<typeof activity.observe>[0]),
			),
			"suggestions do not count as work",
		);
		await run(undefined, true, [answer]);
		await run(undefined, true, [answer, suggest("!run tests")]);
		await run(undefined, true, [answer, suggest("Add a test.\nRun it.")]);
		await run(undefined, true, [suggest(suggestion)], [answer]);
		await run(undefined, true, [answer, suggest(suggestion), otherTool], [answer]);
		assert.equal(otherCalls, 1);
		continueNext = true;
		await run(undefined, true, [answer, suggest(suggestion)], [answer]);
		queueNext = true;
		await run(undefined, true, [answer, suggest(suggestion)], [answer]);
		abortNext = true;
		await run(undefined, true, [answer, suggest(suggestion)]);
		setting = { status: "configured", model: null };
		await run(undefined, false, [answer]);
		setting = { status: "configured", model: null, followUpsOnly: true };
		await run(suggestion, true, [answer, suggest(suggestion)]);
		canOffer = false;
		await run(undefined, false, [answer]);
		console.log(
			"PASS: real Pi terminal suggestion, no extra request, continuation, invalid text, and Off",
		);
	} finally {
		session.dispose();
	}
} finally {
	await rm(root, { recursive: true, force: true });
}
