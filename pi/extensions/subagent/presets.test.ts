import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerPresetCommands } from "./preset-commands.ts";
import { listPresetIds, loadPreset } from "./presets.ts";

const dir = mkdtempSync(join(tmpdir(), "foreman-presets-"));
const source = `---
name: Scout
model: test/light
thinking: medium
tools: [read, grep, find, ls]
maxParallel: 5
---
Trace callers.`;
try {
	assert.deepEqual(listPresetIds(join(dir, "missing")), []);
	const file = join(dir, "scout.md");
	for (const [key, value] of [
		["read", "bash"],
		["[read, grep, find, ls]", "[]"],
		["Scout", '"Scout\\nOther"'],
		["medium", "huge"],
		["5", "11"],
		["test/light", "light"],
		["Trace callers.", ""],
	] as const) {
		writeFileSync(file, source.replace(key, value));
		assert.throws(() => loadPreset("scout", dir));
	}
	writeFileSync(file, source);
	writeFileSync(join(dir, "other.txt"), source);
	assert.throws(() => loadPreset("../scout", dir));
	if (process.platform !== "win32") {
		symlinkSync(file, join(dir, "linked.md"));
		assert.throws(() => loadPreset("linked", dir));
	}
	assert.deepEqual(listPresetIds(dir), ["scout"]);
	assert.deepEqual(loadPreset("scout", dir), {
		id: "scout",
		name: "Scout",
		model: "test/light",
		thinking: "medium",
		tools: ["read", "grep", "find", "ls"],
		maxParallel: 5,
		instructions: "Trace callers.",
	});
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const sent: string[] = [];
	const notices: string[] = [];
	const pi = {
		registerCommand: (name, command) => commands.set(name, command),
		sendUserMessage: (text) => sent.push(String(text)),
	} as Partial<ExtensionAPI> as ExtensionAPI;
	registerPresetCommands(pi, dir);
	const command = commands.get("agent:scout")!;
	const model = { provider: "test", id: "heavy" };
	const ctx = {
		scopedModels: [{ model }],
		ui: { notify: (message: string) => notices.push(message) },
	} as unknown as ExtensionCommandContext;
	await command.handler("", ctx);
	await command.handler("trace config", ctx);
	assert.match(notices[0]!, /Usage/);
	assert.match(notices[1]!, /test\/light/);
	assert.equal(sent.length, 0);
	model.id = "light";
	await command.handler("trace config", ctx);
	assert.match(sent[0]!, /preset "scout".*up to 5.*trace config/s);
	assert.match(sent[0]!, /completion wake.*subagent_result only for missing evidence/);
	assert.ok(!sent[0]!.includes("Trace callers."));
} finally {
	rmSync(dir, { recursive: true, force: true });
}
