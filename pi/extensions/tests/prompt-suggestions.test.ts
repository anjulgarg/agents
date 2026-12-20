import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildPromptSuggestionContext } from "../lib/prompt-suggestion-context.ts";
import { PromptSuggestions } from "../lib/prompt-suggestions.ts";
import { promptHistoryTarget, type ModelPreferenceStoreReadResult } from "../model-preference.ts";

const model = {
	provider: "openai-codex",
	id: "suggestions-test",
	api: "openai-codex-responses" as const,
	baseUrl: "https://approved.example.test",
	reasoning: false,
};
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const say = (session: SessionManager, content: string) =>
	session.appendMessage({ role: "user", content, timestamp: 0 });
const reply = (session: SessionManager, text: string, fields: Partial<AssistantMessage> = {}) =>
	session.appendMessage({
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [{ type: "text", text }],
		timestamp: 0,
		stopReason: "stop",
		usage,
		...fields,
	});
const payload = (context?: Context) => {
	assert(context);
	const message = context.messages[0];
	assert.equal(typeof message.content, "string");
	return JSON.parse(message.content as string);
};
const contextualize = (session: SessionManager) =>
	buildPromptSuggestionContext(session.getBranch(), "", true);

{
	const session = SessionManager.inMemory();
	assert.equal(contextualize(session), undefined);
	say(session, "First request");
	assert.equal(contextualize(session), undefined);
	const parent = reply(session, "First answer");
	say(session, "OTHER_BRANCH_USER");
	reply(session, "OTHER_BRANCH_ASSISTANT");
	session.branch(parent);
	say(session, "My actual follow-up");
	say(session, "Additional context");
	const edited = reply(session, "PRIVATE_ORIGINAL");
	say(session, "Do not pair this with a different reply");
	reply(session, "ABORTED", { stopReason: "aborted" });
	say(session, "Try the next task");
	reply(session, "PROGRESS", {
		stopReason: "toolUse",
		content: [
			{ type: "text", text: "PROGRESS" },
			{ type: "toolCall", id: "tool", name: "test-tool", arguments: {} },
		],
	});
	session.appendMessage({
		role: "toolResult",
		toolCallId: "tool",
		toolName: "test-tool",
		content: [{ type: "text", text: "TOOL_OUTPUT" }],
		isError: false,
		timestamp: 0,
	});
	reply(session, "", {
		content: [
			{ type: "thinking", thinking: "REASONING" },
			{ type: "text", text: "COMMENTARY", textSignature: '{"v":1,"phase":"commentary"}' },
			{ type: "text", text: "Latest finished answer" },
		],
	});
	session.appendContextEdit(edited, null);
	assert.deepEqual(payload(contextualize(session)), {
		latest: { assistantReply: "Latest finished answer", userPrompt: "Try the next task" },
		followUps: [{ assistantReply: "First answer", nextUserPrompt: "My actual follow-up" }],
	});
}

{
	const session = SessionManager.inMemory();
	for (let i = 0; i < 14; i++) {
		say(session, `Request ${i}`);
		reply(session, `Reply ${i}`);
	}
	const request = contextualize(session);
	const { latest, followUps } = payload(request);
	assert.equal(latest.assistantReply, "Reply 13");
	assert.equal(followUps.length, 10);
	assert.deepEqual(followUps.at(0), { assistantReply: "Reply 3", nextUserPrompt: "Request 4" });
	assert.deepEqual(followUps.at(-1), { assistantReply: "Reply 12", nextUserPrompt: "Request 13" });
	const consecutive = SessionManager.inMemory();
	for (let i = 0; i < 14; i++) {
		say(consecutive, `Request ${i}: ${"\\".repeat(900)}`);
		reply(consecutive, `Reply ${i}: ${'"'.repeat(900)}`);
	}
	const bounded = contextualize(consecutive);
	assert(bounded);
	assert(String(bounded.messages[0].content).length <= 6_000);
	const packed = payload(bounded);
	assert(packed.followUps.length > 0 && packed.followUps.length < 10);
	assert.match(packed.latest.assistantReply, /^Reply 13:/);
	assert.match(packed.followUps.at(-1).assistantReply, /^Reply 12:/);
	assert.doesNotMatch(String(bounded.messages[0].content), /Reply 0:/);
}

{
	const session = SessionManager.inMemory();
	for (let i = 0; i < 7; i++) {
		say(session, `Input ${i}`);
		reply(session, `Reply ${i}`);
	}
	const calls: { context: Context; options: any }[] = [];
	const preferred = { provider: model.provider, id: model.id, thinkingLevel: "off" as const };
	let preference: ModelPreferenceStoreReadResult = {
		status: "configured",
		model: null,
		inherit: true,
	};
	let currentModel = model;
	let authOverride: string | undefined;
	let authReady: Promise<void> | undefined;
	let text = "";
	const store = { read: () => preference, write() {} };
	const utility = { read: () => ({ status: "configured" as const, model: preferred }), write() {} };
	const ctx = {
		model,
		sessionManager: session,
		isIdle: () => true,
		hasPendingMessages: () => false,
		modelRegistry: {
			find: () => currentModel,
			getApiKeyAndHeaders: async () => {
				await authReady;
				return { ok: true as const, baseUrl: authOverride };
			},
			complete: async (_model: unknown, context: Context, options: any) => {
				calls.push({ context, options });
				return { stopReason: "stop", content: [{ type: "text", text: `${text}Run tests` }] };
			},
		},
	} as unknown as ExtensionContext;
	const suggestions = new PromptSuggestions(
		ctx,
		() => text,
		() => {},
		store,
		utility,
		0,
	);
	async function predict() {
		const before = calls.length;
		suggestions.schedule();
		await wait(15);
		assert.equal(calls.length, before + 1, "one request per prediction");
		return calls.at(-1)!;
	}
	assert.equal(
		payload((await predict()).context).followUps,
		undefined,
		"existing consent stays recent-only",
	);
	preference = { ...preference, promptHistoryTarget: promptHistoryTarget(model as any) };
	const enriched = await predict();
	assert.equal(payload(enriched.context).followUps[0].assistantReply, "Reply 0");
	assert.throws(
		() => enriched.options.onPayload({}, { ...model, baseUrl: "https://unapproved.example.test" }),
		/approval or destination changed/,
	);
	text = "Check ";
	assert.deepEqual(
		payload((await predict()).context),
		payload(buildPromptSuggestionContext(session.getBranch(), text)),
		"typed completions keep the old payload",
	);
	text = "";
	currentModel = { ...model, baseUrl: "https://unapproved.example.test" };
	assert.equal(
		payload((await predict()).context).followUps,
		undefined,
		"a different endpoint gets only recent context",
	);
	currentModel = model;
	authOverride = "https://override.example.test";
	assert.equal(
		payload((await predict()).context).followUps,
		undefined,
		"an auth override gets only recent context",
	);
	authOverride = undefined;
	let release!: () => void;
	authReady = new Promise<void>((resolve) => (release = resolve));
	const beforeRevoking = calls.length;
	suggestions.schedule();
	preference = { status: "configured", model: null };
	release();
	await wait(15);
	assert.equal(calls.length, beforeRevoking, "revocation during auth prevents the request");
	suggestions.cancel();
}

console.log(
	"PASS: prompt history pairing, bounds, opt-in, endpoint guards and unchanged typed requests",
);
