import type {
	ComponentDefinition,
	ComponentId,
	OutputDefinition,
	Requirement,
} from "../domain/contracts.ts";

const NODE: Requirement = { kind: "runtime", runtime: "node", range: ">=22.19.0" };
export const PI_MIN_VERSION = "1.10.0";
const PI: Requirement = { kind: "runtime", runtime: "pi", range: `>=${PI_MIN_VERSION}` };

export const INSTRUCTIONS_RESOURCE_REF = "{{resource:pi/AGENTS.md}}";

const skills = ["foreman-plan", "foreman-review", "foreman-worker"] as const;

const extensions = [
	["announce-step", "announce-step.ts"],
	["branch", "branch.ts"],
	["btw", "btw.ts"],
	["changes", "changes.ts"],
	["codex-usage", "codex-usage.ts"],
	["codex-web-search", "codex-web-search.ts"],
	["context", "context.ts"],
	["conversation-separator", "conversation-separator.ts"],
	["escape-unsend", "escape-unsend.ts"],
	["find", "find/index.ts"],
	["foreman-theme", "foreman-theme.ts"],
	["git-checkpoint", "git-checkpoint.ts"],
	["handoff", "handoff.ts"],
	["jobs", "jobs/index.ts"],
	["lsp", "lsp/index.ts"],
	["memory", "memory/index.ts"],
	["minimal-mode", "minimal-mode.ts"],
	["plan-mode", "plan-mode/index.ts"],
	["publish", "publish.ts"],
	["pull", "pull.ts"],
	["question", "question.ts"],
	["session-cleanup", "session-cleanup.ts"],
	["session-recap", "session-recap/index.ts"],
	["session-title", "session-title/index.ts"],
	["subagent", "subagent/index.ts"],
	["todo", "todo.ts"],
	["token-speed", "token-speed.ts"],
	["utility-model", "utility-model.ts"],
	["worktree", "worktree.ts"],
] as const;

function title(slug: string): string {
	return slug
		.split("-")
		.map((word) => word[0]!.toUpperCase() + word.slice(1))
		.join(" ");
}

function piFilter(kind: "extensions" | "prompts" | "themes", path: string): OutputDefinition {
	return {
		strategy: "pi-package-filter",
		destination: ".pi/agent/settings.json",
		resourceKind: kind,
		filter: `+${path}`,
	};
}

const skillComponents: ComponentDefinition[] = skills.map((slug) => ({
	id: `skill:${slug}`,
	category: "skill",
	label: title(slug),
	description: `${title(slug)} agent skill.`,
	resources: [{ path: `skills/${slug}`, kind: "directory" }],
	outputs: [{ strategy: "copy", destination: `.agents/skills/${slug}` }],
	dependsOn: [],
	requirements: [NODE],
}));

// Pi also discovers ~/.agents/skills. Its own profiles must never install there.
const piSkills: ComponentDefinition[] = skills.map((slug) => ({
	id: `pi-skill:${slug}`,
	category: "pi-skill",
	label: title(slug),
	description: `${title(slug)} for Pi only.`,
	resources: [{ path: `skills/${slug}`, kind: "directory" }],
	outputs: [{ strategy: "copy", destination: `.pi/agent/skills/${slug}` }],
	dependsOn: [],
	requirements: [NODE, PI],
}));

function extensionDependencies(slug: string): ComponentId[] {
	switch (slug) {
		case "plan-mode":
			return ["pi-skill:foreman-plan"];
		default:
			return [];
	}
}

/**
 * Destinations of retired components that installs must clean up.
 * The teams feature was removed; its product definition is pruned by the subagent
 * extension, which every prior teams install already depended on.
 */
function extensionLegacyPaths(slug: string, entrypoint: string): string[] {
	const paths = [`.pi/agent/extensions/${entrypoint}`];
	if (slug === "foreman-theme") paths.push(".pi/agent/extensions/claude-code-ui.ts");
	if (slug === "subagent")
		paths.push(".pi/agent/teams/product.json", ".pi/agent/extensions/team/index.ts");
	return paths;
}

/** Display metadata for extensions whose slug does not read well as a title. */
const extensionMetadata: Partial<Record<string, { label: string; description: string }>> = {
	// Shares its name with pi-theme:foreman, so the label calls out that this is the UI extension.
	"foreman-theme": {
		label: "Foreman UI",
		description: "Renders the Foreman theme footer, editor, and slash-command interactions.",
	},
};

