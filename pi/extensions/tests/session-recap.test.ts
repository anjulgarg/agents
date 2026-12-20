import assert from "node:assert/strict";
import { mock } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import install from "../session-recap/index.ts";
import { AWAY_MS, prepareRecap, RECAP_ENTRY_TYPE, validSummary } from "../session-recap/core.ts";
import { RECAP_SETTING_CHANGED } from "../lib/automatic-recaps.ts";

const now = Date.now();
let serial = 0;
const entry = (data: object, time = now) =>
	({ id: `id${++serial}`, timestamp: new Date(time).toISOString(), ...data }) as SessionEntry;
const user = (content: string) => entry({ type: "message", message: { role: "user", content } });
const reply = (text: string, time = now) =>
	entry(
		{
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
		},
		time,
	);
const turn = (n: number, time = now) => [user(`task ${n}`), reply(`result ${n}`, time)];
const noise = [
	entry({
		type: "custom",
		customType: "announce-step-activity",
		data: { phase: "SECRET progress" },
	}),
	entry({ type: "message", message: { role: "custom", content: "SECRET internal" } }),
	entry({ type: "message", message: { role: "toolResult", content: "SECRET tool output" } }),
	entry({
		type: "message",
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{ type: "text", text: "SECRET progress" },
				{ type: "toolCall", name: "bash", arguments: { command: "SECRET" } },
			],
		},
	}),
	entry({
		type: "custom",
		customType: RECAP_ENTRY_TYPE,
		data: { v: 1, recap: "# Session Recap SECRET legacy" },
	}),
];
const mixed = entry({
	type: "message",
	message: {
		role: "assistant",
		stopReason: "stop",
		content: [
			{ type: "thinking", thinking: "SECRET reasoning" },
			{
				type: "text",
				text: "SECRET commentary",
				textSignature: JSON.stringify({ v: 1, phase: "commentary" }),
			},
			{ type: "text", text: "Updated parser" },
		],
	},
});
assert.equal(
	prepareRecap([user("Fix parser"), ...noise, mixed]).source,
	"USER: Fix parser\nASSISTANT: Updated parser",
);
assert(!validSummary("a".repeat(401)));
assert(!validSummary("\x1b[31mred"));
assert(validSummary("😀".repeat(400)));
const large = prepareRecap([
	user("initial " + "a".repeat(9000)),
	...Array.from({ length: 20 }, (_, i) => turn(i)).flat(),
	reply("recent " + "b".repeat(9000) + " latest"),
]);
assert(large.source.length <= 6000);
assert.match(large.source, /initial/);
assert.match(large.source, /latest/);
assert(!prepareRecap([...turn(1), ...turn(2), ...noise]).eligible);
assert(prepareRecap([...turn(1), ...turn(2), ...turn(3)]).eligible);

const hooks = new Map<string, any>();
const commands = new Map<string, any>();
let renderer: any,
	focus: (value: boolean) => void = () => {};
let branch: SessionEntry[] = [];
let enabled = true,
	busy = false,
	queued = false,
	stopped = 0;
let pending: Promise<void> | undefined;
const notes: string[] = [],
	calls: any[] = [],
	saved: any[] = [];
