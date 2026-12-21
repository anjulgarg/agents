import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const RECAP_SETTING_CHANGED = "foreman:automatic-recaps-changed";
export function automaticRecapStore(path = join(getAgentDir(), "state", "automatic-recaps.json")) {
	return toggleStore(path, "automatic recap");
}
export function idleCompactionStore(path = join(getAgentDir(), "state", "idle-compaction.json")) {
	return toggleStore(path, "idle compaction");
}
function toggleStore(path: string, label: string) {
	function load() {
		try {
			const data = JSON.parse(readFileSync(path, "utf8"));
			return data?.version === 1 && typeof data.enabled === "boolean" ? data : undefined;
		} catch (e) {
			return (e as NodeJS.ErrnoException).code === "ENOENT"
				? { version: 1, enabled: true }
				: undefined;
		}
	}
	return {
		read: (): boolean | undefined => load()?.enabled,
		write(enabled: boolean) {
			const data = load();
			if (!data) throw new Error(`Invalid ${label} settings. Preserving the file.`);
			mkdirSync(dirname(path), { recursive: true });
			const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
			try {
				writeFileSync(tmp, JSON.stringify({ ...data, enabled }, null, 2) + "\n", {
					mode: 0o600,
					flag: "wx",
				});
				renameSync(tmp, path);
			} finally {
				rmSync(tmp, { force: true });
			}
		},
	};
}
