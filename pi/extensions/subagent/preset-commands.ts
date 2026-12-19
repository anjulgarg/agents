import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getScopedSubagentModels, modelKey } from "./models.ts";
import { listPresetIds, loadPreset } from "./presets.ts";

export function registerPresetCommands(pi: ExtensionAPI, directory?: string): void {
	for (const id of listPresetIds(directory)) {
		const command = `agent:${id}`;
		pi.registerCommand(command, {
			description: `Investigate with the ${id} preset`,
			handler: async (args, ctx) => {
				if (!args.trim()) return ctx.ui.notify(`Usage: /${command} <question>`, "warning");
				try {
					const preset = loadPreset(id, directory);
					const models = await getScopedSubagentModels(ctx);
					if (!models.some((model) => modelKey(model) === preset.model)) {
						throw new Error(
							`${preset.model} is not in the active Pi scope. Check /scoped-models or update ${id}.md.`,
						);
					}
					pi.sendUserMessage(
						[
							`Use the subagent tool with preset "${id}" for this read-only investigation.`,
							`Dispatch one self-contained task or up to ${preset.maxParallel} independent tasks in a single batch. Do not override preset settings or substitute another worker.`,
							"After the completion wake, retrieve each completed task with subagent_result using the runId and taskId from the launch receipt. Do not poll. Synthesize the results with file:line evidence and report any failures.",
							`Question: ${args.trim()}`,
						].join("\n"),
						{ deliverAs: "followUp" },
					);
				} catch (error) {
					ctx.ui.notify(
						`/${command}: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
				}
			},
		});
	}
}
