import { describe, expect, it } from "vitest";
import { parseCliArgs } from "../../src/cli/parse.ts";
import { runCli } from "../../src/cli/run.ts";
import { updateSource, type CommandRunner } from "../../src/cli/update.ts";
import { FakeServices, inspection } from "../ui/fakes.ts";

function output(isTTY = false) {
	const stdout: string[] = [];
	const stderr: string[] = [];
	return {
		stdout,
		stderr,
		io: {
			stdout: { columns: 100, isTTY, write: (value: string) => stdout.push(value) },
			stderr: { write: (value: string) => stderr.push(value) },
		},
	};
}

const installed = () =>
	new FakeServices(
		inspection({
			"skill:foreman-plan": { status: "installed", managed: true },
			"pi-extension:todo": { status: "drifted", managed: true },
		}),
	);

function fakeRunner(responses: Record<string, { code?: number; stdout?: string }>) {
	const calls: string[] = [];
	const run: CommandRunner = async (command, args) => {
		const key = `${command} ${args.join(" ")}`;
		calls.push(key);
		const match = Object.entries(responses).find(([prefix]) => key.startsWith(prefix))?.[1];
		return { code: match?.code ?? 0, stdout: match?.stdout ?? "", stderr: "" };
	};
	return { calls, run };
}

describe("agents update", () => {
	it("accepts --managed only for install and --yes for update", () => {
		expect(parseCliArgs(["install", "--managed", "--yes"]).managed).toBe(true);
		expect(parseCliArgs(["update", "--yes", "--json"]).command).toBe("update");
		expect(() => parseCliArgs(["remove", "--managed", "--yes"])).toThrow(/--managed/);
		expect(() => parseCliArgs(["update", "--json"])).toThrow(/--yes/);
	});

	it("reinstalls exactly the managed components with install --managed", async () => {
		const services = installed();
		const result = output();
		expect(
			await runCli(
				["install", "--managed", "--yes", "--json"],
				{ services, sourceRoot: "/source" },
				result.io,
			),
		).toBe(0);
		expect([...(services.plans[0]?.requested ?? [])].sort()).toEqual([
			"pi-extension:todo",
			"skill:foreman-plan",
		]);
	});

	it("updates the source, then reinstalls in a fresh process with the same flags", async () => {
		const relaunched: Array<readonly string[]> = [];
		const result = output();
		const code = await runCli(
			["update", "--yes", "--json", "--home", "/tmp/home"],
			{
				services: installed(),
				sourceRoot: "/source",
				updateSource: async () => ({
					from: "a".repeat(40),
					to: "b".repeat(40),
					installedDependencies: true,
					built: true,
				}),
				relaunch: async (args) => {
					relaunched.push(args);
					return { code: 0, stdout: JSON.stringify({ schemaVersion: 1, status: "success" }) };
				},
			},
			result.io,
		);
		expect(code).toBe(0);
		expect(relaunched).toEqual([
			["install", "--managed", "--yes", "--json", "--home", "/tmp/home"],
		]);
		expect(JSON.parse(result.stdout.join(""))).toMatchObject({
			status: "success",
			update: { from: "a".repeat(40), to: "b".repeat(40) },
			install: { status: "success" },
		});
	});

	it("refuses to update before anything is installed", async () => {
		const result = output();
		let updated = false;
		const code = await runCli(
			["update", "--yes"],
			{
				services: new FakeServices(),
				sourceRoot: "/source",
				updateSource: async () => {
					updated = true;
					throw new Error("unreachable");
				},
			},
			result.io,
		);
		expect(code).toBe(2);
		expect(updated).toBe(false);
		expect(result.stderr.join("")).toContain("Nothing is installed yet");
	});
});

describe("updateSource", () => {
	const revisions = (...values: string[]) => {
		let index = 0;
		return async () => values[Math.min(index++, values.length - 1)] ?? null;
	};

	it("refuses a checkout with uncommitted changes", async () => {
		const { calls, run } = fakeRunner({ "git status": { stdout: " M src/cli.ts\n" } });
		await expect(updateSource("/source", run, revisions("a".repeat(40)))).rejects.toThrow(
			/uncommitted changes/,
		);
		expect(calls.some((call) => call.startsWith("git pull"))).toBe(false);
	});

	it("skips the rebuild when the pull brings nothing new", async () => {
		const { calls, run } = fakeRunner({});
		const update = await updateSource("/source", run, revisions("a".repeat(40)));
		expect(update).toMatchObject({ built: false, installedDependencies: false });
		expect(calls).toEqual(["git status --porcelain --untracked-files=no", "git pull --ff-only"]);
	});

	it("reinstalls dependencies only when the manifests changed, then builds", async () => {
		const { calls, run } = fakeRunner({ "git diff --quiet": { code: 1 } });
		const update = await updateSource("/source", run, revisions("a".repeat(40), "b".repeat(40)));
		expect(update).toMatchObject({ built: true, installedDependencies: true });
		expect(calls.slice(-2)).toEqual(["npm ci", "npm run build"]);
	});

	it("reports a failed fast-forward", async () => {
		const { run } = fakeRunner({ "git pull": { code: 1 } });
		await expect(updateSource("/source", run, revisions("a".repeat(40)))).rejects.toMatchObject({
			code: "update-failed",
			message: expect.stringContaining("git pull --ff-only failed"),
		});
	});
});
