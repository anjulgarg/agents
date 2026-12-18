import { spawn } from "node:child_process";
import { readSourceRevision } from "../domain/source-revision.ts";

export interface CommandResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

/** Runs one external command in `cwd` and captures its output. */
export type CommandRunner = (
	command: string,
	args: readonly string[],
	cwd: string,
) => Promise<CommandResult>;

export interface SourceUpdate {
	readonly from: string;
	readonly to: string;
	readonly installedDependencies: boolean;
	readonly built: boolean;
}

export class UpdateError extends Error {
	readonly code = "update-failed";
	constructor(message: string) {
		super(message);
		this.name = "UpdateError";
	}
}

export const runCommand: CommandRunner = (command, args, cwd) =>
	new Promise((resolve) => {
		const child = spawn(command, [...args], {
			cwd,
			shell: process.platform === "win32",
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", (error) => resolve({ code: -1, stdout, stderr: stderr || error.message }));
		child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
	});

function failure(step: string, result: CommandResult): UpdateError {
	const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ");
	return new UpdateError(`${step} failed${detail ? `: ${detail}` : "."}`);
}

/**
 * Fast-forward the source checkout and rebuild it when it changed. Refuses a dirty checkout
 * so an update never mixes with uncommitted work.
 */
export async function updateSource(
	sourceRoot: string,
	run: CommandRunner = runCommand,
	revision: (root: string) => Promise<string | null> = readSourceRevision,
): Promise<SourceUpdate> {
	const from = await revision(sourceRoot);
	if (!from) throw new UpdateError(`${sourceRoot} is not a Git checkout, so it cannot be updated.`);
	const status = await run("git", ["status", "--porcelain", "--untracked-files=no"], sourceRoot);
	if (status.code !== 0) throw failure("git status", status);
	if (status.stdout.trim())
		throw new UpdateError(
			"The checkout has uncommitted changes. Commit or stash them, then run agents update again.",
		);
	const pull = await run("git", ["pull", "--ff-only"], sourceRoot);
	if (pull.code !== 0) throw failure("git pull --ff-only", pull);
	const to = (await revision(sourceRoot)) ?? from;
	if (to === from) return { from, to, installedDependencies: false, built: false };

	const manifests = await run(
		"git",
		["diff", "--quiet", from, to, "--", "package.json", "package-lock.json"],
		sourceRoot,
	);
	const dependenciesChanged = manifests.code !== 0;
	if (dependenciesChanged) {
		const install = await run("npm", ["ci"], sourceRoot);
		if (install.code !== 0) throw failure("npm ci", install);
	}
	const build = await run("npm", ["run", "build"], sourceRoot);
	if (build.code !== 0) throw failure("npm run build", build);
	return { from, to, installedDependencies: dependenciesChanged, built: true };
}
