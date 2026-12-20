import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
	CustomEditor,
	getAgentDir,
	VERSION,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	type ReadonlyFooterDataProvider,
	type SessionEntry,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type EditorTheme,
	type TUI,
} from "@earendil-works/pi-tui";

import {
	codexQuotaFromUsage,
	codexUsageClient,
	resolveCodexCredentials,
	type CodexQuota,
} from "./lib/codex-usage.ts";
import { FAST_CREDIT_WARNING, priorityPayload, supportsCodexFast } from "./lib/codex-fast.ts";
import {
	PromptSuggestions,
	renderSuggestion,
	SUGGESTIONS_CHANGED,
} from "./lib/prompt-suggestions.ts";
import { registerNextPromptTool } from "./lib/next-prompt-tool.ts";
import { featureStore } from "./model-preference.ts";
import { JOB_STATUS_KEY } from "./jobs/contracts.ts";
import { getActivityList } from "./lib/active-activity.ts";
import {
	CHILD_ACCOUNT_STATUS,
	CHILD_MODEL_STATUS,
	codexAccountFingerprint,
	serveSharedQuota,
} from "./lib/foreman-quota.ts";
import { MODE_EVENT } from "./plan-mode/index.ts";
import {
	applyForemanEditorChrome,
	foremanStatusSegments,
	formatContextUsage,
	formatCwd,
	statusColor,
	wrapFooterSegments,
	type GitContext,
	type SessionUsageTotals,
} from "./lib/foreman-chrome.ts";
export {
	findEditorRuleIndex,
	formatCacheHitRate,
	formatEditorTopBorder,
	formatExtensionStatuses,
	formatGitBranch,
	formatModelStatus,
	formatSessionCost,
	splitContextRail,
	wrapFooterSegments,
	type GitContext,
	type SessionUsageTotals,
} from "./lib/foreman-chrome.ts";

/**
 * Cursor sits on `/command` plus at least one trailing space and no argument
 * text yet. That is the state Tab-complete leaves behind, and where Space/Tab
 * should open getArgumentCompletions instead of inserting another space or files.
 */
export function isEmptySlashArgumentContext(textBeforeCursor: string): boolean {
	return /^\/\S+\s+$/.test(textBeforeCursor.trimStart());
}

/** Fully typed slash command name with no trailing space yet. */
export function isBareSlashCommandContext(textBeforeCursor: string): boolean {
	return /^\/\S+$/.test(textBeforeCursor.trimStart());
}

/** Autocomplete prefix for a slash command name (not yet its arguments). */
export function isSlashCommandNamePrefix(prefix: string | undefined): boolean {
	return typeof prefix === "string" && prefix.startsWith("/") && !prefix.slice(1).includes(" ");
}

const FAST_MODE_PATH = join(getAgentDir(), "state", "fast-mode.json");
const CODEX_USAGE_POLL_INTERVAL_MS = 60_000;
const CODEX_USAGE_TIMEOUT_MS = 10_000;
const CONTEXT_USAGE_TTL_MS = 200;
const SESSION_USAGE_TTL_MS = 200;
const HERDR_SESSION_METADATA_SOURCE = "herdr:pi:session-name";

function syncHerdrSessionName(name: string | undefined, ctx: ExtensionContext): void {
	if (
		ctx.mode !== "tui" ||
		process.env.HERDR_ENV !== "1" ||
		!process.env.HERDR_PANE_ID ||
		!process.env.HERDR_TAB_ID
	) {
		return;
	}

	const normalized = name?.trim();
	const herdr = process.env.HERDR_BIN_PATH || "herdr";
	const paneArgs = [
		"pane",
		"report-metadata",
		process.env.HERDR_PANE_ID,
		"--source",
		HERDR_SESSION_METADATA_SOURCE,
		"--agent",
		"pi",
		"--applies-to-source",
		"herdr:pi",
		...(normalized ? ["--display-agent", normalized] : ["--clear-display-agent"]),
	];

	void execFile(herdr, paneArgs, { windowsHide: true }, () => undefined);
	if (normalized) {
		void execFile(
			herdr,
			["tab", "rename", process.env.HERDR_TAB_ID, normalized],
			{ windowsHide: true },
			() => undefined,
		);
	}
}

type ContextUsage = ReturnType<ExtensionContext["getContextUsage"]>;

