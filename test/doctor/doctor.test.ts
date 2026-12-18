import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { runDoctor } from "../../src/doctor/index.ts";
import { applyPlan, planInstall } from "../../src/install/index.ts";
import { resolveProfile } from "../../src/registry/index.ts";
import {
	inspectSystem,
	LOCAL_EDIT_REASON,
	SOURCE_UPDATED_REASON,
} from "../../src/status/inspect.ts";

const temporary: string[] = [];
const sourceRoot = resolve(".");
afterEach(async () => {
	await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function fixture(): Promise<{ home: string; bin: string }> {
	const root = await mkdtemp(join(tmpdir(), "agents-doctor-"));
	temporary.push(root);
	const home = join(root, "home");
	const bin = join(root, "bin");
	await mkdir(home);
	await mkdir(bin);
	for (const command of [
		"pi",
		"npx",
		"typescript-language-server",
		"claude",
		"codex",
		"opencode",
	]) {
		const path = join(bin, command);
		await writeFile(path, "#!/bin/sh\nexit 0\n");
		await chmod(path, 0o755);
	}
	return { home, bin };
}

// T5: healthy, missing requirements, drift, package inconsistency, and read-only behavior.
it("reports healthy installs and performs no writes", async () => {
	const { home, bin } = await fixture();
	await applyPlan(
		{ home, sourceRoot },
		await planInstall({ home, sourceRoot, now: () => new Date(0) }, resolveProfile("default")),
	);
	const receipt = await readFile(join(home, ".agents/anjulgarg-agents.json"));
	const report = await runDoctor({
		home,
		sourceRoot,
		nodeVersion: "v22.19.0",
		piVersion: "1.10.0",
		path: bin,
	});
	expect(report.healthy).toBe(true);
	expect(report.checks.find(({ id }) => id === "components")?.status).toBe("ok");
	expect(await readFile(join(home, ".agents/anjulgarg-agents.json"))).toEqual(receipt);
});

it("reports unsupported runtimes, missing commands, drift, stale filters, and legacy copies", async () => {
	const { home } = await fixture();
	await applyPlan(
		{ home, sourceRoot },
		await planInstall({ home, sourceRoot }, ["skill:foreman-plan", "pi-extension:question"]),
	);
	await writeFile(join(home, ".agents/skills/foreman-plan/SKILL.md"), "drift");
	const settingsPath = join(home, ".pi/agent/settings.json");
	const settings = JSON.parse(await readFile(settingsPath, "utf8"));
	settings.packages[0].extensions = ["+pi/extensions/stale.ts"];
	await writeFile(settingsPath, JSON.stringify(settings));
	const legacy = join(home, ".pi/agent/extensions/question.ts");
	await mkdir(join(home, ".pi/agent/extensions"), { recursive: true });
	await writeFile(legacy, await readFile(join(sourceRoot, "pi/extensions/question.ts")));
	const report = await runDoctor({
		home,
		sourceRoot,
		nodeVersion: "v20.0.0",
		piVersion: null,
		path: "",
	});
	expect(report.healthy).toBe(false);
	expect(report.checks.find(({ id }) => id === "runtime:node")?.status).toBe("error");
	expect(report.checks.find(({ id }) => id === "command:typescript-language-server")?.status).toBe(
		"error",
	);
	expect(report.checks.find(({ id }) => id === "components")?.status).toBe("error");
	expect(report.checks.find(({ id }) => id === "legacy")?.status).toBe("warning");
});

it("guides a first install and rejects a Pi older than the stack requires", async () => {
	const { home, bin } = await fixture();
	const report = await runDoctor({ home, sourceRoot, piVersion: "1.9.1", path: bin });
	const pi = report.checks.find(({ id }) => id === "runtime:pi");
	expect(pi).toMatchObject({ status: "error", remediation: expect.stringContaining("1.10.0") });
	expect(report.checks.find(({ id }) => id === "install")).toMatchObject({
		status: "warning",
		remediation: "Run agents install.",
	});
	// Other agents' CLIs are only checked when their shared instructions are installed.
	expect(report.checks.some(({ id }) => id === "command:claude")).toBe(false);
});

it("points drifted components and stale locks at the exact command to run", async () => {
	const { home, bin } = await fixture();
	await applyPlan(
		{ home, sourceRoot },
		await planInstall({ home, sourceRoot }, ["skill:foreman-plan"]),
	);
	await writeFile(join(home, ".agents/skills/foreman-plan/SKILL.md"), "drift");
	const deadPid = spawnSync(process.execPath, ["-e", ""]).pid!;
	await writeFile(
		join(home, ".agents/.operation.lock"),
		JSON.stringify({ pid: deadPid, startedAt: "2026-01-01T00:00:00Z" }),
	);
	const report = await runDoctor({ home, sourceRoot, piVersion: "1.10.0", path: bin });
	expect(report.checks.find(({ id }) => id === "components")?.remediation).toBe(
		"Run agents install --yes --component skill:foreman-plan",
	);
	expect(report.checks.find(({ id }) => id === "lock")).toMatchObject({
		status: "warning",
		message: expect.stringContaining(`process ${deadPid}`),
	});
});

it("records the source commit and tells a source update apart from a local edit", async () => {
	const { home, bin } = await fixture();
	await applyPlan(
		{ home, sourceRoot },
		await planInstall({ home, sourceRoot }, ["skill:foreman-plan"]),
	);
	const receiptPath = join(home, ".agents/anjulgarg-agents.json");
	const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
	const head = execFileSync("git", ["-C", sourceRoot, "rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim();
	expect(receipt.source.revision).toBe(head);

	await writeFile(join(home, ".agents/skills/foreman-plan/SKILL.md"), "local edit");
	const edited = await inspectSystem({ home, sourceRoot });
	expect(edited.components.find(({ id }) => id === "skill:foreman-plan")?.reasons).toContain(
		LOCAL_EDIT_REASON,
	);

	// Pretend the install happened at the first commit, before the skill had its current form.
	const [root] = execFileSync("git", ["-C", sourceRoot, "rev-list", "--max-parents=0", "HEAD"], {
		encoding: "utf8",
	})
		.trim()
		.split("\n");
	receipt.source.revision = root;
	await writeFile(receiptPath, JSON.stringify(receipt));
	const outdated = await inspectSystem({ home, sourceRoot });
	expect(outdated.components.find(({ id }) => id === "skill:foreman-plan")?.reasons).toContain(
		SOURCE_UPDATED_REASON,
	);
	const report = await runDoctor({ home, sourceRoot, piVersion: "1.10.0", path: bin });
	expect(report.checks.find(({ id }) => id === "source:revision")).toMatchObject({
		status: "warning",
		remediation: "Run agents update.",
	});
});
