import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { MAX_PARALLEL_SUBAGENTS, THINKING_LEVELS, type ThinkingLevel } from "./contracts.ts";

const PRESET_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// A model ID can itself contain slashes (for example, OpenRouter IDs).
const MODEL_KEY = /^[^/\s\\*?]+(?:\/[^/\s\\*?]+)+$/;
export const PRESET_READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

export interface SubagentPreset {
	id: string;
	name: string;
	model: string;
	thinking: ThinkingLevel;
	tools: string[];
	instructions: string;
	maxParallel: number;
}

/** List candidate filenames; frontmatter is validated when a preset is loaded. */
export function listPresetIds(directory = join(getAgentDir(), "agents")): string[] {
	const root = resolve(directory);
	if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];

	return readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => entry.name.slice(0, -3))
		.filter((id) => PRESET_ID.test(id))
		.sort();
}

export function loadPreset(id: string, directory = join(getAgentDir(), "agents")): SubagentPreset {
	if (!PRESET_ID.test(id)) {
		throw new Error(`Invalid preset ID ${JSON.stringify(id)}: expected lower-case kebab case`);
	}

	const root = resolve(directory);
	// Match the actual directory entry, even on case-insensitive filesystems.
	if (!listPresetIds(root).includes(id)) {
		throw new Error(`Unknown preset "${id}": expected a regular non-symlink Markdown file`);
	}

	const path = join(root, `${id}.md`);
	// On supporting platforms, don't follow a symlink or block on a FIFO swapped in after listing.
	const fd = openSync(
		path,
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
	);
	let content: string;
	try {
		const opened = fstatSync(fd);
		const entry = lstatSync(path);
		if (
			!opened.isFile() ||
			!entry.isFile() ||
			opened.dev !== entry.dev ||
			opened.ino !== entry.ino
		) {
			throw new Error(`Preset "${id}" must be a regular non-symlink Markdown file`);
		}
		content = readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}

	let parsed: ReturnType<typeof parseFrontmatter>;
	try {
		parsed = parseFrontmatter(content);
	} catch (cause) {
		throw new Error(`Preset "${id}" has invalid YAML frontmatter`, { cause });
	}
	const { name, model, tools, maxParallel } = parsed.frontmatter;
	const thinking = THINKING_LEVELS.find((level) => level === parsed.frontmatter.thinking);
	const instructions = parsed.body.trim();
	const invalid = (field: string, expected: string) =>
		new Error(`Preset "${id}" ${field}: expected ${expected}`);

	if (typeof name !== "string" || !name.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name))
		throw invalid("name", "a nonempty single-line string");
	if (typeof model !== "string" || !MODEL_KEY.test(model))
		throw invalid("model", "an exact provider/model string");
	if (thinking === undefined) throw invalid("thinking", THINKING_LEVELS.join(", "));
	if (
		!Array.isArray(tools) ||
		tools.length === 0 ||
		!tools.every((tool: unknown) => typeof tool === "string" && PRESET_READ_ONLY_TOOLS.has(tool))
	) {
		throw invalid("tools", "an array containing only read, grep, find, or ls");
	}
	if (
		typeof maxParallel !== "number" ||
		!Number.isInteger(maxParallel) ||
		maxParallel < 1 ||
		maxParallel > MAX_PARALLEL_SUBAGENTS
	) {
		throw invalid("maxParallel", `an integer from 1 to ${MAX_PARALLEL_SUBAGENTS}`);
	}
	if (!instructions) throw invalid("instructions", "a nonempty Markdown body");

	return { id, name: name.trim(), model, thinking, tools, instructions, maxParallel };
}
