// Milo's progress message (`startup.mjs`): its text from Pi's events, and the temporary message that shows it.
import type { Api } from "./api.ts";

const truncate = (text: string, max = 56) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A command as the progress message shows it: credentials, usually key=value or long literal tokens, hidden. */
export function commandPreview(command: string) {
	return truncate(
		String(command)
			.replace(/\s+/g, " ")
			.trim()
			.replace(/(token|api[_-]?key|secret|password)\s*[=:]\s*\S+/gi, "$1=***")
			.replace(/[A-Za-z0-9_-]{32,}/g, "***"),
	);
}

/** The progress message's text, from the events of a run; `update` gives it when an event changes it. */
export class ProgressState {
	phase = "Thinking";
	steps = 0;
	detail = "";
	update(event: any): string | undefined {
		if (event.type === "message_start" && event.message?.role === "assistant") {
			this.phase = "Thinking";
			this.detail = "";
		} else if (event.type === "tool_execution_start") {
			this.phase = "Running tool";
			this.steps++;
			const name = event.toolName?.split(".").at(-1) || "tool";
			const args = event.args || {};
			if (["read", "edit", "write"].includes(name) && args.path) this.detail = `${name}: ${truncate(String(args.path))}`;
			else if (name === "bash" && args.command) this.detail = `$ ${commandPreview(args.command)}`;
			else this.detail = name;
		} else if (event.type === "tool_execution_end" && event.isError) {
			this.phase = "Tool failed";
		} else if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
			this.phase = "Generating reply";
			this.detail = "";
		} else if (event.type === "compaction_start") {
			this.phase = "Compacting context";
		} else if (event.type === "auto_retry_start") {
			this.phase = `Retrying ${event.attempt}/${event.maxAttempts}`;
		} else return;
		return `✨ ${this.phase}…${this.detail ? `\nStep ${this.steps}: ${this.detail}` : ""}`;
	}
}

/** Milo's temporary message: sent after `delay`, edited each second to the latest text, deleted at the end. */
export class ProgressReporter {
	desired = "✨ Please wait…";
	creation: Promise<unknown> = Promise.resolve();
	id?: number;
	last?: string;
	edit?: Promise<unknown>;
	timer: NodeJS.Timeout;
	ticker: NodeJS.Timeout;
	api: Api;
	chat: string;
	log: (error: unknown) => void;

	constructor(api: Api, chat: string, log: (error: unknown) => void, delay = 1000) {
		this.api = api;
		this.chat = chat;
		this.log = log;
		this.timer = setTimeout(() => {
			const text = this.desired;
			this.creation = api("sendMessage", { chat_id: chat, text, disable_notification: true })
				.then((message) => ((this.id = message.message_id), (this.last = text)))
				.catch(log);
		}, delay);
		this.ticker = setInterval(() => {
			if (!this.id || this.edit || this.desired === this.last) return;
			const text = this.desired;
			this.edit = api("editMessageText", { chat_id: chat, message_id: this.id, text })
				.then(() => (this.last = text))
				.catch(log)
				.finally(() => (this.edit = undefined));
		}, 1000);
	}

	update(text: string) {
		this.desired = text;
	}

	async finish() {
		clearTimeout(this.timer);
		clearInterval(this.ticker);
		await this.creation;
		await this.edit;
		if (this.id) await this.api("deleteMessage", { chat_id: this.chat, message_id: this.id }).catch(this.log);
	}
}
