/**
 * Pure utility functions for plan mode.
 * Extracted for testability.
 */

// Match a single, simple invocation. Reject shell syntax before looking at the
// executable, and accept only known options for programs with write actions.
const inspectionCommands = new Set([
	"pwd",
	"ls",
	"cat",
	"head",
	"tail",
	"wc",
	"grep",
	"uname",
	"whoami",
]);
const gitFlags: Record<string, RegExp> = {
	status: /^(?:--short|--branch|--porcelain|-[sb]+)$/,
	diff: /^(?:--stat|--cached|--staged|--name-only|--name-status|--numstat|--check|-U\d+)$/,
	log: /^(?:--oneline|--stat|--graph|--decorate|--all|--max-count=\d+|-\d+)$/,
	show: /^(?:--stat|--name-only|--oneline|HEAD|[0-9a-f]{7,40})$/,
	branch: /^(?:--show-current|--list|--all|-[arv]+)$/,
	"ls-files": /^(?:--cached|--modified|--others|--exclude-standard|--stage)$/,
};

export function isSafeCommand(command: string): boolean {
	if (/[^a-zA-Z0-9_./:=+@ \t-]/.test(command)) return false;
	const [program, ...args] = command.trim().split(/[ \t]+/);
	if (inspectionCommands.has(program)) return true;
	if (program === "rg") {
		return args.every(
			(arg) =>
				!arg.startsWith("-") ||
				/^(?:-[inFlwH]+|--files|--hidden|--files-with-matches|--)$/.test(arg),
		);
	}
	if (program !== "git") return false;
	const [subcommand, ...options] = args;
	if (!Object.hasOwn(gitFlags, subcommand)) return false;
	return options.every((option) => gitFlags[subcommand].test(option));
}

const inspectionTools = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"question",
	"tool_search",
	"codex_web_search",
	"ollama_web_search",
	"ollama_web_fetch",
	"job_status",
	"job_result",
	"subagent_status",
	"subagent_result",
	"subagent_sessions",
]);
const lspQueries = new Set([
	"status",
	"definition",
	"references",
	"hover",
	"diagnostics",
	"document_symbols",
	"workspace_symbols",
]);

/** Discovery doesn't grant execution. Check even newly loaded and stale calls. */
export function isPlanToolAllowed(name: string, input: Record<string, unknown>): boolean {
	switch (name) {
		case "bash":
			return typeof input?.command === "string" && isSafeCommand(input.command);
		case "lsp":
			return typeof input?.action === "string" && lspQueries.has(input.action);
		case "checkpoint":
		case "todo":
			return input?.action === "list";
		default:
			return inspectionTools.has(name);
	}
}

export interface PlanItem {
	step: number;
	text: string;
	completed: boolean;
}

export function cleanStepText(text: string): string {
	let cleaned = text
		.replace(/\*{1,2}([^*]+)\*{1,2}/g, "$1") // Remove bold/italic
		.replace(/`([^`]+)`/g, "$1") // Remove code
		.replace(
			/^(Use|Run|Execute|Create|Write|Read|Check|Verify|Update|Modify|Add|Remove|Delete|Install)\s+(the\s+)?/i,
			"",
		)
		.replace(/\s+/g, " ")
		.trim();

	if (cleaned.length > 0) {
		cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
	}
	if (cleaned.length > 50) {
		cleaned = `${cleaned.slice(0, 47)}...`;
	}
	return cleaned;
}

export function extractPlanItems(message: string): PlanItem[] {
	const items: PlanItem[] = [];
	const headerMatch = message.match(/\*{0,2}Plan:\*{0,2}\s*\n/i);
	if (!headerMatch) return items;

	const planSection = message.slice(message.indexOf(headerMatch[0]) + headerMatch[0].length);
	const numberedPattern = /^\s*(\d+)[.)]\s+\*{0,2}([^*\n]+)/gm;

	for (const match of planSection.matchAll(numberedPattern)) {
		const text = match[2]
			.trim()
			.replace(/\*{1,2}$/, "")
			.trim();
		if (
			text.length > 5 &&
			!text.startsWith("`") &&
			!text.startsWith("/") &&
			!text.startsWith("-")
		) {
			const cleaned = cleanStepText(text);
			if (cleaned.length > 3) {
				items.push({ step: items.length + 1, text: cleaned, completed: false });
			}
		}
	}
	return items;
}
