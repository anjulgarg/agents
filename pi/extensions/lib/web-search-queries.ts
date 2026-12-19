export function normalizeSearchQueries(params: { query?: unknown; queries?: unknown }): string[] {
	if (Array.isArray(params.queries)) {
		const listed = params.queries
			.filter((query): query is string => typeof query === "string")
			.map((query) => query.replace(/\s+/g, " ").trim())
			.filter(Boolean);
		if (listed.length > 0) {
			return listed;
		}
	}
	if (typeof params.query === "string") {
		const single = params.query.replace(/\s+/g, " ").trim();
		if (single) {
			return [single];
		}
	}
	return [];
}
