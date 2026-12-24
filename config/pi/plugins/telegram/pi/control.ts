// What the daemon and the Pi extension share: where the bot keeps its files, the daemon's control socket, the plugin's
// code version, and which chat a Session is.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The state (`~/.local/state/pi/telegram`) and the token and allowed users (`~/.local/share/pi/telegram`). */
export function paths(env = process.env) {
	const state = join(env.XDG_STATE_HOME || join(homedir(), ".local/state"), "pi", "telegram");
	const data = join(env.XDG_DATA_HOME || join(homedir(), ".local/share"), "pi", "telegram");
	return {
		state,
		stateFile: join(state, "state.json"),
		enabled: join(state, "enabled"),
		socket: join(state, "control.sock"),
		log: join(state, "daemon.log"),
		lock: join(state, "daemon.pid"),
		downloads: join(state, "downloads"),
		token: join(data, "token"),
		allowed: join(data, "allowed.json"),
	};
}

/** A hash of the plugin's code and resources, which tells the daemon that the code on disk changed. */
export function codeVersion(dir = root) {
	const hash = createHash("sha256");
	for (const sub of ["core", "pi"]) {
		const files = (readdirSync(join(dir, sub), { recursive: true, withFileTypes: true }) as any[])
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name))
			.sort();
		for (const file of files) hash.update(`${file.slice(dir.length)}\0`).update(readFileSync(file)).update("\0");
	}
	return hash.digest("hex").slice(0, 16);
}

/** Thrown when no daemon answers on the socket. */
export const notRunning = (error: any) => ["ENOENT", "ECONNREFUSED"].includes(error?.code);

/** One request to the daemon, one JSON line each way; `signal` closes the connection, which cancels a call. */
export function control(action: string, params: object = {}, { timeout = 35000, signal, socket = paths().socket }: { timeout?: number; signal?: AbortSignal; socket?: string } = {}): Promise<any> {
	return new Promise((resolve, reject) => {
		const connection = createConnection(socket);
		let buffer = "";
		let answered = false;
		const done = (error?: Error, value?: unknown) => {
			if (answered) return;
			answered = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			connection.destroy();
			if (error) reject(error);
			else resolve(value);
		};
		const timer = setTimeout(() => done(new Error("The Telegram daemon did not answer.")), timeout);
		const abort = () => done(Object.assign(new Error("Aborted"), { name: "AbortError" }));
		if (signal?.aborted) return abort();
		signal?.addEventListener("abort", abort, { once: true });
		connection.setEncoding("utf8");
		connection.on("connect", () => connection.write(`${JSON.stringify({ ...params, action })}\n`));
		connection.on("data", (text) => {
			buffer += text;
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			try {
				const answer = JSON.parse(buffer.slice(0, end));
				if (answer.error) done(Object.assign(new Error(answer.error), { code: answer.code }));
				else done(undefined, answer.result);
			} catch (error) {
				done(error as Error);
			}
		});
		connection.on("error", (error) => done(error));
		connection.on("close", () => done(new Error("The Telegram daemon closed the connection without an answer.")));
	});
}

const readJson = (file: string) => {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch (error: any) {
		if (error.code === "ENOENT" || error instanceof SyntaxError) return undefined;
		throw error;
	}
};

/** pi-agents' record of each entry's main Agent (`main.json`), found as pi-agents finds it. */
const mainsFile = (env = process.env) => join(env.PI_AGENTS_STATE_DIR ? resolve(env.PI_AGENTS_STATE_DIR) : join(env.XDG_STATE_HOME || join(homedir(), ".local/state"), "pi/agents"), "main.json");

/** Whether pi-agents has a main Agent for the entry `name`, whose Session file exists. */
export const hasMain = (name: string, env = process.env) => {
	const file: unknown = readJson(mainsFile(env))?.[name];
	return typeof file === "string" && existsSync(file);
};

const canonical = (file: string) => {
	try {
		return realpathSync(file);
	} catch {
		return resolve(file);
	}
};

/**
 * The chat whose main Agent the Session in `sessionFile` is, under the entry name the daemon uses, if it is one, while
 * the bot is enabled: once `/telegram stop` (or a switch back to another bot) disables it, no Session is a chat's.
 */
export function chatOf(sessionFile: string | undefined, env = process.env): string | undefined {
	if (!sessionFile || !existsSync(paths(env).enabled)) return;
	const entry: unknown = readJson(paths(env).stateFile)?.entry;
	const mains: Record<string, string> = readJson(mainsFile(env)) ?? {};
	if (typeof entry !== "string") return;
	const file = canonical(sessionFile);
	for (const [name, main] of Object.entries(mains)) {
		const chat = name.startsWith(`${entry}:`) ? name.slice(entry.length + 1) : undefined;
		if (chat && /^-?\d+$/.test(chat) && canonical(main) === file) return chat;
	}
}
