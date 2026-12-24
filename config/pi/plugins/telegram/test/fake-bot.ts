// A Bot API on this machine for the tests: updates the test sends, and a record of each call the bot makes.
import { createServer, type IncomingMessage, type Server } from "node:http";

export type Call = { method: string; body: any; files: Record<string, { name: string; text: string }> };

export class FakeBot {
	token: string;
	server!: Server;
	base = "";
	calls: Call[] = [];
	updates: any[] = [];
	nextUpdate = 1;
	nextMessage = 1000;
	waiting = new Set<() => void>();
	/** Methods answered with Telegram's refusal. */
	refuse = new Set<string>();
	/** Methods that get no answer, as when Telegram cannot be reached. */
	silent = new Set<string>();
	/** getUpdates' refusal, as of a revoked token (401) or another poller (409), and how many polls came. */
	pollRefusal?: number;
	polls = 0;

	constructor(token: string) {
		this.token = token;
	}

	async start() {
		this.server = createServer((request, response) => void this.handle(request).then((value) => (value === undefined ? response.destroy() : response.writeHead(value.status ?? 200, { "content-type": "application/json" }).end(value.body))));
		await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
		this.base = `http://127.0.0.1:${(this.server.address() as any).port}`;
		return this;
	}

	async stop() {
		for (const wake of this.waiting) wake();
		this.server.closeAllConnections();
		await new Promise((resolve) => this.server.close(resolve));
	}

	/** A message from user `from` in their private chat, or in `chat`. */
	send(text: string, { from = 42, chat, ...rest }: { from?: number; chat?: any; [key: string]: unknown } = {}) {
		const message = { message_id: this.nextMessage++, from: { id: from, is_bot: false, first_name: "Test" }, chat: chat ?? { id: from, type: "private" }, date: Math.floor(Date.now() / 1000), text, ...rest };
		this.updates.push({ update_id: this.nextUpdate++, message });
		for (const wake of this.waiting) wake();
		return message;
	}

	of(method: string) {
		return this.calls.filter((call) => call.method === method);
	}

	sent(text?: string) {
		return this.of("sendMessage").filter((call) => text === undefined || call.body.text === text);
	}

	async handle(request: IncomingMessage): Promise<{ status?: number; body: string } | undefined> {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const raw = Buffer.concat(chunks);
		const url = new URL(request.url!, this.base);
		if (url.pathname.startsWith(`/file/bot${this.token}/`)) return { body: `bytes of ${url.pathname.split("/").at(-1)}` };
		const prefix = `/bot${this.token}/`;
		if (!url.pathname.startsWith(prefix)) return { status: 401, body: JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }) };
		const method = url.pathname.slice(prefix.length);
		const type = request.headers["content-type"] ?? "";
		let body: any = {};
		const files: Call["files"] = {};
		if (type.startsWith("multipart/")) {
			const form = await new Response(raw, { headers: { "content-type": type } }).formData();
			for (const [key, value] of form) {
				if (typeof value === "string") body[key] = value;
				else files[key] = { name: (value as File).name, text: await (value as File).text() };
			}
		} else if (raw.length) body = JSON.parse(raw.toString("utf8"));
		if (method === "getUpdates") {
			this.polls++;
			if (this.pollRefusal) return { status: this.pollRefusal, body: JSON.stringify({ ok: false, error_code: this.pollRefusal, description: this.pollRefusal === 401 ? "Unauthorized" : "Conflict: terminated by other getUpdates request" }) };
			this.updates = this.updates.filter((update) => update.update_id >= (body.offset ?? 0));
			if (!this.updates.length) {
				await new Promise<void>((resolve) => {
					const wake = () => (this.waiting.delete(wake), clearTimeout(timer), resolve());
					const timer = setTimeout(wake, 500);
					this.waiting.add(wake);
				});
			}
			return { body: JSON.stringify({ ok: true, result: this.updates.filter((update) => update.update_id >= (body.offset ?? 0)) }) };
		}
		this.calls.push({ method, body, files });
		if (this.silent.has(method)) return undefined;
		if (this.refuse.has(method)) return { status: 400, body: JSON.stringify({ ok: false, error_code: 400, description: `Bad Request: ${method} refused` }) };
		if (method === "getMe") return { body: JSON.stringify({ ok: true, result: { id: Number(this.token.split(":")[0]), is_bot: true, username: "test_bot" } }) };
		if (method === "getFile") return { body: JSON.stringify({ ok: true, result: { file_id: body.file_id, file_path: `documents/${body.file_id}.txt` } }) };
		if (method.startsWith("send") && method !== "sendChatAction")
			return { body: JSON.stringify({ ok: true, result: { message_id: this.nextMessage++, chat: { id: Number(body.chat_id) }, date: 0, ...(body.text !== undefined && { text: body.text }), ...(body.caption !== undefined && { caption: body.caption }) } }) };
		return { body: JSON.stringify({ ok: true, result: true }) };
	}
}
