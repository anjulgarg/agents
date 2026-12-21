import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasActiveActivity } from "./active-activity.ts";

export const IDLE_THRESHOLD = 100_000;
const MINUTE = 60_000;
const PREPARE_AFTER = 4 * MINUTE;
const UNKNOWN_LIFETIME = 15 * MINUTE;

/** Only completed refreshes write a cache_warm usage entry. A decision to warm is not enough. */
function deadline(ctx: ExtensionContext, settled: number, request: number) {
	const ttl = ctx.model && getPromptCacheTtlMs(ctx.model, undefined);
	if (!ttl || !Number.isFinite(ttl)) return settled + UNKNOWN_LIFETIME;
	const warm = ctx.sessionManager
		.getBranch()
		.findLast(
			(entry) =>
				entry.type === "usage" &&
				entry.kind === "cache_warm" &&
				entry.provider === ctx.model?.provider,
		);
	const refreshed = warm && Date.parse(warm.timestamp);
	return Math.max(request || settled, refreshed || 0) + ttl;
}

export function idleScheduler(
	pi: ExtensionAPI,
	hooks: {
		enabled(ctx: ExtensionContext): boolean;
		prepare(ctx: ExtensionContext): Promise<void>;
		ready(ctx: ExtensionContext): boolean;
	},
) {
	let lastRequest = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let period: { settled: number; request: number } | undefined;
	let applying: typeof period;
	function cancel() {
		clearTimeout(timer);
		timer = undefined;
		period = undefined;
	}
	pi.on("before_provider_request", () => {
		lastRequest = Date.now();
	});
	pi.on("input", cancel);
	pi.on("agent_start", () => {
		cancel();
		lastRequest = 0;
	});
	pi.on("session_before_switch", cancel);
	pi.on("session_before_fork", cancel);
	pi.on("session_before_tree", cancel);

	// During session_before_compact Pi itself is busy with our manual request.
	function eligible(ctx: ExtensionContext) {
		return (
			!ctx.hasPendingMessages() &&
			!ctx.ui.getEditorText() &&
			!hasActiveActivity(pi) &&
			(ctx.getContextUsage()?.tokens ?? 0) >= IDLE_THRESHOLD &&
			hooks.enabled(ctx)
		);
	}
	function start(ctx: ExtensionContext) {
		cancel();
		if (
			ctx.mode !== "tui" ||
			(ctx.getContextUsage()?.tokens ?? 0) < IDLE_THRESHOLD ||
			!hooks.enabled(ctx)
		)
			return;
		const current = { settled: Date.now(), request: lastRequest };
		period = current;
		function schedule(delay: number, prepared: boolean) {
			timer = setTimeout(
				() => {
					void run(prepared).catch(() => {
						if (period === current) cancel();
					});
				},
				Math.min(delay, 2_147_483_647),
			);
			timer.unref();
		}
		async function run(prepared: boolean) {
			if (period !== current) return;
			if (!ctx.isIdle() || !eligible(ctx)) return cancel();
			if (!prepared) {
				await hooks.prepare(ctx);
				if (period !== current) return;
				if (!ctx.isIdle() || !eligible(ctx)) return cancel();
			}
			if (!hooks.ready(ctx)) return cancel();
			const remaining = deadline(ctx, current.settled, current.request) - Date.now();
			if (remaining > 0) return schedule(remaining, true);
			applying = current;
			const finish = () => {
				if (applying === current) applying = undefined;
				if (period === current) cancel();
			};
			try {
				ctx.compact({ onComplete: finish, onError: finish });
			} catch {
				finish();
			}
		}
		schedule(PREPARE_AFTER, false);
	}
	return {
		start,
		cancel,
		get applying() {
			return !!applying;
		},
		canCommit(ctx: ExtensionContext) {
			return (
				!!period &&
				applying === period &&
				eligible(ctx) &&
				hooks.ready(ctx) &&
				deadline(ctx, period.settled, period.request) <= Date.now()
			);
		},
		status(ctx: ExtensionContext) {
			if (!period) return;
			const now = Date.now();
			const due = Math.max(
				period.settled + PREPARE_AFTER,
				deadline(ctx, period.settled, period.request),
			);
			return `${Math.floor((now - period.settled) / 1000)}s idle · ~${Math.max(0, Math.ceil((due - now) / 1000))}s to compaction`;
		},
	};
}