interface ContextUsageMemo {
	ctx: ExtensionContext;
	model: ExtensionContext["model"];
	modelId: string | undefined;
	modelName: string | undefined;
	modelProvider: string | undefined;
	contextWindow: number | undefined;
	usage: ContextUsage;
	expiresAt: number;
}

let contextUsageMemo: ContextUsageMemo | undefined;

function getMemoizedContextUsage(ctx: ExtensionContext): ContextUsage {
	const model = ctx.model;
	const modelId = model?.id;
	const modelName = model?.name;
	const modelProvider = model?.provider;
	const contextWindow = model?.contextWindow;
	const now = Date.now();
	if (
		!contextUsageMemo ||
		contextUsageMemo.ctx !== ctx ||
		contextUsageMemo.model !== model ||
		contextUsageMemo.modelId !== modelId ||
		contextUsageMemo.modelName !== modelName ||
		contextUsageMemo.modelProvider !== modelProvider ||
		contextUsageMemo.contextWindow !== contextWindow ||
		now >= contextUsageMemo.expiresAt
	) {
		contextUsageMemo = {
			ctx,
			model,
			modelId,
			modelName,
			modelProvider,
			contextWindow,
			usage: ctx.getContextUsage(),
			expiresAt: now + CONTEXT_USAGE_TTL_MS,
		};
	}
	return contextUsageMemo.usage;
}

/**
 * The host resolves the session name by filtering every session entry and
 * scanning the copy in reverse, so a per-frame call is O(session). The title
 * only changes on rename or when the title extension names a new session, and
 * a sub-second refresh is imperceptible on the editor border.
 */
const SESSION_NAME_TTL_MS = 500;

let sessionNameMemo: { name: string | undefined; expiresAt: number } | undefined;

export function getMemoizedSessionName(read: () => string | undefined): string | undefined {
	const now = Date.now();
	if (!sessionNameMemo || now >= sessionNameMemo.expiresAt) {
		sessionNameMemo = { name: read(), expiresAt: now + SESSION_NAME_TTL_MS };
	}
	return sessionNameMemo.name;
}

/** Drop every per-frame memo whose input a lifecycle event can have changed. */
function invalidateFrameCaches(ctx: ExtensionContext): void {
	if (contextUsageMemo?.ctx === ctx) contextUsageMemo = undefined;
	if (sessionUsageMemo?.ctx === ctx) sessionUsageMemo = undefined;
	sessionNameMemo = undefined;
}

function usageOf(entry: SessionEntry) {
	if (entry.type === "message") {
		if (entry.message.role === "assistant") return entry.message.usage;
		if (entry.message.role === "toolResult") return entry.message.usage;
		return undefined;
	}
	if (entry.type === "branch_summary" || entry.type === "compaction") return entry.usage;
	return undefined;
}

/**
 * Sum every usage-bearing session entry, matching the host footer: assistant
 * messages, summarizing tool results, branch summaries, and compactions.
 */
export function computeSessionUsage(entries: readonly SessionEntry[]): SessionUsageTotals {
	const totals: SessionUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	for (const entry of entries) {
		const usage = usageOf(entry);
		if (!usage) continue;
		totals.input += usage.input ?? 0;
		totals.output += usage.output ?? 0;
		totals.cacheRead += usage.cacheRead ?? 0;
		totals.cacheWrite += usage.cacheWrite ?? 0;
		totals.cost += usage.cost?.total ?? 0;
		if (entry.type === "message" && entry.message.role === "assistant") {
			const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
			totals.latestCacheHitRate =
				promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : undefined;
		}
	}
	return totals;
}

interface SessionUsageMemo {
	ctx: ExtensionContext;
	totals: SessionUsageTotals;
	expiresAt: number;
}

let sessionUsageMemo: SessionUsageMemo | undefined;

/**
 * Totalling usage walks every session entry, so cache it briefly instead of
 * repeating the scan on each render frame.
 */
function getMemoizedSessionUsage(ctx: ExtensionContext): SessionUsageTotals {
	const now = Date.now();
	if (!sessionUsageMemo || sessionUsageMemo.ctx !== ctx || now >= sessionUsageMemo.expiresAt) {
		const entries = ctx.sessionManager?.getEntries() ?? [];
		sessionUsageMemo = {
			ctx,
			totals: computeSessionUsage(entries),
			expiresAt: now + SESSION_USAGE_TTL_MS,
		};
	}
	return sessionUsageMemo.totals;
}

