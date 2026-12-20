import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCompactionModel } from "./lib/compaction-model.ts";
import { openForemanSettings } from "./lib/foreman-settings.ts";
import { createReplyStyleStore, registerReplyStyle } from "./lib/reply-style.ts";
import { createGlobalUtilityModelStore, featureStore } from "./model-preference.ts";
export { GLOBAL_UTILITY_MODEL_PATH, createGlobalUtilityModelStore } from "./model-preference.ts";

export default function utilityModelExtension(
	pi: ExtensionAPI,
	utility = createGlobalUtilityModelStore(),
	titles = featureStore("session-title"),
	compaction = featureStore("compaction"),
	summaries = featureStore("tool-summary"),
	replyStyle = createReplyStyleStore(),
): void {
	const actions = registerCompactionModel(pi, compaction, summaries);
	registerReplyStyle(pi, replyStyle);
	pi.registerCommand("foreman:settings", {
		description: "Configure Foreman models, session naming, tool summaries and compaction",
		handler: async (_, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("Foreman settings require interactive Pi.", "warning");
				return;
			}
			await ctx.waitForIdle();
			await openForemanSettings(ctx, utility, titles, actions, replyStyle);
		},
	});
}
