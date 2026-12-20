import type { automaticRecapStore } from "./automatic-recaps.ts";
import {
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Api,
	type Model,
} from "@earendil-works/pi-ai";
import {
	DynamicBorder,
	getSettingsListTheme,
	getSelectListTheme,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	Input,
	SettingsList,
	type SettingItem,
	SelectList,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import {
	promptHistoryTarget,
	resolvePreferredModel,
	type ModelPreferenceStore,
	type ModelPreferenceState,
	type ModelPreferenceStoreReadResult,
} from "../model-preference.ts";
import {
	STRATEGIES,
	STRATEGY_DESCRIPTIONS,
	type registerCompactionModel,
} from "./compaction-model.ts";
import { FAST_CREDIT_WARNING } from "./codex-fast.ts";
import { summaryTarget } from "./output-summary.ts";

const rows = [
	[
		"utility",
		"Utility model",
		"Used for recaps, quick questions, commit drafts and, by default, session titles.",
	],
	[
		"compact",
		"Compaction model",
		"Summarizes conversation history when context fills up. Native uses Pi’s active model.",
	],
	[
		"title",
		"Session naming",
		"Names new sessions in the background after the first prompt. Defaults to the utility model.",
	],
	[
		"summary",
		"Tool summaries",
		"Sends requested Bash and job output to an approved model. Off by default.",
	],
	[
		"suggestions",
		"Prompt suggestions",
		"Predicts the next prompt or completes your draft. Sends unsent text and recent messages to the selected model. Tab accepts, Esc dismisses.",
	],
	[
		"strategy",
		"Compaction strategy",
		"Controls how this session compacts history. Resets to adaptive on reload.",
	],
	[
		"recaps",
		"Automatic recaps",
		"Show a short recap after five minutes away or on resuming an older conversation. Uses the utility model. /recap always works.",
	],
] as const;
type Option = { label: string; choose: () => void; help?: string; keywords?: string };
const reference = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
function value(state: ModelPreferenceStoreReadResult) {
	return state.status === "configured" ? state.model : null;
}
function destination(model: Model<Api>, fingerprint = summaryTarget(model)) {
	let host = "";
	try {
		host = new URL(model.baseUrl).host;
	} catch {
		/* Only show a fingerprint for non-URL endpoints. */
	}
	return `${reference(model)} ${host} (${fingerprint.slice(0, 12)})`;
}

export async function openForemanSettings(
	ctx: ExtensionContext,
	utility: ModelPreferenceStore,
	titles: ModelPreferenceStore,
	suggestions: ModelPreferenceStore,
	actions: ReturnType<typeof registerCompactionModel>,
	recaps: ReturnType<typeof automaticRecapStore>,
) {
	await ctx.ui.custom<void>(
		(tui, theme, kb, done) => {
			let active: Exclude<(typeof rows)[number][0], "strategy" | "recaps"> = "utility";
			let picker: SelectList | undefined;
			const filter = new Input();
			let prompt = "",
				help = "";
			let options: Option[] = [];
			const read = () => ({
				utility: utility.read(),
				compact: actions.store.read(),
				title: titles.read(),
				suggestions: suggestions.read(),
				summary: actions.summaries.read(),
			});
			let snapshot: ReturnType<typeof read>;

			function models(scoped: boolean) {
				try {
					return scoped
						? actions.catalog(ctx)
						: ctx.modelRegistry.getAvailable().filter((m) => m.api !== "pi-virtual");
				} catch {
					return [];
				}
			}
			function display(row: (typeof rows)[number][0]) {
				if (row === "recaps") {
					const enabled = recaps.read();
					return enabled === undefined ? "Invalid settings" : enabled ? "On" : "Off";
				}
				if (row === "strategy") return actions.strategy;
				const state = snapshot[row];
				if (state.status === "invalid") return "Invalid settings";
				const model = value(state);
				if (row === "summary") {
					if (!actions.summaryModel(ctx))
						return model ||
							((state.status === "missing" || state.inherit) &&
								value(snapshot.compact)?.toolSummaryTarget)
							? "Unavailable · Off"
							: "Off";
					return model ? reference(model) : "Compaction model";
				}
				let history = "";
				if (row === "suggestions" && state.status === "configured" && state.promptHistoryTarget) {
					const target = suggestionModel(model);
					history =
						target && promptHistoryTarget(target) === state.promptHistoryTarget
							? " · history"
							: " · history paused";
				}
				if (!model) {
					if (row === "suggestions")
						return state.status === "configured" && state.inherit
							? `Utility model${history}`
							: "Off";
					if (row === "title")
						return state.status === "missing" || state.inherit ? "Utility model" : "Off";
					return row === "utility" ? "Active model" : "Native";
				}
				const available = models(row === "compact").find((m) => reference(m) === reference(model));
				if (!available || !getSupportedThinkingLevels(available).includes(model.thinkingLevel))
					return `Unavailable: ${reference(model)}`;
				return `${reference(model)} · ${model.thinkingLevel}${model.speed === "fast" ? " · fast" : ""}${history}`;
			}
			const border = new DynamicBorder((text) => theme.fg("border", text));
			const listTheme = getSettingsListTheme();
			const items: SettingItem[] = rows.map(([id, label, description]) => ({
				id,
				label,
				description,
				currentValue: "",
			}));
			const list = new SettingsList(
				items,
				10,
				listTheme,
				(id, next) => {
					if (id === "strategy") {
						const strategy = STRATEGIES.find((s) => s === next);
						if (strategy) actions.setStrategy(strategy);
						refresh();
					} else if (id === "recaps") {
						try {
							recaps.write(next === "On");
							refresh();
						} catch {
							refresh();
							items.find((item) => item.id === "recaps")!.description =
								"Could not save automatic recap settings. Existing file preserved.";
						}
					} else {
						const selected = rows.find(([key]) => key === id);
						if (selected && selected[0] !== "strategy" && selected[0] !== "recaps") {
							active = selected[0];
							edit();
						}
					}
				},
				() => done(),
				{ enableSearch: true },
			);
			function refresh() {
				snapshot = read();
				for (const [index, [id, , description]] of rows.entries()) {
					const item = items[index];
					item.currentValue = display(id);
					// Fixed choices cycle natively. Model rows keep their value until the inline picker commits.
					item.values =
						id === "recaps"
							? ["On", "Off"]
							: id === "strategy"
								? [...STRATEGIES]
								: [item.currentValue];
					item.description =
						id === "strategy"
							? `${description} ${STRATEGY_DESCRIPTIONS[actions.strategy]}`
							: description;
				}
			}
			refresh();
			function currentItem() {
				return items.find((item) => item.id === active)!;
			}
			function close() {
				picker = undefined;
				help = "";
				refresh();
			}
			function rebuild() {
				const matches = options.filter((o) =>
					`${o.label} ${o.keywords ?? ""}`.toLowerCase().includes(filter.getValue().toLowerCase()),
				);
				picker = new SelectList(
					matches.map(({ label }, i) => ({ label, value: String(i) })),
					5,
					getSelectListTheme(),
				);
				picker.onSelect = (item) => matches[Number(item.value)].choose();
				picker.onSelectionChange = (item) => {
					help = matches[Number(item.value)].help ?? "";
				};
				help = matches[0]?.help ?? "";
			}
			function pick(title: string, items: Option[]) {
				prompt = title;
				options = items;
				filter.setValue("");
				rebuild();
			}
			function check() {
				if (JSON.stringify(snapshot) !== JSON.stringify(read()))
					throw new Error("Settings changed. Reopen the picker.");
			}
			function save(action: (approval?: string) => Model<Api> | void, approval?: string) {
				check();
				const target = action(approval);
				if (!target) {
					close();
					return;
				}
				const hash = summaryTarget(target);
				const warning = `Send requested Bash and job output, possibly including secrets, across sessions to ${destination(target)}?`;
				pick("Allow tool output?", [
					{ label: "Cancel", help: warning, choose: close },
					{ label: "Allow", help: warning, choose: () => save(action, hash) },
				]);
			}
			function suggestionModel(preference: ModelPreferenceState | null) {
				try {
					const model = preference
						? ctx.modelRegistry.find(preference.provider, preference.id)
						: resolvePreferredModel(ctx, utility).preferred?.model;
					return model && model.api !== "pi-virtual" ? model : undefined;
				} catch {
					return undefined;
				}
			}
			function enableSuggestions(model: ModelPreferenceState | null) {
				const target = model
					? reference(model)
					: "the utility model (or the active model if unavailable)";
				const warning = `Send unsent drafts and recent conversation text to ${target} across sessions? This can use extra credits.`;
				const inherit = model ? undefined : true;
				const choices: Option[] = [
					{ label: "Cancel", help: warning, choose: close },
					{
						label: "Allow",
						help: warning,
						choose: () => save(() => suggestions.write(model, inherit, null)),
					},
				];
				const historyModel = suggestionModel(model);
				if (historyModel) {
					const approval = promptHistoryTarget(historyModel);
					choices.push({
						label: "Allow with history",
						help: `${warning} When the editor is empty, also send the latest exchange and up to 10 earlier reply/follow-up pairs from the active branch to ${destination(historyModel, approval)}. These may contain sensitive text.`,
						choose: () =>
							save(() => {
								const current = suggestionModel(model);
								if (!current || promptHistoryTarget(current) !== approval)
									throw new Error("Suggestion destination changed. Choose the model again.");
								suggestions.write(model, inherit, approval);
							}),
					});
				}
				pick("Allow suggestions?", choices);
			}
			function select(model: Model<Api>) {
				const row = active;
				function commit(state: ModelPreferenceState) {
					if (
						!models(row === "compact" || row === "summary").some(
							(m) =>
								reference(m) === reference(model) &&
								getSupportedThinkingLevels(m).includes(state.thinkingLevel),
						)
					)
						throw new Error("Model or thinking level unavailable.");
					if (row === "compact") save((hash) => actions.save(ctx, state, hash));
					else if (row === "suggestions") enableSuggestions(state);
					else if (row === "summary") save((hash) => actions.setSummary(ctx, state, hash));
					else save(() => (row === "title" ? titles : utility).write(state));
				}
				const { provider, id } = model;
				if (row === "summary") {
					commit({ provider, id, thinkingLevel: clampThinkingLevel(model, "minimal") });
					return;
				}
				pick(
					"Thinking",
					getSupportedThinkingLevels(model).map((thinkingLevel) => ({
						label: thinkingLevel,
						help: `Thinking level for ${reference(model)}.`,
						choose: () => {
							const state = { provider, id, thinkingLevel };
							if (
								(row === "compact" || row === "utility" || row === "suggestions") &&
								provider === "openai-codex"
							)
								pick("Speed", [
									{
										label: "standard",
										help: `Speed for ${reference(model)} · ${thinkingLevel}.`,
										choose: () => commit({ ...state, speed: "standard" }),
									},
									{
										label: "fast",
										help: `${reference(model)} · ${thinkingLevel}. ${FAST_CREDIT_WARNING}`,
										choose: () => commit({ ...state, speed: "fast" }),
									},
								]);
							else commit(state);
						},
					})),
				);
			}
			function edit() {
				refresh();
				const row = active;
				if (snapshot[row].status === "invalid")
					throw new Error("Invalid settings file. Preserving it unchanged.");
				const choices: Option[] = [];
				if (row === "utility")
					choices.push({ label: "Active model", choose: () => save(() => utility.write(null)) });
				if (row === "compact")
					choices.push({ label: "Native", choose: () => save(() => actions.save(ctx, null)) });
				if (row === "suggestions")
					choices.push(
						{ label: "Off", choose: () => save(() => suggestions.write(null, undefined, null)) },
						{ label: "Utility model", choose: () => enableSuggestions(null) },
					);
				if (row === "title")
					choices.push(
						{ label: "Utility model", choose: () => save(() => titles.write(null, true)) },
						{ label: "Off", choose: () => save(() => titles.write(null)) },
					);
				if (row === "summary") {
					choices.push({ label: "Off", choose: () => save(() => actions.setSummary(ctx, null)) });
					if (value(snapshot.compact))
						choices.push({
							label: "Compaction model",
							choose: () => save((hash) => actions.setSummary(ctx, "inherit", hash)),
						});
				}
				const catalog = models(row === "compact" || row === "summary");
				for (const model of [...catalog].sort((a, b) => reference(a).localeCompare(reference(b))))
					choices.push({
						label: reference(model),
						keywords: model.name,
						choose: () => select(model),
					});
				pick("Model", choices);
			}
			function guard<T>(run: () => T) {
				try {
					return run();
				} catch (e) {
					close();
					currentItem().description =
						e instanceof Error && !("code" in e) ? e.message : "Could not save Foreman settings.";
				} finally {
					tui.requestRender();
				}
			}
			let pickerTop = 0,
				pickerHeight = 0;
			return {
				capturesViewportInput: list.capturesViewportInput,
				invalidate() {
					list.invalidate();
					picker?.invalidate();
				},
				handleInput(data) {
					guard(() => {
						if (!picker) {
							list.handleInput(data);
							return;
						}
						if (kb.matches(data, "tui.select.cancel")) {
							close();
							return;
						}
						if (data === " " && !filter.getValue()) {
							const selected = picker.getSelectedItem();
							if (selected) picker.onSelect?.(selected);
						} else if (
							prompt !== "Model" ||
							kb.matches(data, "tui.select.confirm") ||
							kb.matches(data, "tui.select.up") ||
							kb.matches(data, "tui.select.down") ||
							kb.matches(data, "tui.select.pageUp") ||
							kb.matches(data, "tui.select.pageDown")
						)
							picker.handleInput(data);
						else {
							const previous = filter.getValue();
							filter.handleInput(data);
							if (previous !== filter.getValue()) rebuild();
						}
					});
				},
				handleMouse(event) {
					if (event.y < 1 || event.y >= event.height - 1) return;
					return guard(() => {
						if (!picker)
							return list.handleMouse({ ...event, y: event.y - 1, height: event.height - 2 });
						const y = event.y - pickerTop;
						if (y < 0 || y >= pickerHeight) return;
						return picker.handleMouse({ ...event, y, x: event.x - 4, height: pickerHeight });
					});
				},
				render(width) {
					if (picker) {
						const item = currentItem();
						item.currentValue = prompt === "Model" ? `Model: ${filter.getValue()}▏` : prompt;
						item.description = help || rows.find(([id]) => id === active)![2];
					}
					const lines = [...border.render(width), ...list.render(width), ...border.render(width)];
					if (picker) {
						// Locate Pi's own selection after filtering, without accessing private list state.
						pickerTop = 1 + lines.findIndex((line) => line.startsWith(listTheme.cursor));
						const choices = picker
							.render(Math.max(1, width - 4))
							.map((line) => truncateToWidth(`    ${line}`, width));
						pickerHeight = choices.length;
						lines.splice(pickerTop, 0, ...choices);
					}
					return lines;
				},
			};
		},
		{ blocked: { kind: "question", message: "Foreman settings" } },
	);
}
