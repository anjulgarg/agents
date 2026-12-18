import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentsUiServices } from "../../src/cli/services.ts";
import { applyPlan } from "../../src/install/index.ts";
import type { OperationPlan } from "../../src/install/index.ts";
import { components, resolveProfile, resolveSelection } from "../../src/registry/index.ts";
import { cleanupFixtures, fixtureHome, inventory, runAgents, sourceRoot } from "./helpers.ts";

afterEach(cleanupFixtures);

function jsonOutput(output: string): any {
	return JSON.parse(output);
}

function expectDefaultInstall(listed: {
	components: { id: string; status: string; managed: boolean }[];
}): void {
	const defaults = new Set<string>(resolveProfile("default"));
	for (const component of listed.components) {
		const selected = defaults.has(component.id);
		expect(component).toMatchObject({
			managed: selected,
			status: selected ? "installed" : "available",
		});
	}
}

async function install(home: string, selection: readonly string[] = []): Promise<any> {
	const result = await runAgents(home, ["install", ...selection, "--yes", "--json"]);
	expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" });
	return jsonOutput(result.stdout);
}

describe("temporary-home CLI parity", () => {
	it("T1 installs the default profile into an empty isolated home", async () => {
		const { home } = await fixtureHome();
		const result = await install(home);
		expect(result.plan.resolved).toEqual(resolveProfile("default"));

		const listed = await runAgents(home, ["list", "--json"]);
		expect(listed.code).toBe(0);
		const inspection = jsonOutput(listed.stdout);
		expect(inspection.components).toHaveLength(components.length);
		expectDefaultInstall(inspection);
	});

	it.each(["pi", "default"])("keeps %s installation and removal inside Pi", async (profile) => {
		const { home } = await fixtureHome();
		const paths = [
			".claude/AGENTS.md",
			".claude/CLAUDE.md",
			".cursor/AGENTS.md",
			".codex/AGENTS.md",
			".config/opencode/AGENTS.md",
			".agents/skills/foreman-plan/SKILL.md",
		];
		for (const path of paths) {
			await mkdir(dirname(join(home, path)), { recursive: true });
			await writeFile(join(home, path), "keep " + path);
		}
		const result = await install(home, ["--profile", profile]);
		expect(
			result.plan.changes.every(
				({ path }: { path: string }) =>
					path.startsWith(join(home, ".pi") + "/") ||
					path === join(home, ".agents/anjulgarg-agents.json"),
			),
		).toBe(true);
		for (const path of paths) expect(await readFile(join(home, path), "utf8")).toBe("keep " + path);
		const removed = await runAgents(home, ["remove", "--profile", profile, "--yes", "--json"]);
		expect(removed.code, removed.stderr).toBe(0);
		for (const path of paths) expect(await readFile(join(home, path), "utf8")).toBe("keep " + path);
	});

	it("installs other agents' guidance only when selected", async () => {
		const { home } = await fixtureHome();
		await install(home, ["--component", "instructions:shared"]);
		const files = await inventory(home);
		for (const path of [
			".claude/AGENTS.md",
			".claude/CLAUDE.md",
			".cursor/AGENTS.md",
			".codex/AGENTS.md",
			".config/opencode/AGENTS.md",
		])
			expect(files[path]).toBeDefined();
		expect(files[".pi/agent/AGENTS.md"]).toBeUndefined();
	});

	it("T1 installs a category into its own empty home", async () => {
		const { home } = await fixtureHome();
		const result = await install(home, ["--category", "pi-extension"]);
		const extensionIds = components
			.filter(({ category }) => category === "pi-extension")
			.map(({ id }) => id);
		expect(result.plan.requested).toEqual(extensionIds);
		expect(result.plan.resolved).toEqual(resolveSelection(extensionIds));
		const settings = JSON.parse(await readFile(join(home, ".pi/agent/settings.json"), "utf8"));
		expect(settings.packages[0].extensions).toHaveLength(extensionIds.length);
	});

	it("T1 and T3 install one skill and preserve its complete directory", async () => {
		const { home } = await fixtureHome();
		await install(home, ["--component", "skill:foreman-plan"]);
		expect(
			await readFile(join(home, ".agents/skills/foreman-plan/plan-template.md"), "utf8"),
		).toContain("# <Plan title>");
	});

	it("T3 installs all skills without selecting unrelated categories", async () => {
		const { home } = await fixtureHome();
		const result = await install(home, ["--profile", "skills"]);
		expect(result.plan.resolved).toEqual(resolveProfile("skills"));
		expect(result.plan.resolved).toHaveLength(3);
	});

	it("T3 resolves the plan-mode skill dependency", async () => {
		const { home } = await fixtureHome();
		const result = await install(home, ["--component", "pi-extension:plan-mode"]);
		expect(result.plan.requested).toEqual(["pi-extension:plan-mode"]);
		expect(result.plan.resolved).toEqual(["pi-extension:plan-mode", "pi-skill:foreman-plan"]);
		expect(await readFile(join(home, ".pi/agent/skills/foreman-plan/SKILL.md"), "utf8")).toContain(
			"foreman-plan",
		);
	});

	it("T1 reports drift, removes selectively, and reinstalls", async () => {
		const { home } = await fixtureHome();
		await install(home, ["--component", "skill:foreman-plan"]);
		await writeFile(join(home, ".agents/skills/foreman-plan/SKILL.md"), "local drift\n");
		let listed = jsonOutput((await runAgents(home, ["list", "--json"])).stdout);
		expect(listed.components.find(({ id }: any) => id === "skill:foreman-plan").status).toBe(
			"drifted",
		);

		const removed = await runAgents(home, [
			"remove",
			"--component",
			"skill:foreman-plan",
			"--yes",
			"--json",
		]);
		expect(removed.code).toBe(0);
		listed = jsonOutput((await runAgents(home, ["list", "--json"])).stdout);
		expect(listed.components.find(({ id }: any) => id === "skill:foreman-plan").status).toBe(
			"available",
		);
		await install(home, ["--component", "skill:foreman-plan"]);
		listed = jsonOutput((await runAgents(home, ["list", "--json"])).stdout);
		expect(listed.components.find(({ id }: any) => id === "skill:foreman-plan")).toMatchObject({
			status: "installed",
			managed: true,
		});
	});

	it("T2 rolls an injected mid-transaction failure back byte-for-byte", async () => {
		const { home } = await fixtureHome();
		await mkdir(home, { recursive: true });
		await writeFile(join(home, "unrelated"), "preserve\n");
		const before = await inventory(home);
		const services = createAgentsUiServices({
			applyPlan: (context, plan) =>
				applyPlan(
					{
						...context,
						operationId: () => "e2e-injected",
						failureInjection: { phase: "during-commit" },
					},
					plan as OperationPlan,
				),
		});
		const result = await runAgents(
			home,
			["install", "--component", "skill:foreman-plan", "--yes"],
			services,
		);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ERROR [transaction-failed]");
		expect(await inventory(home)).toEqual(before);
	});

	it("T4 migrates the pinned legacy shape without duplicate loading", async () => {
		const { home } = await fixtureHome();
		const legacyResources = [
			["pi/extensions/question.ts", ".pi/agent/extensions/question.ts"],
			["pi/prompts/orchestrate.md", ".pi/agent/prompts/orchestrate.md"],
			["pi/themes/foreman.json", ".pi/agent/themes/claude-code.json"],
		] as const;
		for (const [source, destination] of legacyResources) {
			const path = join(home, destination);
			await mkdir(dirname(path), { recursive: true });
			await cp(join(sourceRoot, source), path);
		}
		await writeFile(
			join(home, ".pi/agent/settings.json"),
			JSON.stringify({ packages: ["./packages/pi-mcp-adapter", "npm:other@1"] }),
		);
		await mkdir(join(home, ".agents/skills/find-skills"), { recursive: true });
		await writeFile(join(home, ".agents/skills/find-skills/SKILL.md"), "unmanaged\n");

		const before = jsonOutput((await runAgents(home, ["list", "--json"])).stdout);
		expect(before.components.find(({ id }: any) => id === "pi-extension:question")).toMatchObject({
			status: "installed",
			managed: false,
		});
		await install(home);
		for (const destination of legacyResources.map(([, path]) => path)) {
			await expect(readFile(join(home, destination))).rejects.toMatchObject({ code: "ENOENT" });
		}
		const settings = JSON.parse(await readFile(join(home, ".pi/agent/settings.json"), "utf8"));
		expect(settings.packages).toContain("npm:other@1");
		expect(settings.packages).toContain("./packages/pi-mcp-adapter");
		expect(settings.packages).not.toContain("npm:pi-mcp-adapter@2.15.0");
		const after = jsonOutput((await runAgents(home, ["list", "--json"])).stdout);
		expectDefaultInstall(after);
		expect(after.unmanagedSkills.map(({ name }: any) => name)).toContain("find-skills");
		expect(await readFile(join(home, ".agents/skills/find-skills/SKILL.md"), "utf8")).toBe(
			"unmanaged\n",
		);
	});

	it("T4 prunes retired teams artifacts and receipt entries on upgrade", async () => {
		const { home } = await fixtureHome();
		const teamsFile = join(home, ".pi/agent/teams/product.json");
		const teamExtension = join(home, ".pi/agent/extensions/team/index.ts");
		for (const path of [teamsFile, teamExtension]) {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, "retired\n");
		}
		await writeFile(
			join(home, ".pi/agent/settings.json"),
			JSON.stringify({
				packages: [
					{
						source: sourceRoot,
						extensions: ["+pi/extensions/subagent/index.ts", "+pi/extensions/team/index.ts"],
						skills: [],
						prompts: [],
						themes: [],
					},
				],
			}),
		);
		const receiptPath = join(home, ".agents/anjulgarg-agents.json");
		await mkdir(dirname(receiptPath), { recursive: true });
		await writeFile(
			receiptPath,
			JSON.stringify({
				schemaVersion: 1,
				source: { kind: "local", root: sourceRoot, revision: null },
				components: {
					"pi-extension:team": {
						installedAt: "2026-01-01T00:00:00Z",
						sourceDigest: "x",
						outputs: [],
					},
					"pi-team:product": {
						installedAt: "2026-01-01T00:00:00Z",
						sourceDigest: "y",
						outputs: [],
					},
				},
			}),
		);

		const before = jsonOutput((await runAgents(home, ["list", "--json"])).stdout);
		expect(before.warnings.join(" ")).not.toContain("receipt");

		await install(home, ["--component", "pi-extension:subagent"]);
		for (const path of [teamsFile, teamExtension]) {
			await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
		}
		const settings = JSON.parse(await readFile(join(home, ".pi/agent/settings.json"), "utf8"));
		const local = settings.packages.find(
			(entry: any) => typeof entry === "object" && entry.source === sourceRoot,
		);
		expect(local.extensions).not.toContain("+pi/extensions/team/index.ts");
		const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
		expect(Object.keys(receipt.components)).toEqual(["pi-extension:subagent"]);
	});

	it("T4 prunes the renamed claude-code-ui extension on upgrade", async () => {
		const { home } = await fixtureHome();
		const legacyExtension = join(home, ".pi/agent/extensions/claude-code-ui.ts");
		await mkdir(dirname(legacyExtension), { recursive: true });
		await cp(join(sourceRoot, "pi/extensions/foreman-theme.ts"), legacyExtension);
		await writeFile(
			join(home, ".pi/agent/settings.json"),
			JSON.stringify({
				packages: [
					{
						source: sourceRoot,
						extensions: ["+pi/extensions/claude-code-ui.ts"],
						skills: [],
						prompts: [],
						themes: [],
					},
				],
			}),
		);
		const receiptPath = join(home, ".agents/anjulgarg-agents.json");
		await mkdir(dirname(receiptPath), { recursive: true });
		await writeFile(
			receiptPath,
			JSON.stringify({
				schemaVersion: 1,
				source: { kind: "local", root: sourceRoot, revision: null },
				components: {
					"pi-extension:claude-code-ui": {
						installedAt: "2026-01-01T00:00:00Z",
						sourceDigest: "x",
						outputs: [],
					},
				},
			}),
		);

		const before = jsonOutput((await runAgents(home, ["list", "--json"])).stdout);
		expect(
			before.components
				.find(({ id }: any) => id === "pi-extension:foreman-theme")
				.outputs.some(
					({ strategy, state, path }: any) =>
						strategy === "legacy-copy" &&
						state === "legacy" &&
						path.endsWith(".pi/agent/extensions/claude-code-ui.ts"),
				),
		).toBe(true);

		await install(home, ["--component", "pi-extension:foreman-theme"]);
		await expect(readFile(legacyExtension)).rejects.toMatchObject({ code: "ENOENT" });
		const settings = JSON.parse(await readFile(join(home, ".pi/agent/settings.json"), "utf8"));
		const local = settings.packages.find(
			(entry: any) => typeof entry === "object" && entry.source === sourceRoot,
		);
		expect(local.extensions).toEqual(["+pi/extensions/foreman-theme.ts"]);
		const receiptIds = Object.keys(
			JSON.parse(await readFile(receiptPath, "utf8")).components,
		) as string[];
		expect(receiptIds).toEqual(["pi-extension:foreman-theme"]);
	});

	it("T6 restores a disposable migration backup to exact pre-migration bytes", async () => {
		const { root, home } = await fixtureHome();
		const legacy = join(home, ".pi/agent/extensions/question.ts");
		await mkdir(dirname(legacy), { recursive: true });
		await cp(join(sourceRoot, "pi/extensions/question.ts"), legacy);
		await writeFile(join(home, "local-only"), "keep\n");
		const before = await inventory(home);
		const backup = join(root, "pre-migration-backup");
		await cp(home, backup, { recursive: true });

		await install(home, ["--component", "pi-extension:question"]);
		await rm(home, { recursive: true });
		await cp(backup, home, { recursive: true });
		expect(await inventory(home)).toEqual(before);
	});
});
