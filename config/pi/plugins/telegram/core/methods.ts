// The Bot API methods the model may call, where they go, and what they said to the user, as pi-domo's telegram plugin
// (`tool.ts`) has them.

const BLOCKED = new Set(["getupdates", "setwebhook", "deletewebhook", "getwebhookinfo", "logout", "close", "setchatmenubutton", "sendchataction"]);
const BLOCKED_PREFIXES = ["setmy", "deletemy", "removemy", "answer", "saveprepared"];

/** The Bot API methods that send a file, whose caption is what they say. */
const FILES = new Set(["sendphoto", "senddocument", "sendvideo", "sendaudio", "sendvoice", "sendanimation"]);

/** Whether the model may call a method: not one that manages the bot, its updates, or business accounts. */
export function allowed(method: string) {
	if (!/^[A-Za-z][A-Za-z0-9]*$/.test(method)) return false;
	const name = method.toLowerCase();
	return !BLOCKED.has(name) && !BLOCKED_PREFIXES.some((prefix) => name.startsWith(prefix)) && !name.includes("business");
}

/** The parameters with the chat's ID as `chat_id`, and as `from_chat_id` for a forward or copy. */
export function routed(method: string, params: Record<string, unknown>, chat: string): Record<string, unknown> {
	const name = method.toLowerCase();
	return { ...params, chat_id: chat, ...((name.startsWith("forward") || name.startsWith("copy")) && { from_chat_id: chat }) };
}

/**
 * What a call that went through said to the user: a message's text, a file's caption, a forwarded message's text, else
 * nothing; an edit says nothing new.
 */
export function toUser(method: string, params: Record<string, unknown>, result: any): string | undefined {
	const name = method.toLowerCase();
	if (name === "sendmessage") return String(params.text ?? "");
	if (FILES.has(name)) return String(params.caption ?? "");
	if (name === "forwardmessage" || name === "copymessage") return String(result?.text ?? result?.caption ?? "");
	return undefined;
}

/** The tool's texts for a call that did not go through. */
export const FAILURES = {
	unavailable: "Telegram is not available in this session.",
	method: "This Bot API method is not available.",
	noAnswer: "Telegram did not answer. The message may have been sent.",
} as const;
