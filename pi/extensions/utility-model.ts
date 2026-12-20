import { automaticRecapStore, RECAP_SETTING_CHANGED } from "./lib/automatic-recaps.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCompactionModel } from "./lib/compaction-model.ts";
import { SUGGESTIONS_CHANGED } from "./lib/prompt-suggestions.ts";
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
	suggestions = featureStore("prompt-suggestions"),
	replyStyle = createReplyStyleStore(),
	recaps = automaticRecapStore(),
): void {
	const actions = registerCompactionModel(pi, compaction, summaries);
	registerReplyStyle(pi, replyStyle);
	pi.registerCommand("foreman:settings", {
		description:
			"Configure Foreman models, prompt suggestions, session naming, tool summaries and compaction",
		handler: async (_, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("Foreman settings require interactive Pi.", "warning");
				return;
			}
			await ctx.waitForIdle();
			const preferences = () => JSON.stringify([suggestions.read(), utility.read()]);
			const before = preferences();
			await openForemanSettings(ctx, utility, titles, suggestions, actions, replyStyle, {
				read: recaps.read,
				write(enabled) {
					recaps.write(enabled);
					pi.events.emit(RECAP_SETTING_CHANGED, {});
				},
			});
			if (before !== preferences()) pi.events.emit(SUGGESTIONS_CHANGED, {});
		},
	});
}
