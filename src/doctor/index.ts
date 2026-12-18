import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, readdir } from "node:fs/promises";
import { delimiter, extname, join, resolve } from "node:path";
import type { InspectionContext, SystemInspection } from "../domain/contracts.ts";
import { shortRevision } from "../domain/source-revision.ts";
import { readOperationLock } from "../install/lock.ts";
import { components, PI_MIN_VERSION } from "../registry/catalog.ts";
import { validateRegistry } from "../registry/registry.ts";
import { inspectSystem } from "../status/inspect.ts";

export type DoctorCheckStatus = "ok" | "warning" | "error";
export interface DoctorCheck {
	id: string;
	status: DoctorCheckStatus;
	message: string;
	details?: readonly string[];
	/** The exact next step, when the check is not ok. */
	remediation?: string;
}
export interface DoctorReport {
	healthy: boolean;
	checks: readonly DoctorCheck[];
	inspection: SystemInspection;
	durationMs: number;
}
export interface DoctorContext extends InspectionContext {
	nodeVersion?: string;
	piVersion?: string | null;
	path?: string;
	platform?: NodeJS.Platform;
	emit?: (event: {
		name: "agents.doctor";
		count: number;
		durationMs: number;
		errorCode?: string;
	}) => void;
}

function versionTuple(value: string): [number, number, number] | undefined {
	const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(value);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}
function atLeast(value: string, expected: [number, number, number]): boolean {
	const actual = versionTuple(value);
	if (!actual) return false;
	return (
		actual[0] > expected[0] ||
		(actual[0] === expected[0] &&
			(actual[1] > expected[1] || (actual[1] === expected[1] && actual[2] >= expected[2])))
	);
}
async function commandExists(command: string, context: DoctorContext): Promise<boolean> {
	const platform = context.platform ?? process.platform;
	const extensions =
		platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
	for (const directory of (context.path ?? process.env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)) {
		for (const extension of extensions) {
			const path = join(
				directory,
				platform === "win32" && !extname(command) ? command + extension.toLowerCase() : command,
			);
			try {
				await access(path, constants.X_OK);
				return true;
			} catch {
				/* continue */
			}
		}
	}
	return false;
}

/** Ask the installed `pi` for its version; null when it is missing or does not answer. */
export function detectPiVersion(context: Pick<DoctorContext, "path"> = {}): Promise<string | null> {
	return new Promise((resolveVersion) => {
		execFile(
			"pi",
			["--version"],
			{
				timeout: 10_000,
				encoding: "utf8",
				windowsHide: true,
				env: context.path ? { ...process.env, PATH: context.path } : process.env,
			},
			(error, stdout) => {
				const match = error ? undefined : /\d+\.\d+\.\d+/.exec(stdout);
				resolveVersion(match ? match[0] : null);
			},
		);
	});
}

function sourceChecks(inspection: SystemInspection, installed: boolean): DoctorCheck[] {
	const recorded = inspection.receipt.source;
	if (!installed || !recorded) return [];
	if (resolve(recorded.root) !== resolve(inspection.source.root))
		return [
			{
				id: "source:root",
				status: "warning",
				message: `Installed from ${recorded.root}, but this checkout is ${inspection.source.root}.`,
				remediation:
					"Run agents install from the checkout Pi should load, or run the agents CLI from the original checkout.",
			},
		];
	const current = inspection.source.revision;
	if (!recorded.revision || !current || recorded.revision === current)
		return [
			{ id: "source:revision", status: "ok", message: `Installed at ${shortRevision(current)}.` },
		];
	return [
		{
			id: "source:revision",
			status: "warning",
			message: `Installed at ${shortRevision(recorded.revision)}, but the checkout is at ${shortRevision(current)}. Pi already loads extensions from the checkout; skills and instructions are copies.`,
			remediation: "Run agents update.",
		},
	];
}

async function lockCheck(context: DoctorContext): Promise<DoctorCheck> {
	const agentsDir = join(resolve(context.home), ".agents");
	const lock = await readOperationLock(agentsDir);
	if (lock.state === "absent")
		return { id: "lock", status: "ok", message: "No agents operation is running." };
	if (lock.state === "held" && lock.alive)
		return {
			id: "lock",
			status: "warning",
			message: `An agents operation is running (process ${lock.pid}, started ${lock.startedAt}).`,
			remediation: "Wait for it to finish, then retry.",
		};
	return {
		id: "lock",
		status: "warning",
		message:
			lock.state === "held"
				? `A stale lock remains from process ${lock.pid}, which is no longer running.`
				: "An operation lock exists without owner details.",
		remediation:
			lock.state === "held"
				? "The next install or remove clears it automatically unless a transaction needs recovery."
				: `Make sure no agents command is running, then delete ${join(agentsDir, ".operation.lock")}.`,
	};
}

