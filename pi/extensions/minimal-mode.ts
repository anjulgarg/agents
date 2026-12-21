/** Quiet main transcript with compact renderers available for detailed views. */

import { requestedSummary, summaryParams } from "./lib/output-summary.ts";
import { stringEnum } from "./lib/string-enum.ts";
import { ToolHistory } from "./lib/tool-history.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
	InteractiveMode,
} from "@earendil-works/pi-coding-agent";
import { INLINE_ACTIVITY_EVENT, isQuietTool, type InlineActivity } from "./lib/live-actions.ts";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Type } from "typebox";
import {
	DEFAULT_SUMMARY_LIMIT,
	GREP_OUTPUT_MODES,
	resolveRipgrepPath,
	runGrepSummary,
} from "./lib/grep-summary.ts";
import {
	createMinimalToolPresentations,
	quietToolRenderers,
	type MinimalToolPresentationBundle,
} from "./lib/minimal-tool-presentation.ts";
import { bindSoftGroupTracker } from "./lib/tui/index.ts";

export { MinimalCommand, compactCommandLines } from "./lib/minimal-tool-presentation.ts";

// Cache for built-in tools by cwd
const toolCache = new Map<string, ReturnType<typeof createBuiltInTools>>();

function createBuiltInTools(cwd: string) {
	return {
		read: createReadTool(cwd),
		bash: createBashTool(cwd),
		edit: createEditTool(cwd),
		write: createWriteTool(cwd),
		find: createFindTool(cwd),
		grep: createGrepTool(cwd),
		ls: createLsTool(cwd),
	};
}

function getBuiltInTools(cwd: string) {
	let tools = toolCache.get(cwd);
	if (!tools) {
		tools = createBuiltInTools(cwd);
		toolCache.set(cwd, tools);
	}
	return tools;
}

/**
 * Built-in grep parameters plus outputMode.
 *
 * Mirrors the upstream schema so content searches keep delegating unchanged;
 * the minimal-mode test guards against upstream adding parameters.
 */
export const GrepParams = Type.Object({
	pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(
		Type.String({ description: "Directory or file to search (default: current directory)" }),
	),
	glob: Type.Optional(
		Type.String({ description: "Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'" }),
	),
	ignoreCase: Type.Optional(
		Type.Boolean({ description: "Case-insensitive search (default: false)" }),
	),
	literal: Type.Optional(
		Type.Boolean({
			description: "Treat pattern as literal string instead of regex (default: false)",
		}),
	),
	context: Type.Optional(
		Type.Number({
			description:
				"Number of lines to show before and after each match (default: 0). Content mode only",
		}),
	),
	limit: Type.Optional(
		Type.Number({
			description: "Maximum matches to return, or maximum files in summary modes (default: 100)",
		}),
	),
	outputMode: Type.Optional(
		stringEnum(GREP_OUTPUT_MODES, {
			description:
				"content returns matching lines (default), files_with_matches returns matching file paths, " +
				"count returns per-file match totals. Prefer the summary modes for broad patterns",
			default: "content",
		}),
	),
});

/**
 * Pi downloads ripgrep on demand from inside its built-in grep, and that
 * downloader is not exported, so a single warm-up search installs the binary
 * that summary modes then run directly.
 */
async function ensureRipgrep(warmUp: () => Promise<unknown>): Promise<string> {
	const existing = resolveRipgrepPath();
	if (existing) return existing;
	await warmUp();
	const installed = resolveRipgrepPath();
	if (!installed) {
		throw new Error("ripgrep (rg) is not available and could not be downloaded");
	}
	return installed;
}

// Pi 1.10 appends a spacer and a status row even through ui.setToolsExpanded.
// There is no public silent toggle. Filter just those two notices for this UI,
// leaving Pi in charge of keybindings, expansion, dialogs and redraws.
interface StatusHost {
	showStatus(message: string): void;
	session?: { extensionRunner?: { getUIContext?(): unknown } };
	ui?: { requestRender?(): void };
}

function quietExpansionStatus(ui: unknown): (() => void) | undefined {
	const host = InteractiveMode.prototype as unknown as StatusHost;
	const original = host.showStatus;
	if (
		typeof original !== "function" ||
		!Object.getOwnPropertyDescriptor(host, "showStatus")?.writable
	)
		return;
	function filtered(this: StatusHost, message: string) {
		if (
			(message === "Tool output: collapsed" || message === "Tool output: expanded") &&
			this.session?.extensionRunner?.getUIContext?.() === ui &&
			this.ui?.requestRender
		) {
			this.ui.requestRender();
			return;
		}
		original.call(this, message);
	}
	host.showStatus = filtered;
	return () => {
		if (host.showStatus === filtered) host.showStatus = original;
	};
}