const extensionComponents: ComponentDefinition[] = extensions.map(([slug, entrypoint]) => ({
	id: `pi-extension:${slug}`,
	category: "pi-extension",
	label: extensionMetadata[slug]?.label ?? title(slug),
	description: extensionMetadata[slug]?.description ?? `${title(slug)} Pi extension.`,
	resources: [{ path: `pi/extensions/${entrypoint}`, kind: "file" }],
	outputs: [piFilter("extensions", `pi/extensions/${entrypoint}`)],
	dependsOn: extensionDependencies(slug),
	requirements: [NODE, PI],
	legacyPaths: extensionLegacyPaths(slug, entrypoint),
}));

const instructionBegin = "<!-- agents:instructions:begin -->";
const instructionEnd = "<!-- agents:instructions:end -->";
const block = (destination: string, content = INSTRUCTIONS_RESOURCE_REF) => ({
	strategy: "managed-block" as const,
	destination,
	beginMarker: instructionBegin,
	endMarker: instructionEnd,
	content,
});

const otherComponents: ComponentDefinition[] = [
	{
		id: "pi-config:keybindings",
		category: "pi-config",
		label: "Pi Keybindings",
		description: "Approved Pi keyboard bindings.",
		resources: [{ path: "pi/config/keybindings.json", kind: "file" }],
		outputs: [
			{
				strategy: "owned-json",
				destination: ".pi/agent/keybindings.json",
				pointers: [
					"/tui.input.newLine",
					"/app.thinking.cycle",
					"/tui.altScreen.lineUp",
					"/tui.altScreen.lineDown",
				],
			},
		],
		dependsOn: [],
		requirements: [NODE, PI],
	},
	{
		id: "pi-theme:foreman",
		category: "pi-theme",
		label: "Foreman Theme",
		description: "Foreman Stack Pi theme.",
		resources: [{ path: "pi/themes/foreman.json", kind: "file" }],
		outputs: [piFilter("themes", "pi/themes/foreman.json")],
		dependsOn: [],
		legacyPaths: [".pi/agent/themes/claude-code.json"],
		requirements: [NODE, PI],
	},
	{
		id: "pi-prompt:orchestrate",
		category: "pi-prompt",
		label: "Orchestrate Prompt",
		description: "Reusable orchestration prompt.",
		resources: [{ path: "pi/prompts/orchestrate.md", kind: "file" }],
		outputs: [piFilter("prompts", "pi/prompts/orchestrate.md")],
		dependsOn: [],
		legacyPaths: [".pi/agent/prompts/orchestrate.md"],
		requirements: [NODE, PI],
	},
	{
		id: "instructions:pi",
		category: "instructions",
		label: "Pi Instructions",
		description: "Always-on guidance for Pi only.",
		resources: [{ path: "pi/AGENTS.md", kind: "file" }],
		outputs: [{ strategy: "copy", destination: ".pi/agent/AGENTS.md" }],
		dependsOn: [],
		requirements: [],
	},
	{
		id: "instructions:shared",
		category: "instructions",
		label: "Other Agents’ Instructions",
		description: "Opt in to instructions for Claude Code, Cursor, Codex and OpenCode.",
		resources: [{ path: "pi/AGENTS.md", kind: "file" }],
		outputs: [
			block(".codex/AGENTS.md"),
			block(".config/opencode/AGENTS.md"),
			{ strategy: "copy", destination: ".claude/AGENTS.md" },
			block(".claude/CLAUDE.md", "@AGENTS.md"),
			{ strategy: "copy", destination: ".cursor/AGENTS.md" },
		],
		dependsOn: [],
		requirements: [],
	},
];

export const components: readonly ComponentDefinition[] = [
	...skillComponents,
	...extensionComponents,
	...otherComponents,
	...piSkills,
];

export const skillIds = skillComponents.map(({ id }) => id);
export const piSkillIds = piSkills.map(({ id }) => id);
export const piComponentIds = components
	.filter(
		({ category }) =>
			category === "pi-extension" ||
			category === "pi-config" ||
			category === "pi-package" ||
			category === "pi-prompt" ||
			category === "pi-theme",
	)
	.map(({ id }) => id);
