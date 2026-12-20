import { automaticRecapStore, RECAP_SETTING_CHANGED } from "../lib/automatic-recaps.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth, type Component } from "@earendil-works/pi-tui";
import {
	createModelPreferenceStore,
	createGlobalUtilityModelStore,
	preferenceRequestOptions,
	promptHistoryTarget,
	resolvePreferredUtilityModel,
} from "../model-preference.ts";
import install from "../utility-model.ts";

const configuredModel = {
	provider: "utility-provider",
	id: "utility-fast",
	name: "Utility Fast",
	reasoning: true,
	thinkingLevelMap: { high: "high", off: "off" },
} as any;
const activeModel = {
	provider: "active-provider",
	id: "active-main",
	name: "Active Main",
	reasoning: true,
	thinkingLevelMap: { medium: "medium", off: "off" },
} as any;
const models = [configuredModel, activeModel];
const registry = {
	getAvailable: () => models,
	find: (provider: string, id: string) =>
		models.find((model) => model.provider === provider && model.id === id),
};
const context = {
	model: activeModel,
	thinkingLevel: "medium",
	modelRegistry: registry,
	ui: {
		notify: () => undefined,
	},
} as any;
const stateDir = mkdtempSync(join(tmpdir(), "pi-utility-model-"));
const store = createGlobalUtilityModelStore(join(stateDir, "utility-model.json"));

try {
	store.write({
		provider: configuredModel.provider,
		id: configuredModel.id,
		thinkingLevel: "high",
	});
	const selected = resolvePreferredUtilityModel(context, store);
	assert.equal(selected.preferred?.model, configuredModel);
	assert.equal(selected.preferred?.thinkingLevel, "high");
	assert.equal(selected.fallback?.model, activeModel);
	assert.equal(selected.fallback?.thinkingLevel, "medium");
	store.write(null);
	assert.equal(resolvePreferredUtilityModel(context, store).preferred?.model, activeModel);
} finally {
	rmSync(stateDir, { recursive: true, force: true });
}

// Exercise the real Pi dropdown with a fake model catalog and isolated settings.
initTheme("dark", false);
const dir = mkdtempSync(join(tmpdir(), "foreman-settings-"));
const file = join(dir, "utility.json");
const utility = createModelPreferenceStore(file);
const titles = createModelPreferenceStore(join(dir, "title.json"));
const compact = createModelPreferenceStore(join(dir, "compact.json"));
const summaries = createModelPreferenceStore(join(dir, "summaries.json"));
const suggestions = createModelPreferenceStore(join(dir, "suggestions.json"));
const recapFile = join(dir, "automatic-recaps.json");
const recaps = automaticRecapStore(recapFile);
const events: string[] = [];
const commands = new Map<string, any>();
const codex = {
	provider: "openai-codex",
	id: "demo",
	name: "Demo",
	reasoning: true,
	baseUrl: "https://private:token@example.com/api?secret=1",
};
const other = { ...codex, provider: "alt", reasoning: false };
let view: Component,
	closed = false;
const ctx = {
	hasUI: true,
	model: other,
	waitForIdle: async () => {},
	modelRegistry: {
		getAvailable: () => [other, codex],
		find: (provider: string, id: string) =>
			[other, codex].find((model) => model.provider === provider && model.id === id),
	},
	scopedModels: [],
	ui: {
		custom: (create: any) => {
			view = create(
				{ requestRender() {} },
				{ fg: (_: unknown, text: string) => text, bold: (s: string) => s },
				getKeybindings(),
				() => {
					closed = true;
				},
			);
		},
	},
};
const enter = "\r",
	down = "\x1b[B",
	up = "\x1b[A",
	esc = "\x1b";