export default function (pi: ExtensionAPI) {
	const bashDurations = new Map<string, number>();
	const presentation: MinimalToolPresentationBundle = createMinimalToolPresentations();
	bindSoftGroupTracker(pi as any, presentation.tracker, ["read", "find", "grep", "ls", "edit"]);
	let activity: InlineActivity | undefined;
	let history = new ToolHistory();
	function restore(ctx: ExtensionContext) {
		history = new ToolHistory();
		if (ctx.mode !== "tui") return;
		for (const message of ctx.sessionManager?.buildSessionProjection?.().messages ?? [])
			history.observe(message);
		history.finish();
	}
	pi.on("session_tree", (_, ctx) => restore(ctx));
	pi.on("session_compact", (_, ctx) => restore(ctx));
	pi.on("message_end", ({ message }, ctx) => {
		if (ctx.mode === "tui") history.observe(message);
	});
	pi.on("message_update", ({ assistantMessageEvent }) => {
		if (assistantMessageEvent.type === "text_delta" && assistantMessageEvent.delta.trim())
			history.finish();
	});
	pi.on("agent_settled", () => history.finish());
	let unsubscribe: (() => void) | undefined;
	let restoreStatus: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		presentation.reset();
		restore(ctx);
		unsubscribe?.();
		restoreStatus?.();
		activity = undefined;
		if (ctx.mode !== "tui") return;
		ctx.ui.setHiddenThinkingLabel("");
		restoreStatus = quietExpansionStatus(ctx.ui);
		unsubscribe = pi.events.on(INLINE_ACTIVITY_EVENT, (view) => {
			activity = view as InlineActivity | undefined;
		});
	});

	// Wrap display only. Expanded output and independent viewers keep the original renderers.
	pi.registerToolRenderer((name, next) => {
		if (!isQuietTool(name)) return next();
		return quietToolRenderers(name, next(), (id, theme, pad, key) => ({
			// The host may mount this call before the extension gets its first delta.
			render: (width) =>
				activity && activity.toolCallId === id
					? activity.render(width, theme)
					: history.render(id, width, theme, pad, key),
			invalidate() {},
		}));
	});

	pi.on("tool_result", (event) => {
		if (event.toolName !== "bash") return;
		const durationMs = bashDurations.get(event.toolCallId);
		if (durationMs === undefined) return;
		bashDurations.delete(event.toolCallId);
		const details = event.details && typeof event.details === "object" ? event.details : {};
		return { details: { ...details, durationMs } };
	});

	pi.on("session_shutdown", () => {
		unsubscribe?.();
		restoreStatus?.();
		activity = undefined;
		history = new ToolHistory();
		bashDurations.clear();
	});

	// =========================================================================
	// Read Tool
	// =========================================================================
	pi.registerTool({
		name: "read",
		label: "read",
		renderShell: "self",
		description:
			"Read the contents of a file. Supports text files and images (jpg, png, gif, webp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files.",
		parameters: getBuiltInTools(process.cwd()).read.parameters,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tools = getBuiltInTools(ctx.cwd);
			return tools.read.execute(toolCallId, params, signal, onUpdate);
		},

		renderCall: (args, theme, context) =>
			presentation.presentations.read.renderCall(args, theme, context),

		renderResult: (result, options, theme, context) =>
			presentation.presentations.read.renderResult(result, options, theme, context),
	});

	// =========================================================================
	// Bash Tool
	// =========================================================================
	pi.registerTool({
		name: "bash",
		label: "bash",
		renderShell: "self",
		description:
			"Execute a bash command in the current working directory. Always send label first, describing the purpose, then command. Prefer issuing independent checks as separate tool calls in the same response. Wait for prerequisites and approvals. Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first).",
		parameters: Type.Object({
			label: Type.Optional(
				Type.String({
					description:
						"Send before command. Strongly prefer 2–4 words, ideally within 30 characters, e.g. Running login tests.",
				}),
			),
			...summaryParams,
			...getBuiltInTools(process.cwd()).bash.parameters.properties,
		}),

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tools = getBuiltInTools(ctx.cwd);
			const startedAt = performance.now();
			const { label: _label, summarize: _summarize, summaryFocus: _focus, ...input } = params;
			const summarize = requestedSummary(pi, ctx, "bash", params, signal);
			const result = await tools.bash.execute(toolCallId, input, signal, onUpdate).finally(() => {
				bashDurations.set(toolCallId, Math.max(0, performance.now() - startedAt));
			});
			const original = result.content[0];
			const metadata = result.structuredContent as { exit_code?: number } | undefined;
			const durationMs = bashDurations.get(toolCallId)!;
			if (!summarize || original?.type !== "text" || typeof metadata?.exit_code !== "number")
				return result;
			const truncated = Boolean(result.details?.truncation?.truncated);
			const summary = await summarize({
				output: original.text,
				exitCode: metadata.exit_code,
				durationMs,
				truncated,
			});
			if (!summary) return result;
			const header = `Exit: ${metadata.exit_code} · ${Math.round(durationMs)}ms · Summary (${summary.savings}${truncated ? ", truncated input" : ""})`;
			return {
				...result,
				structuredContent: undefined,
				content: [{ type: "text" as const, text: `${header}\n${summary.text}` }],
				details: {
					...result.details,
					originalOutput: original.text,
					summarySavings: summary.savings,
				},
			};
		},

		renderCall: (args, theme, context) =>
			presentation.presentations.bash.renderCall(args, theme, context),

		renderResult: (result, options, theme, context) =>
			presentation.presentations.bash.renderResult(result, options, theme, context),
	});

	// =========================================================================
	// Write Tool
	// =========================================================================
	pi.registerTool({
		name: "write",
		label: "write",
		renderShell: "self",
		description:
			"Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
		parameters: getBuiltInTools(process.cwd()).write.parameters,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tools = getBuiltInTools(ctx.cwd);
			return tools.write.execute(toolCallId, params, signal, onUpdate);
		},

		renderCall: (args, theme, context) =>
			presentation.presentations.write.renderCall(args, theme, context),

		renderResult: (result, options, theme, context) =>
			presentation.presentations.write.renderResult(result, options, theme, context),
	});

	// =========================================================================
	// Edit Tool
	// =========================================================================
	pi.registerTool({
		name: "edit",
		label: "edit",
		renderShell: "self",
		description:
			"Edit a file by replacing exact text. The oldText must match exactly (including whitespace). Use this for precise, surgical edits.",
		parameters: getBuiltInTools(process.cwd()).edit.parameters,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tools = getBuiltInTools(ctx.cwd);
			return tools.edit.execute(toolCallId, params, signal, onUpdate);
		},

		renderCall: (args, theme, context) =>
			presentation.presentations.edit.renderCall(args, theme, context),

		renderResult: (result, options, theme, context) =>
			presentation.presentations.edit.renderResult(result, options, theme, context),
	});

	// =========================================================================
	// Find Tool
	// =========================================================================
	pi.registerTool({
		name: "find",
		label: "find",
		renderShell: "self",
		description:
			"Find files by name pattern (glob). Searches recursively from the specified path. Output limited to 200 results.",
		parameters: getBuiltInTools(process.cwd()).find.parameters,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tools = getBuiltInTools(ctx.cwd);
			return tools.find.execute(toolCallId, params, signal, onUpdate);
		},

		renderCall: (args, theme, context) =>
			presentation.presentations.find.renderCall(args, theme, context),

		renderResult: (result, options, theme, context) =>
			presentation.presentations.find.renderResult(result, options, theme, context),
	});

	// =========================================================================
	// Grep Tool
	// =========================================================================
	pi.registerTool({
		name: "grep",
		label: "grep",
		renderShell: "self",
		description:
			"Search file contents by regex pattern. Uses ripgrep for fast searching. Output limited to 100 matches. " +
			"Use outputMode=files_with_matches or count to survey a broad pattern before reading lines.",
		parameters: GrepParams,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const { outputMode = "content", ...builtInParams } = params;
			const tools = getBuiltInTools(ctx.cwd);
			if (outputMode === "content") {
				return tools.grep.execute(toolCallId, builtInParams, signal, onUpdate);
			}

			const searchPath = resolve(ctx.cwd, builtInParams.path || ".");
			let isDirectory: boolean;
			try {
				isDirectory = (await stat(searchPath)).isDirectory();
			} catch {
				throw new Error(`Path not found: ${searchPath}`);
			}
			const rgPath = await ensureRipgrep(() =>
				tools.grep.execute(toolCallId, { ...builtInParams, limit: 1 }, signal, onUpdate),
			);
			const summary = await runGrepSummary(
				rgPath,
				{
					mode: outputMode,
					pattern: builtInParams.pattern,
					searchPath,
					glob: builtInParams.glob,
					ignoreCase: builtInParams.ignoreCase,
					literal: builtInParams.literal,
				},
				{ isDirectory, limit: builtInParams.limit ?? DEFAULT_SUMMARY_LIMIT, signal },
			);
			return { ...summary, details: summary.details ?? {} };
		},

		renderCall: (args, theme, context) =>
			presentation.presentations.grep.renderCall(args, theme, context),

		renderResult: (result, options, theme, context) =>
			presentation.presentations.grep.renderResult(result, options, theme, context),
	});

	// =========================================================================
	// Ls Tool
	// =========================================================================
	pi.registerTool({
		name: "ls",
		label: "ls",
		renderShell: "self",
		description:
			"List directory contents with file sizes. Shows files and directories with their sizes. Output limited to 500 entries.",
		parameters: getBuiltInTools(process.cwd()).ls.parameters,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tools = getBuiltInTools(ctx.cwd);
			return tools.ls.execute(toolCallId, params, signal, onUpdate);
		},

		renderCall: (args, theme, context) =>
			presentation.presentations.ls.renderCall(args, theme, context),

		renderResult: (result, options, theme, context) =>
			presentation.presentations.ls.renderResult(result, options, theme, context),
	});
}