export function contextRailPercent(ctx: ExtensionContext): number | undefined {
	const usage = getMemoizedContextUsage(ctx);
	const contextWindow = ctx.model?.contextWindow;
	if (!usage || usage.percent === null || !contextWindow) return undefined;
	return Math.min(100, Math.max(0, usage.percent));
}

export function readGitContext(cwd: string): GitContext {
	try {
		const branch =
			execFileSync("git", ["branch", "--show-current"], {
				cwd,
				encoding: "utf8",
				timeout: 2000,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim() || undefined;
		const [gitDir, commonDir] = execFileSync(
			"git",
			["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
			{
				cwd,
				encoding: "utf8",
				timeout: 2000,
				stdio: ["ignore", "pipe", "ignore"],
			},
		)
			.trim()
			.split(/\r?\n/);
		return {
			branch,
			isLinkedWorktree: Boolean(gitDir && commonDir && gitDir !== commonDir),
		};
	} catch {
		return { isLinkedWorktree: false };
	}
}

function formatContext(ctx: ExtensionContext): string | undefined {
	const usage = getMemoizedContextUsage(ctx);
	const contextWindow = ctx.model?.contextWindow;
	if (!usage || usage.tokens === null || usage.percent === null || !contextWindow) return undefined;
	return formatContextUsage(usage.tokens, contextWindow, usage.percent);
}

function isCodexModel(ctx: ExtensionContext): boolean {
	return ctx.model?.provider === "openai-codex";
}

function loadFastMode(): boolean {
	try {
		const state = JSON.parse(readFileSync(FAST_MODE_PATH, "utf8")) as { enabled?: unknown };
		return state.enabled === true;
	} catch {
		return false;
	}
}

function saveFastMode(enabled: boolean): void {
	mkdirSync(dirname(FAST_MODE_PATH), { recursive: true });
	const temporary = `${FAST_MODE_PATH}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify({ enabled }, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		renameSync(temporary, FAST_MODE_PATH);
	} finally {
		rmSync(temporary, { force: true });
	}
}

export function piLogo(theme: Theme): string[] {
	const accent = (text: string) => theme.fg("accent", text);
	const padding = " ";
	return [accent(`${padding}████████`), accent(`${padding}  ██  ██`), accent(`${padding}  ██  ██`)];
}

function createHeader(theme: Theme, ctx: ExtensionContext): Component {
	return {
		render(width: number): string[] {
			const logo = piLogo(theme);
			const model = ctx.model?.name ?? ctx.model?.id ?? "No model";
			const provider = ctx.model?.provider ?? "";
			const details = provider ? `${model} · ${provider}` : model;
			const rows = [
				`${logo[0]}  ${theme.bold("Pi Coding Agent")}  ${theme.fg("muted", `v${VERSION}`)}`,
				`${logo[1]}  ${theme.fg("muted", details)}`,
				`${logo[2]}  ${theme.fg("muted", formatCwd(ctx.cwd))}`,
			];
			return ["", ...rows.map((row) => truncateToWidth(row, Math.max(0, width), "")), ""];
		},
		invalidate() {},
	};
}

export class PiEditor extends CustomEditor {
	readonly suggestions: PromptSuggestions;
	constructor(
		tui: TUI,
		theme: EditorTheme,
		private readonly appKeybindings: KeybindingsManager,
		private readonly getSessionTitle: () => string | undefined,
		private readonly getContextRailPercent: () => number | undefined,
		ctx: ExtensionContext,
		createSuggestions = (draft: () => string | undefined) =>
			new PromptSuggestions(ctx, draft, () => tui.requestRender()),
	) {
		super(tui, theme, appKeybindings, { paddingX: 0 });
		this.suggestions = createSuggestions(() => {
			if (!this.focused || this.isShowingAutocomplete()) return;
			const { line, col } = this.getCursor();
			const text = this.getText();
			return line === 0 && col === text.length ? text : undefined;
		});
	}

	private textBeforeCursor(): string {
		const { line, col } = this.getCursor();
		return (this.getLines()[line] ?? "").slice(0, col);
	}

	/** Upstream Editor keeps these private; invoke through the instance. */
	private triggerArgumentAutocomplete(explicitTab = false): void {
		(
			this as unknown as { tryTriggerAutocomplete: (explicitTab?: boolean) => void }
		).tryTriggerAutocomplete(explicitTab);
	}

	handleInput(data: string): void {
		const suffix = this.suggestions.suffix;
		const before = this.getText();
		if (suffix) {
			const accept = this.appKeybindings.matches(data, "tui.input.tab");
			if (accept || matchesKey(data, "escape")) {
				this.suggestions.cancel({ keepEmptySuggestion: before !== "" });
				if (accept) this.insertTextAtCursor(suffix);
				return;
			}
		}
		// Submission also clears the editor, but should not restore the previous suggestion.
		const submits =
			this.appKeybindings.matches(data, "tui.input.submit") ||
			this.appKeybindings.matches(data, "app.message.followUp");
		this.suggestions.cancel({ keepEmptySuggestion: !submits });
		this.handleEditorInput(data);
		const after = this.getText();
		if (after !== before && (after !== "" || !submits) && !data.includes("\x1b[200~")) {
			this.suggestions.schedule({ draftEdit: true });
		}
	}
	private handleEditorInput(data: string) {
		const editor = this as unknown as { autocompletePrefix?: string };
		const acceptingCommandName =
			this.isShowingAutocomplete() && isSlashCommandNamePrefix(editor.autocompletePrefix);

		// Tab on `/cmd ` (picker closed) should open argument completions,
		// not fall through to file-path autocomplete.
		if (
			!this.isShowingAutocomplete() &&
			this.appKeybindings.matches(data, "tui.input.tab") &&
			isEmptySlashArgumentContext(this.textBeforeCursor())
		) {
			this.triggerArgumentAutocomplete(true);
			return;
		}

		const isSpace = data === " " || matchesKey(data, "space");
		if (!this.isShowingAutocomplete() && isSpace) {
			const before = this.textBeforeCursor();
			// Space after Tab-complete (`/cmd `): open args, don't add another space.
			if (isEmptySlashArgumentContext(before)) {
				this.triggerArgumentAutocomplete(false);
				return;
			}
			// Space after a fully typed `/cmd`: insert it, then open args.
			// insertCharacter does not auto-trigger on whitespace.
			if (isBareSlashCommandContext(before)) {
				super.handleInput(data);
				this.triggerArgumentAutocomplete(false);
				return;
			}
		}

		super.handleInput(data);

		// Tab-accepting a command name leaves `/cmd ` with the picker closed.
		// Chain into getArgumentCompletions so branch/worktree/model dropdowns
		// appear without deleting and retyping the space.
		if (
			acceptingCommandName &&
			this.appKeybindings.matches(data, "tui.input.tab") &&
			!this.isShowingAutocomplete() &&
			this.textBeforeCursor().endsWith(" ")
		) {
			this.triggerArgumentAutocomplete(false);
		}
	}

	render(width: number): string[] {
		const lines = super.render(width);
		const suffix = this.suggestions.suffix;
		if (suffix) renderSuggestion(lines, width, suffix, (text) => `\x1b[2m${text}\x1b[22m`);
		return applyForemanEditorChrome(
			lines,
			width,
			this.borderColor,
			this.getSessionTitle(),
			this.getContextRailPercent(),
		);
	}
}

export function createFooter(
	ctx: ExtensionContext,
	footerData: ReadonlyFooterDataProvider,
	isLinkedWorktree: () => boolean,
	getThinkingLevel: () => string,
	isFastMode: () => boolean,
	getCodexQuota: () => CodexQuota | undefined,
	requestRender: () => void,
	getMode: () => string,
	activeRows?: (width: number) => readonly string[],
): Component & { dispose: () => void } {
	const unsubscribe = footerData.onBranchChange(requestRender);
	return {
		dispose: unsubscribe,
		render(width: number): string[] {
			const mode = getMode();
			const rows = activeRows?.(width) ?? [];
			const statuses = new Map(footerData.getExtensionStatuses());
			statuses.delete(JOB_STATUS_KEY);
			statuses.delete("mcp");
			statuses.delete("plan-mode");
			const segments = [
				mode === "plan" ? statusColor(214, "plan") : statusColor(78, "auto"),
				...foremanStatusSegments({
					branch: footerData.getGitBranch() ?? undefined,
					isLinkedWorktree: isLinkedWorktree(),
					cwd: ctx.cwd,
					model: ctx.model?.name ?? ctx.model?.id ?? "No model",
					thinking: getThinkingLevel(),
					provider: ctx.model?.provider,
					fastMode: isFastMode() && supportsCodexFast(ctx.model),
					context: formatContext(ctx),
					quota: isCodexModel(ctx) ? getCodexQuota() : undefined,
					usage: getMemoizedSessionUsage(ctx),
					statuses,
				}),
			];
			return [...wrapFooterSegments(segments, width), ...rows];
		},
		invalidate() {},
	};
}

export default function (pi: ExtensionAPI) {
	let editor: PiEditor | undefined;
	pi.on("agent_start", () => editor?.suggestions.cancel());
	let fastMode = loadFastMode();
	let linkedWorktree = false;
	let codexQuota: CodexQuota | undefined;
	let quotaAccount: string | undefined;
	let usagePollTimer: ReturnType<typeof setInterval> | undefined;
	let usagePollAbort: AbortController | undefined;
	let usagePollInFlight = false;
	let agentMode = "auto";
	const resetNextPrompt = registerNextPromptTool(
		pi,
		featureStore("prompt-suggestions"),
		() => !!editor && agentMode !== "plan",
		(prompt) => {
			editor?.suggestions.schedule();
			if (prompt) editor?.suggestions.showFollowUp(prompt);
		},
	);
	pi.events.on(SUGGESTIONS_CHANGED, () => {
		resetNextPrompt();
		editor?.suggestions.schedule();
	});
	pi.on("session_tree", () => {
		resetNextPrompt();
		editor?.suggestions.schedule();
	});
	let footerCtx: ExtensionContext | undefined;
	const stopSharingQuota = serveSharedQuota(pi, () =>
		codexQuota && quotaAccount && footerCtx?.model?.provider === "openai-codex"
			? { quota: codexQuota, account: quotaAccount, provider: "openai-codex" }
			: undefined,
	);

	const activity = getActivityList(pi);
	const installFooter = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setFooter((tui, theme, footerData) => {
			activity.attach(tui, theme);
			return createFooter(
				ctx,
				footerData,
				() => linkedWorktree,
				() => pi.getThinkingLevel(),
				() => fastMode,
				() => codexQuota,
				() => tui.requestRender(),
				() => agentMode,
				activity.render,
			);
		});
	};

	// plan-mode publishes the active mode; render it far-left in the footer.
	pi.events.on(MODE_EVENT, (data) => {
		const mode = (data as { mode?: string }).mode;
		if (typeof mode !== "string" || mode === agentMode) return;
		agentMode = mode;
		if (mode === "plan") {
			resetNextPrompt();
			editor?.suggestions.cancel();
		}
		if (footerCtx) installFooter(footerCtx);
	});

	const refreshCodexQuota = async (ctx: ExtensionContext): Promise<void> => {
		if (ctx.mode !== "tui" || !isCodexModel(ctx) || usagePollInFlight) return;
		usagePollInFlight = true;
		usagePollAbort = new AbortController();
		const timeout = setTimeout(() => usagePollAbort?.abort(), CODEX_USAGE_TIMEOUT_MS);
		try {
			const credentials = await resolveCodexCredentials(ctx);
			if (!credentials) return;
			const report = await codexUsageClient.getUsage(credentials, {
				signal: usagePollAbort.signal,
			});
			const nextQuota = codexQuotaFromUsage(report);
			if (!nextQuota) return;
			quotaAccount = codexAccountFingerprint(credentials.accountId);
			codexQuota = nextQuota;
			installFooter(ctx);
		} catch {
			// Keep the last successful snapshot during transient failures.
		} finally {
			clearTimeout(timeout);
			usagePollAbort = undefined;
			usagePollInFlight = false;
		}
	};

	pi.registerCommand("fast", {
		description: "Toggle Codex Fast mode (higher credit usage)",
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase();
			if (action === "status") {
				const availability = supportsCodexFast(ctx.model)
					? "available"
					: "unavailable for this model";
				ctx.ui.notify(`Fast mode is ${fastMode ? "on" : "off"} (${availability}).`, "info");
				return;
			}
			if (action && action !== "on" && action !== "off") {
				ctx.ui.notify("Usage: /fast [on|off|status]", "error");
				return;
			}

			const enabled = action === "on" ? true : action === "off" ? false : !fastMode;
			if (enabled && !supportsCodexFast(ctx.model)) {
				ctx.ui.notify("Fast mode requires a supported OpenAI Codex model.", "error");
				return;
			}

			const previous = fastMode;
			fastMode = enabled;
			try {
				saveFastMode(fastMode);
			} catch (error) {
				fastMode = previous;
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Could not save Fast mode: ${message}`, "error");
				return;
			}
			installFooter(ctx);
			ctx.ui.notify(
				fastMode ? `Fast mode enabled. ${FAST_CREDIT_WARNING}` : "Fast mode disabled.",
				fastMode ? "warning" : "info",
			);
		},
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!fastMode || !supportsCodexFast(ctx.model)) return;
		return priorityPayload(event.payload);
	});

	pi.on("message_end", (_event, ctx) => {
		invalidateFrameCaches(ctx);
	});

	pi.on("agent_end", (_event, ctx) => {
		invalidateFrameCaches(ctx);
		void refreshCodexQuota(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => invalidateFrameCaches(ctx));

	pi.on("session_compact", (_event, ctx) => {
		editor?.suggestions.cancel();
		invalidateFrameCaches(ctx);
	});

	pi.on("session_info_changed", (event, ctx) => {
		invalidateFrameCaches(ctx);
		syncHerdrSessionName(event.name, ctx);
	});

	// Passive RPC display metadata. Do not read auth or infer an account from the provider alone.
	const childModelStatus = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "rpc" || process.env.PI_SUBAGENT_CHILD !== "1" || !ctx.model) return;
		const { id, name, provider } = ctx.model;
		ctx.ui.setStatus(
			CHILD_MODEL_STATUS,
			JSON.stringify({ id, name, provider, thinking: pi.getThinkingLevel() }),
		);
	};
	pi.on("thinking_level_select", (_event, ctx) => childModelStatus(ctx));
	pi.on("after_provider_response", (event, ctx) => {
		if (ctx.mode !== "rpc" || process.env.PI_SUBAGENT_CHILD !== "1" || !isCodexModel(ctx)) return;
		const account = Object.entries(event.headers).find(
			([key]) => key.toLowerCase() === "chatgpt-account-id",
		)?.[1];
		ctx.ui.setStatus(CHILD_ACCOUNT_STATUS, codexAccountFingerprint(account));
	});
	pi.on("model_select", (_event, ctx) => {
		resetNextPrompt();
		editor?.suggestions.cancel();
		childModelStatus(ctx);
		if (ctx.mode === "rpc" && process.env.PI_SUBAGENT_CHILD === "1")
			ctx.ui.setStatus(CHILD_ACCOUNT_STATUS, undefined);
		invalidateFrameCaches(ctx);
		installFooter(ctx);
		void refreshCodexQuota(ctx);
	});

	pi.on("session_shutdown", () => {
		resetNextPrompt();
		editor?.suggestions.cancel();
		editor = undefined;
		stopSharingQuota?.();
		if (usagePollTimer) clearInterval(usagePollTimer);
		usagePollTimer = undefined;
		usagePollAbort?.abort();
		usagePollAbort = undefined;
	});

	pi.on("session_start", (_event, ctx) => {
		childModelStatus(ctx);
		invalidateFrameCaches(ctx);
		if (ctx.mode !== "tui") return;

		if (usagePollTimer) clearInterval(usagePollTimer);
		usagePollTimer = setInterval(() => void refreshCodexQuota(ctx), CODEX_USAGE_POLL_INTERVAL_MS);

		linkedWorktree = readGitContext(ctx.cwd).isLinkedWorktree;

		ctx.ui.setTheme("foreman");
		syncHerdrSessionName(pi.getSessionName(), ctx);
		ctx.ui.setHeader((_tui, theme) => createHeader(theme, ctx));
		footerCtx = ctx;
		installFooter(ctx);
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			editor?.suggestions.cancel();
			editor = new PiEditor(
				tui,
				theme,
				keybindings,
				() => getMemoizedSessionName(() => pi.getSessionName()),
				() => contextRailPercent(ctx),
				ctx,
			);
			const installed = editor;
			queueMicrotask(() => {
				if (editor === installed) installed.suggestions.schedule();
			});
			return editor;
		});
		void refreshCodexQuota(ctx);
	});
}
