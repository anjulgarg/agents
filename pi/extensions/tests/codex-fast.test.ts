import assert from "node:assert/strict";

import { supportsCodexFast } from "../lib/codex-fast.ts";

for (const id of [
	"gpt-5.4",
	"gpt-5.5",
	"gpt-5.6-sol",
	"gpt-6-astra",
	"gpt-6-luna",
	"gpt-6-sol",
	"gpt-6.1-sol",
	"gpt-6.1-terra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.3-astra",
]) {
	assert.equal(supportsCodexFast({ provider: "openai-codex", id }), true, id);
}

for (const id of ["gpt-5.3-codex", "gpt-6.2-sol-preview", "gpt-6.4-sol"]) {
	assert.equal(supportsCodexFast({ provider: "openai-codex", id }), false, id);
}

assert.equal(supportsCodexFast({ provider: "openai", id: "gpt-6-luna" }), false);
assert.equal(supportsCodexFast(), false);
