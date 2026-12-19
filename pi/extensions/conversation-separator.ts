import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const CONVERSATION_SEPARATOR_ENTRY_TYPE = "conversation-separator";

// Keep the installed extension path valid for existing profiles. Returning
// undefined skips Pi's entry spacer as well as the divider in older sessions.
export default function conversationSeparator(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(CONVERSATION_SEPARATOR_ENTRY_TYPE, () => undefined);
}
