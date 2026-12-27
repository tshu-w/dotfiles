// Bot API requests with a token, as pi-domo's telegram plugin (`server.ts`) makes them: JSON, or multipart for uploads,
// with its timeouts; errors that name the method and a status, never the token or what was sent.

/** A Bot API request; resolves with Telegram's JSON answer, rejects when none came. */
export type Request = (method: string, body: object | FormData, signal?: AbortSignal) => Promise<any>;
/** The bytes of a file `getFile` named. */
export type Download = (filePath: string, signal?: AbortSignal) => Promise<Uint8Array>;
/** A Bot API call's result; rejects with Telegram's description when it refused. */
export type Api = (method: string, payload: object, signal?: AbortSignal) => Promise<any>;

/**
 * An error whose message is the bot's own: a Telegram method and a status, without the token or what was sent; `code`,
 * Telegram's `error_code` when it refused.
 */
export class TelegramError extends Error {
	code?: number;
	constructor(message: string, code?: number) {
		super(message);
		this.code = code;
	}
}

/** What the log says of an error: Telegram's description, or the error's own message. */
export const reason = (error: any) => String(error?.message ?? error);

const timeout = (signal: AbortSignal | undefined, ms: number) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

/** Requests to the Bot API at `base` (Telegram's, or a test's). */
export const requester =
	(token: string, base: string): Request =>
	async (method, body, signal) => {
		const form = body instanceof FormData;
		const response = await fetch(`${base}/bot${token}/${method}`, {
			method: "POST",
			...(form ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
			signal: timeout(signal, method === "getUpdates" ? 65000 : form ? 300000 : 15000),
		});
		// An answer cut off, or not Telegram's, does not say whether the request was carried out.
		const result: any = await response.json().catch(() => undefined);
		if (typeof result?.ok !== "boolean") throw new TelegramError(`Telegram ${method}: HTTP ${response.status}`);
		return result;
	};

export const downloader =
	(token: string, base: string): Download =>
	async (filePath, signal) => {
		const response = await fetch(`${base}/file/bot${token}/${filePath}`, { signal: timeout(signal, 300000) });
		if (!response.ok) throw new TelegramError(`Telegram file: HTTP ${response.status}`);
		return new Uint8Array(await response.arrayBuffer());
	};

export const apiOf =
	(request: Request): Api =>
	async (method, payload, signal) => {
		const result = await request(method, payload, signal);
		// Telegram's description, as Milo said it, or its status.
		if (!result.ok) throw new TelegramError(`Telegram ${method}: ${result.description || result.error_code}`, result.error_code);
		return result.result;
	};

/** A text without the token, also as a URL carries it. */
export const redact = (text: string, token?: string) => (token ? text.replaceAll(token, "[REDACTED]").replaceAll(encodeURIComponent(token), "[REDACTED]") : text);
