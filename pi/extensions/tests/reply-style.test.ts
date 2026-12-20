import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONVERSATIONAL_STYLE,
	REPLY_PREFERENCE,
	createReplyStyleStore,
	registerReplyStyle,
} from "../lib/reply-style.ts";

const dir = mkdtempSync(join(tmpdir(), "foreman-reply-style-"));
const file = join(dir, "reply-style.json");
const store = createReplyStyleStore(file);
const childFlag = process.env.PI_SUBAGENT_CHILD;

function install() {
	let handler: ((event: any) => any) | undefined;
	registerReplyStyle({ on: (_: string, h: any) => (handler = h) } as any, store);
	return handler;
}
const run = (handler: (event: any) => any, messageType: "user" | "custom") => {
	const sections: Record<string, string> = { reply_style: "stale" };
	const result = handler({ messageType, prompt: "hi", systemPromptOptions: { sections } });
	return { result, sections };
};

try {
	delete process.env.PI_SUBAGENT_CHILD;
	const handler = install()!;

	assert.deepEqual(store.read(), { status: "missing" });
	let out = run(handler, "user");
	assert.equal(out.result, undefined, "missing settings leave replies unchanged");
	assert.equal(out.sections.reply_style, undefined, "a disabled style removes its prompt section");

	store.write("conversational");
	out = run(handler, "user");
	assert.equal(out.sections.reply_style, CONVERSATIONAL_STYLE);
	assert.deepEqual(out.result, {
		message: { customType: "reply-style", content: REPLY_PREFERENCE, display: false },
	});
	out = run(handler, "custom");
	assert.equal(out.result, undefined, "job and subagent wakes get no reminder");
	assert.equal(out.sections.reply_style, CONVERSATIONAL_STYLE);

	writeFileSync(file, "{not json");
	assert.deepEqual(store.read(), { status: "invalid" });
	assert.equal(run(handler, "user").result, undefined, "an invalid file falls back to off");

	process.env.PI_SUBAGENT_CHILD = "1";
	assert.equal(install(), undefined, "subagents keep their full reports");
	console.log("PASS: reply style");
} finally {
	if (childFlag === undefined) delete process.env.PI_SUBAGENT_CHILD;
	else process.env.PI_SUBAGENT_CHILD = childFlag;
	rmSync(dir, { recursive: true, force: true });
}
