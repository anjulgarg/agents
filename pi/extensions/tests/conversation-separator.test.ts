import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import conversationSeparator from "../conversation-separator.ts";

// Only the legacy renderer is needed. New turns must not install a settlement
// hook or append divider entries.
let registered = false;
conversationSeparator({
	registerEntryRenderer(type: string, render: (...args: unknown[]) => unknown) {
		assert.equal(type, "conversation-separator");
		registered = true;
		for (const expanded of [false, true]) {
			assert.equal(render({ id: "old", customType: type }, { expanded }, {}), undefined);
		}
	},
} as unknown as ExtensionAPI);
assert.ok(registered);
console.log("PASS: new and resumed turns have no conversation divider or extra spacer");