function press(...keys: string[]) {
	for (const key of keys) view.handleInput!(key);
}
function render(width = 80) {
	const lines = view.render(width);
	assert.equal(lines.at(-3), "", "Separate the description from keyboard hints");
	assert(lines.every((line) => visibleWidth(line) <= width));
	return stripVTControlCharacters(lines.join("\n"));
}
try {
	install(
		{
			events: { emit: (event: string) => events.push(event) },
			on() {},
			registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
		} as any,
		utility,
		titles,
		compact,
		summaries,
		suggestions,
		recaps,
	);
	assert.deepEqual([...commands.keys()], ["foreman:settings"]);
	const open = () => commands.get("foreman:settings").handler("", ctx);
	const initial = JSON.stringify({
		version: 1,
		model: { provider: "alt", id: "demo", thinkingLevel: "off", custom: 1 },
		extra: 123,
	});
	writeFileSync(file, initial);
	await open();
	const initialView = render();
	assert.match(initialView, /recaps/);
	assert.equal(initialView.split("\n")[0], "─".repeat(80));
	assert.equal(initialView.split("\n").at(-1), "─".repeat(80));
	assert.match(initialView, /^> /m);
	assert.match(initialView, /^→ Utility model/m);
	assert.match(initialView, /Type to search · enter\/space to change · escape\/ctrl\+c to cancel/);
	assert.doesNotMatch(initialView, /Foreman Settings/);
	press(..."naming");
	assert.match(render(), /^→ Session naming/m);
	assert.doesNotMatch(render(), /Compaction strategy/);
	press(enter);
	assert.match(render(), /Model:/);
	press(esc);
	assert.match(render(), /^→ Session naming/m);
	press("z");
	assert.match(render(), /No matching settings/);
	press("\x15");
	assert.match(render(), /^→ Utility model/m);
	press(" ");
	assert.match(render(), /Model:/);
	press("\x03");
	assert(!closed);

	press(enter, "demo");
	for (const width of [40, 80]) {
		const output = render(width);
		console.log(output);
		assert.match(
			output,
			/Utility model[\s\S]*alt\/demo[\s\S]*openai-codex\/demo[\s\S]*Compaction model/,
		);
	}
	press("z", enter);
	assert.match(render(), /no match/i);
	press("\x7f", down, enter);
	assert.match(render(), /Thinking/);
	press(esc);
	assert.equal(readFileSync(file, "utf8"), initial);
	press(enter, "codex", enter, enter);
	assert.match(render(), /Speed/);
	assert.equal(readFileSync(file, "utf8"), initial);
	press(down);
	assert.match(render(), /credits/);
	press(enter);
	assert.match(render(), /Utility model .*fast/);
	const resolve = () =>
		resolvePreferredUtilityModel({ ...context, modelRegistry: { find: () => codex } }, utility);
	const fast = resolve();
	assert.deepEqual(preferenceRequestOptions(fast.preferred!).onPayload?.({ keep: true }), {
		keep: true,
		service_tier: "priority",
	});
	assert.equal(preferenceRequestOptions(fast.fallback!).onPayload, undefined);
	const stored = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(stored.model.provider, "openai-codex");
	assert.equal(stored.extra, 123);
	assert.equal(stored.model.custom, 1);
	assert.equal(stored.model.speed, "fast");
	press(enter, "codex", enter, enter, enter);
	assert.equal(preferenceRequestOptions(resolve().preferred!).onPayload, undefined);
	assert.doesNotMatch(render(), /Utility model .*fast/);
	press(enter, enter);
	assert.deepEqual(utility.read(), { status: "configured", model: null });
	press(down);
	assert.match(render(), /Summarizes conversation/);
	press(enter, "codex", enter, enter, down);
	assert.match(render(), /credits/);
	press(enter);
	assert.match(render(), /fast/);
	press(down, enter, down, enter);
	assert.deepEqual(titles.read(), { status: "configured", model: null });
	press(enter, "alt", enter, enter);
	assert.match(render(), /Session naming +alt\/demo/);
	press(enter, enter);
	assert.deepEqual(titles.read(), { status: "configured", model: null, inherit: true });
	press(down, enter, down, enter);
	assert.match(render(), /example.com/);
	assert.doesNotMatch(render(), /private|token|secret=1/);
	press(enter);
	assert.equal(summaries.read().status, "missing");
	press(enter, down, enter, down, enter);
	assert.match(render(), /Tool summaries +Compaction model/);
	codex.baseUrl = "https://changed.example.com";
	press(enter, esc);
	assert.match(render(), /Unavailable · Off/);
	press(enter, "alt", enter, down);
	other.baseUrl = "https://new.example.com";
	press(enter);
	assert.match(render(), /new.example.com/);
	assert.equal(summaries.read().status, "missing");
	press(down, enter);
	assert.match(render(), /Tool summaries +alt\/demo/);
	press(enter, enter);
	assert.match(render(), /Tool summaries +Off/);
	press(down);
	assert.match(render(), /Prompt suggestions +Off/);
	press(enter, down, enter);
	assert.match(render(), /unsent drafts/);
	press(enter);
	assert.equal(suggestions.read().status, "missing");
	press(enter, down, enter, down, enter);
	assert.deepEqual(suggestions.read(), { status: "configured", model: null, inherit: true });
	press(enter, down, enter, down, down);
	assert.match(render(), /Allow with history/);
	assert.match(render(), /earlier\s+reply\/follow-up/);
	const originalUrl = other.baseUrl;
	other.baseUrl = "https://unconfirmed.example.com";
	press(enter);
	assert.match(render(), /Suggestion destination changed/);
	assert.deepEqual(suggestions.read(), { status: "configured", model: null, inherit: true });
	other.baseUrl = originalUrl;
	press(enter, down, enter, down, down, enter);
	assert.deepEqual(suggestions.read(), {
		status: "configured",
		model: null,
		inherit: true,
		promptHistoryTarget: promptHistoryTarget(other as any),
	});
	assert.match(render(), /Prompt suggestions +Utility model · history/);
	other.baseUrl = "https://changed.example.com";
	press(enter, esc);
	assert.match(render(), /Utility model · history paused/);
	other.baseUrl = originalUrl;
	press(enter, down, enter, down, enter);
	assert.deepEqual(suggestions.read(), { status: "configured", model: null, inherit: true });
	press(enter, "codex", enter, enter, down, enter, down, enter);
	assert.match(render(), /Prompt suggestions .*fast/);
	press(enter, enter);
	assert.deepEqual(suggestions.read(), { status: "configured", model: null });
	press(down, " ");
	assert.match(render(), /Compaction strategy +native/);
	press(enter);
	assert.match(render(), /Compaction strategy +hybrid/);
	press(esc);
	assert(closed);
	await open();
	assert.match(render(), /Compaction strategy +hybrid/);
	press(enter);
	utility.write({ provider: "stale", id: "unknown", thinkingLevel: "off" });
	press(enter);
	assert.match(render(), /Settings changed/);
	assert.match(render(), /Unavailable/);
	utility.write = () => {
		throw new Error("Write failed");
	};
	press(enter, enter);
	assert.match(render(), /Write failed/);
	writeFileSync(file, '{"version":2}');
	press(enter);
	assert.match(render(), /Preserving/);
	assert.equal(readFileSync(file, "utf8"), '{"version":2}');
	press(up);
	assert.match(render(), /Automatic recaps +On/);
	press(enter);
	assert.match(render(), /Automatic recaps +Off/);
	assert.equal(recaps.read(), false);
	assert.equal(events.at(-1), RECAP_SETTING_CHANGED);
	writeFileSync(recapFile, '{"version":1,"enabled":false,"extra":123}');
	press(" ");
	assert.deepEqual(JSON.parse(readFileSync(recapFile, "utf8")), {
		version: 1,
		enabled: true,
		extra: 123,
	});
	writeFileSync(recapFile, '{"version":2}');
	press(enter);
	assert.match(render(), /preserved/);
	assert.equal(readFileSync(recapFile, "utf8"), '{"version":2}');
	press(down);
	assert.match(render(40), /Compaction strategy/);
	closed = false;
	press("\x03");
	assert(closed);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