const model = { provider: "openai-codex", id: "utility", reasoning: false };
let output = "Fixed parsing. Next, run tests.";
const theme = {
	fg: (color: string, s: string) => {
		assert.equal(color, "muted");
		return `\x1b[90m${s}\x1b[39m`;
	},
	bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
	italic: (s: string) => s,
};
const widgets: (string | undefined)[] = [];
const ctx = {
	mode: "tui",
	sessionManager: { getBranch: () => branch },
	ui: {
		notify: (text: string) => notes.push(text),
		setWidget: (
			key: string,
			factory?: (tui: unknown, colors: typeof theme) => { render(width: number): string[] },
		) => {
			assert.equal(key, RECAP_ENTRY_TYPE);
			widgets.push(factory?.(null, theme).render(80)[0].trimEnd());
		},
	},
	isIdle: () => !busy,
	hasPendingMessages: () => queued,
	modelRegistry: {
		find: () => model,
		complete: async (target: any, body: any, options: any) => {
			calls.push({ target, body, options });
			await pending;
			return { stopReason: "stop", content: [{ type: "text", text: output }] };
		},
	},
};
const on = (event: string, fn: any) => hooks.set(event, fn);
install(
	{
		on,
		events: { on },
		registerEntryRenderer: (type: string, fn: any) => {
			assert.equal(type, RECAP_ENTRY_TYPE);
			renderer = fn;
		},
		registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
		appendEntry: (customType: string, data: any) => {
			saved.push(data);
			branch.push(entry({ type: "custom", customType, data }));
		},
	} as any,
	{
		store: {
			read: () => ({
				status: "configured",
				model: { provider: model.provider, id: model.id, thinkingLevel: "off", speed: "fast" },
			}),
			write: () => assert.fail(),
		},
		automatic: { read: () => enabled, write: () => assert.fail() },
		observeFocus: (_pi, _ctx, handler) => {
			focus = handler;
			return () => {
				stopped++;
			};
		},
	},
);
const emit = (event: string, data = {}) => hooks.get(event)(data, ctx);
const manual = () => commands.get("recap").handler("", ctx);
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
assert.deepEqual([...commands.keys()], ["recap"]);
await manual();
assert.equal(calls.length, 0);
assert.match(notes.pop()!, /No conversation/);
branch = [
	user("Fix parser"),
	...noise,
	mixed,
	user("How do I see a recap?"),
	reply("Type /recap and press Enter."),
];
enabled = false;
await manual();
assert.equal(saved.length, 1);
assert.deepEqual(widgets, [" \x1b[90m✻ Generating recap…\x1b[39m", undefined]);
assert.equal(calls[0].target, model);
assert.equal(calls[0].options.onPayload({}).service_tier, "priority");
assert.doesNotMatch(JSON.stringify(calls[0].body), /SECRET/);
const request = calls[0].body;
assert.match(request.messages[0].content, /Updated parser[\s\S]*Type \/recap/);
assert.match(request.systemPrompt, /not just the last exchange/);
assert.match(request.systemPrompt, /decisions[\s\S]*next agreed step/);
assert.match(request.systemPrompt, /Ignore incidental questions/);
const component = renderer({ data: saved[0] }, {}, theme);
assert(component.render(80)[0].startsWith(" \x1b[90m✻ \x1b[1mRecap:\x1b[22m Fixed parsing"));
assert(component.render(22).every((line: string) => /^ [^ ]/.test(line)));
assert(component.render(22).every((line: string) => visibleWidth(line) <= 22));
assert.equal(renderer({ data: { v: 1, recap: "legacy" } }, {}, theme), undefined);
const manager = SessionManager.inMemory("/tmp/foreman-recap");
manager.appendCustomEntry(RECAP_ENTRY_TYPE, saved[0]);
assert.deepEqual(manager.buildSessionProjection().messages, []);
branch.push(...noise);
await manual();
assert.equal(calls.length, 1);
assert.equal(saved.length, 1);
branch.push(...turn(2));
assert(!prepareRecap(branch).eligible);
branch.push(...turn(3));
assert(prepareRecap(branch).eligible);
await manual();
assert.equal(saved.length, 2);
const source = calls.at(-1).body.messages[0].content;
assert.match(source, /PREVIOUS RECAP: Fixed parsing/);
assert.match(source, /task 3/);
assert.doesNotMatch(source, /Fix parser|SECRET/);
branch.push(...turn(4));
output = "x".repeat(401);
await manual();
assert.equal(saved.length, 2);
assert.match(notes.pop()!, /Could not/);
assert.equal(widgets.at(-1), undefined);
output = "Latest work.";
let release!: () => void;
pending = new Promise((resolve) => {
	release = resolve;
});
const generating = manual();
assert.equal(widgets.at(-1), " \x1b[90m✻ Generating recap…\x1b[39m");
await manual();
assert.match(notes.pop()!, /already/);
branch.push(...turn(5));
release();
await generating;
pending = undefined;
assert.equal(saved.length, 2, "stale result discarded");

assert.equal(widgets.at(-1), undefined);
const cancelled = manual();
assert.equal(widgets.at(-1), " \x1b[90m✻ Generating recap…\x1b[39m");
emit("agent_start");
assert.equal(widgets.at(-1), undefined);
await cancelled;
assert.equal(saved.length, 2);
widgets.length = 0;
mock.timers.enable({ apis: ["Date", "setTimeout"], now });
async function advance(ms: number) {
	mock.timers.tick(ms);
	await settle();
}
try {
	enabled = true;
	branch = [...turn(1), ...turn(2), ...turn(3)];
	emit("session_start", { reason: "startup" });
	await advance(AWAY_MS);
	assert.equal(saved.length, 2, "focused terminal stays quiet");
	focus(false);
	await advance(AWAY_MS - 1);
	focus(true);
	await advance(1);
	assert.equal(saved.length, 2, "return cancels timer");
	focus(false);
	await advance(2000);
	emit("agent_start");
	emit("agent_settled", { aborted: false });
	await advance(AWAY_MS - 1);
	assert.equal(saved.length, 2);
	await advance(1);
	assert.equal(saved.length, 3, "five minutes after later of blur or settle");
	branch.push(...turn(4));
	emit("agent_settled");
	await advance(AWAY_MS);
	assert.equal(saved.length, 3);
	branch.push(...turn(5));
	emit("agent_settled");
	enabled = false;
	emit(RECAP_SETTING_CHANGED);
	await advance(AWAY_MS);
	assert.equal(saved.length, 3);
	enabled = true;
	pending = new Promise((resolve) => {
		release = resolve;
	});
	emit(RECAP_SETTING_CHANGED);
	await advance(1);
	const request = calls.at(-1);
	focus(true);
	assert(request.options.signal.aborted);
	release();
	await settle();
	pending = undefined;
	assert.equal(saved.length, 3);
	busy = true;
	focus(false);
	await advance(AWAY_MS);
	focus(true);
	busy = false;
	queued = true;
	focus(false);
	await advance(AWAY_MS);
	focus(true);
	queued = false;
	assert.equal(saved.length, 3);
	emit("session_shutdown");
	assert.equal(stopped, 1);
	emit("session_start", { reason: "resume" });
	await advance(1);
	assert.equal(saved.length, 4, "old resume");
	emit("session_start", { reason: "startup" });
	await advance(1);
	assert.equal(saved.length, 4, "reopen does not duplicate");
	branch = [...turn(1), ...turn(2), ...turn(3, Date.now())];
	emit("session_start", { reason: "resume" });
	await advance(1);
	assert.equal(saved.length, 4, "recent session");
	focus(false);
	emit("session_shutdown");
	await advance(AWAY_MS);
	assert.equal(saved.length, 4);
	assert.deepEqual(widgets, [], "automatic recaps stay quiet");
} finally {
	mock.timers.reset();
}
console.log(
	"PASS: inline recap, filtering, timing, cancellation, settings, resume and duplicate prevention",
);
