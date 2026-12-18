import { lstat, open, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { AgentsError } from "./contracts.ts";

export const OPERATION_LOCK_NAME = ".operation.lock";

export type OperationLockState =
	| { readonly state: "absent" }
	| {
			readonly state: "held";
			readonly pid: number;
			readonly startedAt: string;
			readonly alive: boolean;
	  }
	/** A lock without readable owner details, such as one written by an older version. */
	| { readonly state: "unknown" };

export interface OperationLockHandle {
	release(): Promise<void>;
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export async function readOperationLock(
	agentsDir: string,
	alive: (pid: number) => boolean = isProcessAlive,
): Promise<OperationLockState> {
	const path = join(agentsDir, OPERATION_LOCK_NAME);
	try {
		await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
		return { state: "unknown" };
	}
	try {
		const value = JSON.parse(await readFile(path, "utf8")) as unknown;
		if (
			typeof value === "object" &&
			value !== null &&
			Number.isSafeInteger((value as { pid?: unknown }).pid) &&
			(value as { pid: number }).pid > 0 &&
			typeof (value as { startedAt?: unknown }).startedAt === "string"
		) {
			const { pid, startedAt } = value as { pid: number; startedAt: string };
			return { state: "held", pid, startedAt, alive: alive(pid) };
		}
	} catch {
		/* Unreadable or not JSON. */
	}
	return { state: "unknown" };
}

async function hasIncompleteTransactions(agentsDir: string): Promise<boolean> {
	try {
		const entries = await readdir(join(agentsDir, ".transactions"), { withFileTypes: true });
		return entries.some((entry) => entry.isDirectory());
	} catch {
		return false;
	}
}

/**
 * Take the per-home operation lock. A lock left by a process that no longer exists is
 * cleared automatically, but only when no interrupted transaction needs recovery.
 */
export async function acquireOperationLock(
	agentsDir: string,
	alive: (pid: number) => boolean = isProcessAlive,
): Promise<OperationLockHandle> {
	const lockPath = join(agentsDir, OPERATION_LOCK_NAME);
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const handle = await open(lockPath, "wx", 0o600);
			try {
				await handle.writeFile(
					JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
				);
			} catch (error) {
				await handle.close().catch(() => undefined);
				await rm(lockPath, { force: true }).catch(() => undefined);
				throw error;
			}
			return {
				async release() {
					await handle.close().catch(() => undefined);
					await rm(lockPath, { force: true }).catch(() => undefined);
				},
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const lock = await readOperationLock(agentsDir, alive);
			if (lock.state === "held" && !lock.alive && attempt === 0) {
				if (await hasIncompleteTransactions(agentsDir)) {
					throw new AgentsError(
						"operation-in-progress",
						`An interrupted agents operation (process ${lock.pid}) left a transaction that needs recovery.`,
						join(agentsDir, ".transactions"),
						{ cause: error },
					);
				}
				await rm(lockPath, { force: true });
				continue;
			}
			throw new AgentsError(
				"operation-in-progress",
				lock.state === "held"
					? `Another agents operation is in progress (process ${lock.pid}, started ${lock.startedAt}).`
					: `Another agents operation is in progress. If none is running, delete ${lockPath}.`,
				undefined,
				{ cause: error },
			);
		}
	}
	throw new AgentsError("operation-in-progress", "Another agents operation is in progress.");
}
