const MAX_TITLE_LENGTH = 60;
const MAX_TITLE_WORDS = 5;
const MINOR_WORDS = new Set([
	"a",
	"an",
	"and",
	"as",
	"at",
	"by",
	"for",
	"in",
	"of",
	"on",
	"or",
	"the",
	"to",
	"vs",
	"with",
]);

/** Readable Title Case without dashes: capitalize each word, keep acronyms and names as written. */
export function normalizeSessionTitle(value: string): string {
	const words = value
		.replace(/[^\p{L}\p{N}'.+#]+/gu, " ")
		.split(/\s+/)
		.map((word) => word.replace(/^['.]+|['.]+$/g, ""))
		.filter(Boolean)
		.slice(0, MAX_TITLE_WORDS)
		.map((word, index) =>
			index > 0 && MINOR_WORDS.has(word) ? word : word.charAt(0).toUpperCase() + word.slice(1),
		);
	let title = "";
	for (const word of words) {
		const next = title ? `${title} ${word}` : word;
		if (next.length > MAX_TITLE_LENGTH) break;
		title = next;
	}
	return title || (words[0] ?? "").slice(0, MAX_TITLE_LENGTH);
}

export function extractTitleText(content: Array<{ type: string; text?: string }>): string {
	return content
		.filter(
			(block): block is { type: "text"; text: string } =>
				block.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text)
		.join(" ");
}
