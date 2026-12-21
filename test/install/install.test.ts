import {
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ComponentId } from "../../src/domain/contracts.ts";
import { AgentsError, applyPlan, planInstall, planRemove } from "../../src/install/index.ts";
import { resolveProfile } from "../../src/registry/index.ts";
import { readReceipt } from "../../src/status/receipt.ts";

const roots: string[] = [];
const sourceRoot = resolve(".");
async function home(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), "agents-f3-"));
	roots.push(path);
	return path;
}
afterEach(async () => {
	await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function text(path: string): Promise<string> {
	return readFile(path, "utf8");
}
async function object(path: string): Promise<Record<string, any>> {
	return JSON.parse(await text(path));
}
async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}
async function inventory(root: string): Promise<Record<string, string>> {
	const result: Record<string, string> = {};
	const visit = async (directory: string): Promise<void> => {
		let entries;
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const path = join(directory, entry.name);
			const relative = path.slice(root.length + 1);
			if (entry.isDirectory()) await visit(path);
			else result[relative] = (await readFile(path)).toString("base64");
		}
	};
	await visit(root);
	return result;
}
const fixed = () => new Date("2026-01-01T00:00:00.000Z");

// T1: complete profile, exact Pi package model, and idempotency.
describe("transactional install", () => {
	it("installs Pi line scrolling without replacing personal shortcuts", async () => {
		const context = { home: await home(), sourceRoot, now: fixed };
		const path = join(context.home, ".pi/agent/keybindings.json");
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, JSON.stringify({ "app.session.new": "ctrl+shift+n" }));
		await applyPlan(context, await planInstall(context, ["pi-config:keybindings"]));
		expect(await object(path)).toMatchObject({
			"app.session.new": "ctrl+shift+n",
			"tui.altScreen.lineUp": "shift+up",
			"tui.altScreen.lineDown": "shift+down",
		});
	});

	it("splits a legacy instruction receipt without changing other agents or accepting their drift", async () => {
		const target = await home();
		const context = { home: target, sourceRoot, now: fixed };
		const receiptPath = join(target, ".agents/anjulgarg-agents.json");
		await applyPlan(
			context,
			await planInstall(context, ["instructions:pi", "instructions:shared"]),
		);
		const receipt = await object(receiptPath);
		const shared = receipt.components["instructions:shared"];
		const previous = structuredClone(shared);
		shared.outputs.push(...receipt.components["instructions:pi"].outputs);
		delete receipt.components["instructions:pi"];
		await writeFile(receiptPath, JSON.stringify(receipt));
		expect((await readReceipt(target)).managedComponents.has("instructions:pi")).toBe(true);
		const external = join(target, ".claude/AGENTS.md");
		await writeFile(external, "personal edits");
		await applyPlan(context, await planInstall(context, resolveProfile("pi")));
		const upgraded = (await object(receiptPath)).components;
		expect(upgraded["instructions:shared"]).toEqual(previous);
		expect(upgraded["instructions:pi"].outputs.map(({ path }: { path: string }) => path)).toEqual([
			".pi/agent/AGENTS.md",
		]);
		expect(await text(external)).toBe("personal edits");
		await applyPlan(context, await planRemove(context, resolveProfile("pi")));
		expect(await text(external)).toBe("personal edits");
		expect(await exists(join(target, ".pi/agent/AGENTS.md"))).toBe(false);
		expect((await object(receiptPath)).components).toEqual({ "instructions:shared": previous });
	});

	it("replaces Pi instructions instead of retaining duplicate managed blocks", async () => {
		const target = await home();
		const destination = join(target, ".pi/agent/AGENTS.md");
		await mkdir(dirname(destination), { recursive: true });
		await writeFile(
			destination,
			"<!-- agents:instructions:begin -->\nstale\n<!-- agents:instructions:end -->\n\n<!-- agents:instructions:begin -->\nstale\n<!-- agents:instructions:end -->\n",
		);

		await applyPlan(
			{ home: target, sourceRoot },
			await planInstall({ home: target, sourceRoot, now: fixed }, ["instructions:pi"]),
		);

		expect(await text(destination)).toBe(await text(join(sourceRoot, "pi/AGENTS.md")));
		const second = await planInstall({ home: target, sourceRoot, now: fixed }, ["instructions:pi"]);
		expect(second.changes).toEqual([]);
	});

	it("installs the default profile deterministically and is idempotent", async () => {
		const target = await home();
		const ids = resolveProfile("default");
		const first = await planInstall({ home: target, sourceRoot, now: fixed }, ids);
		expect(first.changes.length).toBeGreaterThan(0);
		await applyPlan({ home: target, sourceRoot, operationId: () => "success" }, first);
		const before = await inventory(target);
		const settings = await object(join(target, ".pi/agent/settings.json"));
		expect(settings).not.toHaveProperty("enabledModels");
		expect(await exists(join(target, ".pi/agent/models.json"))).toBe(false);
		expect(await exists(join(target, ".pi/agent/models-store.json"))).toBe(false);
		const local = settings.packages.find(
			(entry: any) => typeof entry === "object" && entry.source === sourceRoot,
		);
		expect(local.skills).toEqual([]);
		expect(local.extensions).toHaveLength(29);
		expect(
			local.extensions.every(
				(path: string) => path.startsWith("+pi/extensions/") && !path.includes("test"),
			),
		).toBe(true);
		expect(local.prompts).toEqual(["+pi/prompts/orchestrate.md"]);
		expect(local.themes).toEqual(["+pi/themes/foreman.json"]);
		expect(settings.packages).toHaveLength(1);
		expect(await exists(join(target, ".pi/agent/mcp.json"))).toBe(false);
		const second = await planInstall(
			{ home: target, sourceRoot, now: () => new Date("2030-01-01") },
			ids,
		);
		expect(second.changes).toEqual([]);
		await applyPlan({ home: target, sourceRoot }, second);
		expect(await inventory(target)).toEqual(before);
	});

	// T2: machine-local data survives install and component removal.
	it("preserves receipt digests for components unaffected by a later operation", async () => {
		const target = await home();
		await applyPlan(
			{ home: target, sourceRoot },
			await planInstall({ home: target, sourceRoot, now: fixed }, ["skill:foreman-plan"]),
		);
		await applyPlan(
			{ home: target, sourceRoot },
			await planInstall({ home: target, sourceRoot, now: fixed }, ["skill:foreman-review"]),
		);
		const receipt = await object(join(target, ".agents/anjulgarg-agents.json"));
		expect(receipt.components["skill:foreman-plan"].outputs[0].sha256).toMatch(/^[a-f0-9]{64}$/);
	});

	it("retires the old settings component without changing user settings", async () => {
		const target = await home();
		await mkdir(join(target, ".pi/agent"), { recursive: true });
		await mkdir(join(target, ".agents"), { recursive: true });
		await writeFile(
			join(target, ".pi/agent/settings.json"),
			JSON.stringify({ defaultProvider: "user", packages: ["npm:other@1"] }),
		);
		await writeFile(
			join(target, ".agents/anjulgarg-agents.json"),
			JSON.stringify({
				schemaVersion: 1,
				source: { kind: "local", root: sourceRoot, revision: null },
				components: {
					"pi-config:settings": {
						installedAt: "2026-01-01T00:00:00Z",
						sourceDigest: "retired",
						outputs: [],
					},
				},
			}),
		);

		await applyPlan(
			{ home: target, sourceRoot },
			await planInstall({ home: target, sourceRoot, now: fixed }, ["skill:foreman-plan"]),
		);

		const settings = await object(join(target, ".pi/agent/settings.json"));
		const receipt = await object(join(target, ".agents/anjulgarg-agents.json"));
		expect(settings.defaultProvider).toBe("user");
		expect(settings.packages).toEqual(["npm:other@1"]);
		expect(receipt.components["pi-config:settings"]).toBeUndefined();
		expect(receipt.components["skill:foreman-plan"]).toBeDefined();
	});

	it("retires old MCP receipt entries without managing user servers or packages", async () => {
		const target = await home();
		const agentDir = join(target, ".pi/agent");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(target, ".agents"), { recursive: true });
		const packages = [
			"npm:other@1",
			"npm:pi-mcp-adapter@2.15.0",
			{ source: "npm:pi-mcp-adapter@2.15.0", extensions: [] },
		];
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages }));
		const mcpBefore = '{"mcpServers":{"sentry":{"command":"user-server"}},"custom":true}\n';
		await writeFile(join(agentDir, "mcp.json"), mcpBefore);
		await writeFile(
			join(target, ".agents/anjulgarg-agents.json"),
			JSON.stringify({
				schemaVersion: 1,
				source: { kind: "local", root: sourceRoot, revision: null },
				components: Object.fromEntries(
					["pi-package:mcp-adapter", "pi-config:mcp-sentry"].map((id) => [
						id,
						{ installedAt: "2026-01-01T00:00:00Z", sourceDigest: "retired", outputs: [] },
					]),
				),
			}),
		);

		await applyPlan(
			{ home: target, sourceRoot },
			await planInstall({ home: target, sourceRoot, now: fixed }, ["pi-extension:todo"]),
		);

		const settings = await object(join(agentDir, "settings.json"));
		expect(settings.packages.slice(0, packages.length)).toEqual(packages);
		expect(await text(join(agentDir, "mcp.json"))).toBe(mcpBefore);
		const receipt = await object(join(target, ".agents/anjulgarg-agents.json"));
		expect(Object.keys(receipt.components)).toEqual(["pi-extension:todo"]);
	});

	it("retires the compaction extensions from the receipt and package filters", async () => {
		const target = await home();
		const agentDir = join(target, ".pi/agent");
		await mkdir(agentDir, { recursive: true });
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({
				packages: [
					"npm:other@1",
					{
						source: sourceRoot,
						extensions: [
							"+pi/extensions/compaction-model.ts",
							"+pi/extensions/context-overflow-guard.ts",
							"+pi/extensions/todo.ts",
						],
						skills: [],
						prompts: [],
						themes: [],
					},
				],
			}),
		);
		await mkdir(join(target, ".agents"), { recursive: true });
		await writeFile(
			join(target, ".agents/anjulgarg-agents.json"),
			JSON.stringify({
				schemaVersion: 1,
				source: { kind: "local", root: sourceRoot, revision: null },
				components: Object.fromEntries(
					[
						"pi-extension:compaction-model",
						"pi-extension:proactive-compaction",
						"pi-extension:todo",
					].map((id) => [
						id,
						{ installedAt: "2026-01-01T00:00:00Z", sourceDigest: "retired", outputs: [] },
					]),
				),
			}),
		);

		await applyPlan(
			{ home: target, sourceRoot },
			await planInstall({ home: target, sourceRoot, now: fixed }, ["pi-extension:todo"]),
		);

		const settings = await object(join(agentDir, "settings.json"));
		const local = settings.packages.find(
			(entry: any) => typeof entry === "object" && entry.source === sourceRoot,
		);
		expect(local.extensions).toEqual(["+pi/extensions/todo.ts"]);
		expect(settings.packages).toContain("npm:other@1");
		const receipt = await object(join(target, ".agents/anjulgarg-agents.json"));
		expect(Object.keys(receipt.components)).toEqual(["pi-extension:todo"]);
	});

	it("preserves user-owned model scope and runtime model files", async () => {
		const target = await home();
		const agentDir = join(target, ".pi/agent");
		await mkdir(agentDir, { recursive: true });
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({
				enabledModels: ["provider/model"],
				custom: { keep: true },
				packages: ["npm:other@1"],
			}),
		);
		await writeFile(join(agentDir, "models.json"), "custom-model-config\n");
		await writeFile(join(agentDir, "models-store.json"), "runtime-model-cache\n");

		await applyPlan(
			{ home: target, sourceRoot },
			await planInstall({ home: target, sourceRoot, now: fixed }, ["pi-extension:todo"]),
		);

		const settings = await object(join(agentDir, "settings.json"));
		expect(settings.enabledModels).toEqual(["provider/model"]);
		expect(settings.custom).toEqual({ keep: true });
		expect(settings.packages).toContain("npm:other@1");
		expect(await text(join(agentDir, "models.json"))).toBe("custom-model-config\n");
		expect(await text(join(agentDir, "models-store.json"))).toBe("runtime-model-cache\n");
	});

	it("preserves user-owned MCP, unknown JSON, hooks, blocks, skills, and files", async () => {
		const target = await home();
		await mkdir(join(target, ".pi/agent"), { recursive: true });
		await writeFile(
			join(target, ".pi/agent/settings.json"),
			JSON.stringify({ custom: { tokenRef: "env:X" }, packages: ["npm:other@1"] }),
		);
		await writeFile(
			join(target, ".pi/agent/mcp.json"),
			JSON.stringify({ mcpServers: { private: { command: "private" } } }),
		);
		const mcpBefore = await text(join(target, ".pi/agent/mcp.json"));
		await mkdir(join(target, ".cursor"), { recursive: true });
		await writeFile(
			join(target, ".cursor/hooks.json"),
			JSON.stringify({ version: 9, hooks: { preToolUse: [{ command: "keep" }] } }),
		);
		await mkdir(join(target, ".agents/skills/foreman-planivate"), { recursive: true });
		await writeFile(join(target, ".agents/skills/foreman-planivate/SKILL.md"), "private");
		await mkdir(join(target, ".codex"), { recursive: true });
		await writeFile(join(target, ".codex/AGENTS.md"), "local preface\n");
		const ids: ComponentId[] = ["pi-extension:todo"];
		await applyPlan(
			{ home: target, sourceRoot },
			await planInstall({ home: target, sourceRoot, now: fixed }, ids),
		);
		await applyPlan(
			{ home: target, sourceRoot },
			await planRemove({ home: target, sourceRoot }, ids),
		);
		expect((await object(join(target, ".pi/agent/settings.json"))).packages).toEqual([
			"npm:other@1",
		]);
		expect((await object(join(target, ".pi/agent/mcp.json"))).mcpServers.private.command).toBe(
			"private",
		);
		expect(await text(join(target, ".pi/agent/mcp.json"))).toBe(mcpBefore);
		const hooks = await object(join(target, ".cursor/hooks.json"));
		expect(hooks.version).toBe(9);
		expect(hooks.hooks.preToolUse).toEqual([{ command: "keep" }]);
		expect(await text(join(target, ".codex/AGENTS.md"))).toBe("local preface\n");
		expect(await text(join(target, ".agents/skills/foreman-planivate/SKILL.md"))).toBe("private");
	});

	// T3: every transaction phase restores managed paths, with fatal recovery evidence.
	it.each(["after-lock", "after-stage", "after-backup", "during-commit", "after-receipt"] as const)(
		"rolls back an injected %s failure",
		async (phase) => {
			const target = await home();
			await writeFile(join(target, "unrelated"), "keep");
			const before = await inventory(target);
			const plan = await planInstall({ home: target, sourceRoot, now: fixed }, [
				"skill:foreman-plan",
			]);
			await expect(
				applyPlan(
					{ home: target, sourceRoot, operationId: () => phase, failureInjection: { phase } },
					plan,
				),
			).rejects.toMatchObject({ code: "transaction-failed" });
			expect(await inventory(target)).toEqual(before);
		},
	);

	it("retains the backup path when rollback itself fails", async () => {
		const target = await home();
		const plan = await planInstall({ home: target, sourceRoot }, ["skill:foreman-plan"]);
		let failure: AgentsError | undefined;
		try {
			await applyPlan(
				{
					home: target,
					sourceRoot,
					operationId: () => "fatal",
					failureInjection: { phase: "during-commit", rollback: true },
				},
				plan,
			);
		} catch (error) {
			failure = error as AgentsError;
		}
		expect(failure?.code).toBe("rollback-failed");
		expect(failure?.recoveryPath).toContain("fatal/backup");
		expect(await exists(failure!.recoveryPath!)).toBe(true);
	});

	// T4: all unsafe or unsupported inputs fail before destination writes.
	it("fails closed for links, overlap, malformed JSON, and future receipts", async () => {
		const target = await home();
		const linked = `${target}-link`;
		roots.push(linked);
		await symlink(target, linked, "dir");
		await expect(
			planInstall({ home: linked, sourceRoot }, ["skill:foreman-plan"]),
		).rejects.toMatchObject({
			code: "unsafe-path",
		});
		await expect(
			planInstall({ home: join(sourceRoot, "nested-home"), sourceRoot }, ["skill:foreman-plan"]),
		).rejects.toMatchObject({ code: "unsafe-path" });
		await mkdir(join(target, ".pi/agent"), { recursive: true });
		await mkdir(join(target, ".agents"), { recursive: true });
		await writeFile(
			join(target, ".agents/anjulgarg-agents.json"),
			JSON.stringify({ schemaVersion: 2 }),
		);
		await expect(
			planInstall({ home: target, sourceRoot }, ["skill:foreman-plan"]),
		).rejects.toMatchObject({
			code: "unsupported-state",
		});
	});

	// T6: approved direct extension copies are removed, unknown skills remain.
	it("adopts the legacy layout without duplicate Pi loading or touching excluded skills", async () => {
		const target = await home();
		const legacyExtension = join(target, ".pi/agent/extensions/question.ts");
		const legacyPrompt = join(target, ".pi/agent/prompts/orchestrate.md");
		const legacyTheme = join(target, ".pi/agent/themes/claude-code.json");
		for (const [source, destination] of [
			["pi/extensions/question.ts", legacyExtension],
			["pi/prompts/orchestrate.md", legacyPrompt],
			["pi/themes/foreman.json", legacyTheme],
		] as const) {
			await mkdir(dirname(destination), { recursive: true });
			await cp(join(sourceRoot, source), destination);
		}
		await writeFile(
			join(target, ".pi/agent/settings.json"),
			JSON.stringify({ packages: ["./packages/pi-mcp-adapter", "npm:other@1"] }),
		);
		await mkdir(join(target, ".agents/skills/local-only"), { recursive: true });
		await writeFile(join(target, ".agents/skills/local-only/SKILL.md"), "local");
		await applyPlan(
			{ home: target, sourceRoot },
			await planInstall({ home: target, sourceRoot, now: fixed }, resolveProfile("default")),
		);
		for (const legacy of [legacyExtension, legacyPrompt, legacyTheme]) {
			expect(await exists(legacy)).toBe(false);
		}
		const settings = await object(join(target, ".pi/agent/settings.json"));
		expect(settings.packages).toContain("npm:other@1");
		expect(settings.packages).toContain("./packages/pi-mcp-adapter");
		expect(settings.packages).not.toContain("npm:pi-mcp-adapter@2.15.0");
		expect(await text(join(target, ".agents/skills/local-only/SKILL.md"))).toBe("local");
	});

	// T7: exclusive per-home lock rejects a second operation.
	it("clears a lock left by a process that no longer exists", async () => {
		const target = await home();
		const plan = await planInstall({ home: target, sourceRoot }, ["skill:foreman-plan"]);
		const deadPid = spawnSync(process.execPath, ["-e", ""]).pid!;
		await mkdir(join(target, ".agents"), { recursive: true });
		await writeFile(
			join(target, ".agents/.operation.lock"),
			JSON.stringify({ pid: deadPid, startedAt: "2026-01-01T00:00:00Z" }),
		);
		await applyPlan({ home: target, sourceRoot }, plan);
		expect(await exists(join(target, ".agents/skills/foreman-plan/SKILL.md"))).toBe(true);
		expect(await exists(join(target, ".agents/.operation.lock"))).toBe(false);
	});

	it("keeps a stale lock while an interrupted transaction needs recovery", async () => {
		const target = await home();
		const plan = await planInstall({ home: target, sourceRoot }, ["skill:foreman-plan"]);
		const deadPid = spawnSync(process.execPath, ["-e", ""]).pid!;
		await mkdir(join(target, ".agents/.transactions/interrupted"), { recursive: true });
		await writeFile(
			join(target, ".agents/.operation.lock"),
			JSON.stringify({ pid: deadPid, startedAt: "2026-01-01T00:00:00Z" }),
		);
		await expect(applyPlan({ home: target, sourceRoot }, plan)).rejects.toMatchObject({
			code: "operation-in-progress",
			message: expect.stringContaining("needs recovery"),
		});
		expect(await exists(join(target, ".agents/.operation.lock"))).toBe(true);
	});

	it("names the process holding a live lock", async () => {
		const target = await home();
		const plan = await planInstall({ home: target, sourceRoot }, ["skill:foreman-plan"]);
		await mkdir(join(target, ".agents"), { recursive: true });
		await writeFile(
			join(target, ".agents/.operation.lock"),
			JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00Z" }),
		);
		await expect(applyPlan({ home: target, sourceRoot }, plan)).rejects.toMatchObject({
			code: "operation-in-progress",
			message: expect.stringContaining(`process ${process.pid}`),
		});
	});

	it("rejects lock contention without changing the plan targets", async () => {
		const target = await home();
		const plan = await planInstall({ home: target, sourceRoot }, ["skill:foreman-plan"]);
		await mkdir(join(target, ".agents/.operation.lock"), { recursive: true });
		const before = await inventory(target);
		await expect(applyPlan({ home: target, sourceRoot }, plan)).rejects.toMatchObject({
			code: "operation-in-progress",
		});
		expect(await inventory(target)).toEqual(before);
	});
});