export async function runDoctor(context: DoctorContext): Promise<DoctorReport> {
	const started = Date.now();
	const checks: DoctorCheck[] = [];
	const nodeVersion = context.nodeVersion ?? process.version;
	checks.push({
		id: "runtime:node",
		status: atLeast(nodeVersion, [22, 19, 0]) ? "ok" : "error",
		message: `Node ${nodeVersion} ${atLeast(nodeVersion, [22, 19, 0]) ? "is supported" : "is unsupported"}.`,
	});
	const piVersion =
		context.piVersion === undefined ? await detectPiVersion(context) : context.piVersion;
	const piMinimum = versionTuple(PI_MIN_VERSION)!;
	if (piVersion === null)
		checks.push({
			id: "runtime:pi",
			status: "warning",
			message: "Pi was not found.",
			remediation: `Install Pi ${PI_MIN_VERSION} or newer, then run agents doctor again.`,
		});
	else {
		const supported = atLeast(piVersion, piMinimum);
		checks.push({
			id: "runtime:pi",
			status: supported ? "ok" : "error",
			message: `Pi ${piVersion} ${supported ? "is supported" : `is older than the required ${PI_MIN_VERSION}`}.`,
			...(supported ? {} : { remediation: `Upgrade Pi to ${PI_MIN_VERSION} or newer.` }),
		});
	}
	try {
		const info = await lstat(resolve(context.sourceRoot));
		if (!info.isDirectory() || info.isSymbolicLink()) throw new Error();
		await validateRegistry(components, resolve(context.sourceRoot));
		checks.push({ id: "source", status: "ok", message: "Local source and registry are valid." });
	} catch {
		checks.push({
			id: "source",
			status: "error",
			message: "Local source or registry is invalid.",
			remediation: "Run agents from an intact checkout of this repository.",
		});
	}
	const inspection = await inspectSystem(context);
	checks.push({
		id: "receipt",
		status:
			inspection.receipt.schemaState === "malformed" || inspection.receipt.schemaState === "future"
				? "error"
				: "ok",
		message: `Receipt state: ${inspection.receipt.schemaState}.`,
		...(inspection.receipt.schemaState === "malformed" ||
		inspection.receipt.schemaState === "future"
			? { remediation: `Inspect ${inspection.receipt.path}; restore it from backup or remove it.` }
			: {}),
	});
	const managed = inspection.components.filter((item) => item.managed);
	if (!managed.length)
		checks.push({
			id: "install",
			status: "warning",
			message: "Nothing is installed yet.",
			remediation: "Run agents install.",
		});
	checks.push(...sourceChecks(inspection, managed.length > 0));
	checks.push(await lockCheck(context));
	const unhealthy = inspection.components.filter(
		(item) => item.managed && item.status !== "installed",
	);
	checks.push({
		id: "components",
		status: unhealthy.length ? "error" : "ok",
		message: unhealthy.length
			? `${unhealthy.length} managed component(s) are drifted or incomplete.`
			: "Managed components are consistent.",
		details: unhealthy.map(({ id, reasons }) => `${id} (${reasons.join(" ")})`),
		...(unhealthy.length
			? {
					remediation: `Run agents install --yes --component ${unhealthy.map(({ id }) => id).join(" --component ")}`,
				}
			: {}),
	});
	const legacy = inspection.components.filter((item) =>
		item.outputs.some((output) => output.strategy === "legacy-copy"),
	);
	checks.push({
		id: "legacy",
		status: legacy.length ? "warning" : "ok",
		message: legacy.length
			? `${legacy.length} stale legacy duplicate(s) detected.`
			: "No stale legacy duplicates detected.",
		details: legacy.map(({ id }) => id),
		...(legacy.length ? { remediation: "Run agents install to remove the stale copies." } : {}),
	});
	const journalRoot = join(resolve(context.home), ".agents", ".transactions");
	let journals: string[] = [];
	try {
		journals = (await readdir(journalRoot, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
			.map((entry) => entry.name)
			.sort();
	} catch {
		/* absent or unreadable is reported only when visible */
	}
	checks.push({
		id: "transactions",
		status: journals.length ? "error" : "ok",
		message: journals.length
			? "An incomplete transaction requires manual recovery."
			: "No incomplete transactions detected.",
		details: journals,
		...(journals.length
			? { remediation: `Follow docs/migration-and-recovery.md to restore from ${journalRoot}.` }
			: {}),
	});
	// Other agents' CLIs matter only when their shared instructions are installed.
	const sharedInstructions = managed.some(({ id }) => id === "instructions:shared");
	const commands = [
		"npx",
		"typescript-language-server",
		...(sharedInstructions ? ["claude", "codex", "opencode"] : []),
	];
	for (const command of commands) {
		const exists = await commandExists(command, context);
		const required = command === "npx" || command === "typescript-language-server";
		checks.push({
			id: `command:${command}`,
			status: exists ? "ok" : required ? "error" : "warning",
			message: exists ? `${command} is available.` : `${command} is unavailable.`,
			...(exists ? {} : { remediation: `Install ${command} and make sure it is on PATH.` }),
		});
	}
	const durationMs = Date.now() - started;
	const healthy = !checks.some(({ status }) => status === "error");
	context.emit?.({
		name: "agents.doctor",
		count: checks.length,
		durationMs,
		...(healthy ? {} : { errorCode: "doctor-unhealthy" }),
	});
	return { healthy, checks, inspection, durationMs };
}
