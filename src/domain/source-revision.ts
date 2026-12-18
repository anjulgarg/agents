import { execFile } from "node:child_process";

const GIT_TIMEOUT_MS = 10_000;

function git(root: string, args: readonly string[]): Promise<{ code: number; stdout: string }> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["-C", root, ...args],
			{ timeout: GIT_TIMEOUT_MS, encoding: "utf8", windowsHide: true },
			(error, stdout) => {
				if (!error) return resolve({ code: 0, stdout });
				const code = (error as { code?: unknown }).code;
				resolve({ code: typeof code === "number" ? code : -1, stdout: stdout ?? "" });
			},
		);
	});
}

/** The checked-out commit of the source repository, or null when it is not a Git checkout. */
export async function readSourceRevision(root: string): Promise<string | null> {
	const result = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
	const revision = result.stdout.trim();
	return result.code === 0 && /^[0-9a-f]{40,64}$/.test(revision) ? revision : null;
}

/**
 * Whether any of `paths` differs between `revision` and the current working tree.
 * Returns undefined when Git cannot answer (unknown revision, not a checkout).
 */
export async function sourceChangedSince(
	root: string,
	revision: string,
	paths: readonly string[],
): Promise<boolean | undefined> {
	if (!paths.length) return false;
	const result = await git(root, ["diff", "--quiet", revision, "--", ...paths]);
	if (result.code === 0) return false;
	if (result.code === 1) return true;
	return undefined;
}

export function shortRevision(revision: string | null | undefined): string {
	return revision ? revision.slice(0, 7) : "unknown";
}
