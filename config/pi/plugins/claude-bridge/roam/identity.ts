// Roam's `identity` prompt section opens with who the agent is ("You are Pi, the agent of Pi Roam, …"). Claude Code's
// own prompt says who it is; as on Pi, where the core drops the host's identity line, that first sentence is left out
// and the facts after it stay. Only a section shaped as Roam 1.10 and 1.11 write it is changed; another is kept whole.

import type { Message, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";

/**
 * The section's opening as Roam writes it: its tag, one sentence starting "You are" (no sentence end before its last
 * period), then the sentence naming the installation; the section closed by its tag.
 */
const OPENING = /^(<identity>\n)You are (?:[^.!?\n]|\.(?! ))*\. Pi also names (?=[\s\S]*\n<\/identity>$)/;

/** `text` (an `identity` section) without its identity sentence; `text` itself when it isn't shaped as expected. */
export function withoutIdentity(text: string): string {
	return text.replace(OPENING, "$1Pi names ");
}

/** `context` with each system message's `identity` section as `withoutIdentity` gives it (unchanged messages kept). */
export function withoutIdentities(context: TranscriptContext): TranscriptContext {
	let changed = false;
	const messages = context.messages.map((message): Message => {
		const sections = message.role === "system" ? message.sections : undefined;
		const identity = sections?.identity;
		if (typeof identity !== "string") return message;
		const kept = withoutIdentity(identity);
		if (kept === identity) return message;
		changed = true;
		return { ...message, sections: { ...sections, identity: kept } } as Message;
	});
	return changed ? ({ ...context, messages } as TranscriptContext) : context;
}
