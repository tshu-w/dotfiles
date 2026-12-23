// Roam's `identity` prompt section says who the agent is and where it runs ("You are Pi, the agent of Pi Roam, …").
// Claude Code's own prompt says who it is; as on Pi, where the core drops the host's default preamble and docs, the
// section is left out whole. Only a section shaped as Roam 1.10 and 1.11 write it is dropped; another is kept.

import type { Message, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";

/**
 * The section as Roam writes it: its tag, one sentence starting "You are" (no sentence end before its last period),
 * then the sentence naming the installation, and the section closed by its tag.
 */
const ROAM_IDENTITY = /^<identity>\nYou are (?:[^.!?\n]|\.(?! ))*\. Pi also names [\s\S]*\n<\/identity>$/;

/** Whether `text` (an `identity` section) is Roam's own. */
export const isRoamIdentity = (text: string): boolean => ROAM_IDENTITY.test(text);

/**
 * `context` with each system message's `identity` section left out when it is Roam's own (unchanged messages kept);
 * Roam's own replacing another kept before is sent as its removal (`null`).
 */
export function withoutIdentities(context: TranscriptContext): TranscriptContext {
	let changed = false;
	let otherKept = false;
	const messages = context.messages.map((message): Message => {
		const sections = message.role === "system" ? message.sections : undefined;
		const identity = sections?.identity;
		if (identity === undefined) return message;
		if (identity === null || !isRoamIdentity(identity)) {
			otherKept = identity !== null;
			return message;
		}
		changed = true;
		const { identity: _, ...kept } = sections!;
		const replaced = otherKept;
		otherKept = false;
		return { ...message, sections: replaced ? { ...kept, identity: null } : kept } as Message;
	});
	return changed ? ({ ...context, messages } as TranscriptContext) : context;
}
