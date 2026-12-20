import {
	clampThinkingLevel,
	type Api,
	type Model,
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { priorityPayload } from "./lib/codex-fast.ts";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export const MODEL_PREFERENCE_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];
export const GLOBAL_UTILITY_MODEL_PATH = join(getAgentDir(), "state", "utility-model.json");

export interface ModelPreferenceState {
	provider: string;
	id: string;
	thinkingLevel: ModelThinkingLevel;
	speed?: "standard" | "fast";
	/** Explicit tool-output consent, tied to a specific model and endpoint. */
	toolSummaryTarget?: string;
}

export type ModelPreferenceStoreReadResult =
	| {
			status: "configured";
			model: ModelPreferenceState | null;
			inherit?: true;
			promptHistoryTarget?: string;
	  }
	| { status: "missing" }
	| { status: "invalid" };

export interface ModelPreferenceStore {
	read(): ModelPreferenceStoreReadResult;
	/** Pass null to revoke prompt history approval; omit to preserve unowned fields. */
	write(
		state: ModelPreferenceState | null,
		inherit?: true,
		promptHistoryTarget?: string | null,
	): void;
}

interface PersistedModelPreference {
	inherit?: true;
	version: 1;
	model: ModelPreferenceState | null;
	promptHistoryTarget?: string;
}

/** Bind expanded history approval to the selected model and URL without storing its URL. */
export function promptHistoryTarget(model: Model<Api>): string {
	return createHash("sha256")
		.update(JSON.stringify([model.provider, model.id, model.api, model.baseUrl]))
		.digest("hex");
}

export interface ModelPreferenceChoice {
	model: Model<Api>;
	thinkingLevel: ModelThinkingLevel;
	source: "configured" | "active";
	speed?: ModelPreferenceState["speed"];
}

export function preferenceRequestOptions(choice: ModelPreferenceChoice) {
	return {
		reasoning: choice.thinkingLevel === "off" ? undefined : choice.thinkingLevel,
		onPayload:
			choice.model.provider === "openai-codex" && choice.speed === "fast"
				? priorityPayload
				: undefined,
	};
}

export interface ModelPreferenceResolution {
	configured?: ModelPreferenceState;
	preferred?: ModelPreferenceChoice;
	fallback?: ModelPreferenceChoice;
}

function isFileNotFoundError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	);
}

function isThinkingLevel(value: unknown): value is ModelThinkingLevel {
	return (
		typeof value === "string" && (MODEL_PREFERENCE_LEVELS as readonly string[]).includes(value)
	);
}

export function isModelPreferenceState(value: unknown): value is ModelPreferenceState {
	if (!value || typeof value !== "object") return false;
	const state = value as Partial<ModelPreferenceState>;
	return (
		typeof state.provider === "string" &&
		state.provider.length > 0 &&
		typeof state.id === "string" &&
		state.id.length > 0 &&
		isThinkingLevel(state.thinkingLevel) &&
		(state.speed === undefined || state.speed === "standard" || state.speed === "fast")
	);
}

