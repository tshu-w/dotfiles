// A Telegram message as the model reads it, as Milo's `startup.mjs` and pi-domo's telegram plugin (`bot.ts`) write it:
// sender, text, attachments, then the quoted message. The element's name and its first attributes are the host's: Pi's
// `<user-message via="telegram" …>`, pi-domo's `<telegram-message …>`.

const pick = (value: any, keys: string[]) => Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));

function messageFields(message: any) {
	const attachments: object[] = [];
	for (const type of ["photo", "animation", "document", "voice", "audio", "video", "video_note", "sticker"]) {
		const media = type === "photo" ? message.photo?.reduce((largest: any, photo: any) => (photo.width * photo.height > largest.width * largest.height ? photo : largest)) : message[type];
		if (!media || attachments.some((item: any) => item.file_id === media.file_id)) continue;
		attachments.push({ type, ...pick(media, ["file_id", "file_name", "mime_type", "file_size", "width", "height", "duration"]) });
	}
	const text = message.text ?? message.caption;
	const sender = message.sender_chat || message.from;
	return {
		message_id: message.message_id,
		...(text !== undefined ? { text } : {}),
		...(message.chat?.type && message.chat.type !== "private" && sender ? { sender: pick(sender, ["id", "username", "first_name", "last_name", "title"]) } : {}),
		...(attachments.length ? { attachments } : {}),
	};
}

const attributes = (fields: object) =>
	Object.entries(fields)
		.map(([key, value]) => ` ${key}="${String(value).replace(/[&"<\n]/g, (char) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", "\n": "&#10;" })[char]!)}"`)
		.join("");

/**
 * A message's text with the `<` of the tags written around it as `&lt;`, opening or closing, in any case, so that no
 * text says what is said of the message; `name` is the message element's.
 */
export const escapeTags = (text: string, name: string) => text.replace(new RegExp(`<(?=\\/?(?:${name}|reply-to|sender|attachment)(?![\\w-]))`, "gi"), "&lt;");

function elementFor(name: string, outer: string, { sender, text, attachments = [], reply_to, ...fields }: any): string {
	const lines = [`<${name}${attributes(fields)}>`];
	if (sender) lines.push(`<sender${attributes(sender)}/>`);
	if (text !== undefined) lines.push(escapeTags(text.replace(/\n+$/, ""), outer));
	lines.push(...attachments.map((attachment: object) => `<attachment${attributes(attachment)}/>`));
	if (reply_to) lines.push(elementFor("reply-to", outer, reply_to));
	lines.push(`</${name}>`);
	return lines.join("\n");
}

/** The element `name` for a message, its attributes `first`, then `chat_id`, `message_id`, and the message's own. */
export const promptFor = (message: any, name: string, first: Record<string, string> = {}) =>
	elementFor(name, name, { ...first, chat_id: message.chat.id, ...messageFields(message), ...(message.reply_to_message ? { reply_to: messageFields(message.reply_to_message) } : {}) });