export function createModelPreferenceStore(path: string): ModelPreferenceStore {
	// Parse and validate the same snapshot we merge on write. Never replace a newer schema.
	function load(): PersistedModelPreference | undefined {
		let source: string;
		try {
			source = readFileSync(path, "utf8");
		} catch (error) {
			if (isFileNotFoundError(error)) return;
			throw error;
		}
		const data = JSON.parse(source) as PersistedModelPreference;
		if (
			data?.version !== 1 ||
			(data.model !== null && !isModelPreferenceState(data.model)) ||
			(data.inherit !== undefined && (data.inherit !== true || data.model !== null))
		)
			throw new Error("Invalid model preference");
		return data;
	}
	return {
		read() {
			try {
				const data = load();
				if (!data) return { status: "missing" };
				return {
					status: "configured",
					model: data.model,
					...(data.inherit ? { inherit: true as const } : {}),
					...(typeof data.promptHistoryTarget === "string" &&
					/^[a-f0-9]{64}$/.test(data.promptHistoryTarget)
						? { promptHistoryTarget: data.promptHistoryTarget }
						: {}),
				};
			} catch {
				return { status: "invalid" };
			}
		},
		write(state, inherit, promptHistoryTarget) {
			const data = load();
			if (state && data?.model) {
				const unknownFields: Partial<ModelPreferenceState> = { ...data.model };
				for (const key of [
					"provider",
					"id",
					"speed",
					"thinkingLevel",
					"toolSummaryTarget",
				] as const)
					delete unknownFields[key];
				state = { ...unknownFields, ...state };
			}
			const next: PersistedModelPreference = { ...data, version: 1, model: state, inherit };
			if (promptHistoryTarget !== undefined)
				next.promptHistoryTarget = promptHistoryTarget ?? undefined;
			mkdirSync(dirname(path), { recursive: true });
			const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
			try {
				writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, {
					encoding: "utf8",
					mode: 0o600,
				});
				renameSync(temporary, path);
			} finally {
				rmSync(temporary, { force: true });
			}
		},
	};
}

export function featureStore(
	name: "session-title" | "tool-summary" | "compaction" | "prompt-suggestions",
) {
	return createModelPreferenceStore(join(getAgentDir(), "state", `${name}-model.json`));
}

export function createGlobalUtilityModelStore(
	path = GLOBAL_UTILITY_MODEL_PATH,
): ModelPreferenceStore {
	return createModelPreferenceStore(path);
}

export function formatModelPreference(
	model: Pick<Model<Api>, "provider" | "id">,
	thinkingLevel: ModelThinkingLevel,
): string {
	return `${model.provider}/${model.id} ${thinkingLevel}`;
}

export function activeModelThinkingLevel(ctx: ExtensionContext): ModelThinkingLevel {
	if (!ctx.model) return "off";
	return clampThinkingLevel(ctx.model, ctx.thinkingLevel ?? "off");
}

function sameModel(
	left: Pick<Model<Api>, "provider" | "id">,
	right: Pick<Model<Api>, "provider" | "id">,
): boolean {
	return left.provider === right.provider && left.id === right.id;
}

export function resolvePreferredModel(
	ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">,
	store: ModelPreferenceStore,
): ModelPreferenceResolution {
	let configured: ModelPreferenceState | undefined;
	try {
		const result = store.read();
		if (result.status === "configured" && result.model) configured = result.model;
	} catch {
		configured = undefined;
	}

	const active = ctx.model as Model<Api> | undefined;
	let activeLevel: ModelThinkingLevel = "off";
	if (active) {
		try {
			activeLevel = activeModelThinkingLevel(ctx as ExtensionContext);
		} catch {
			activeLevel = "off";
		}
	}
	const activeChoice = active
		? { model: active, thinkingLevel: activeLevel, source: "active" as const }
		: undefined;

	if (configured) {
		let configuredModel: Model<Api> | undefined;
		try {
			configuredModel = ctx.modelRegistry.find(configured.provider, configured.id);
		} catch {
			configuredModel = undefined;
		}
		if (configuredModel) {
			let thinkingLevel = configured.thinkingLevel;
			try {
				thinkingLevel = clampThinkingLevel(configuredModel, configured.thinkingLevel);
			} catch {
				// Keep the persisted level if a custom model implementation cannot be inspected.
			}
			const preferred: ModelPreferenceChoice = {
				model: configuredModel,
				thinkingLevel,
				source: "configured",
				speed: configured.speed,
			};
			return {
				configured,
				preferred,
				fallback:
					activeChoice && !sameModel(preferred.model, activeChoice.model)
						? activeChoice
						: undefined,
			};
		}
	}
	return { configured, preferred: activeChoice };
}

export function resolvePreferredUtilityModel(
	ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">,
	store: ModelPreferenceStore = createGlobalUtilityModelStore(),
): ModelPreferenceResolution {
	return resolvePreferredModel(ctx, store);
}
