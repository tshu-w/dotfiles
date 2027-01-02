// The bot's daemon, which launchd keeps running. It polls Telegram, gives each chat an allowed user writes in to the pi-agents
// main Agent `<entry>:<chat>` through `pd main --mode rpc`, shows typing and a progress message while that Session works,
// answers the chat commands, and makes the `telegram` tool's Bot API calls, so that the token stays in this process.
// A restart of the daemon leaves the Sessions' turns running in their hosts; the next daemon connects to them again.
import { execFile } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { type Api, apiOf, type Download, downloader, type Request, reason, redact, requester } from "../core/api.ts";
import { promptFor } from "../core/format.ts";
import { allowed as allowedMethod, routed } from "../core/methods.ts";
import { ProgressReporter, ProgressState } from "../core/progress.ts";
import { codeVersion, hasMain, paths, root } from "./control.ts";
import { Rpc } from "./rpc.ts";

const run = promisify(execFile);

type Update = { update_id: number; message: any };
type ChatState = { running?: true; typingUntil?: number; inflight?: Update; members?: number[] };
/**
 * The offset, of the bot it is for; the accepted updates not handled yet; and of each chat, whether a turn ran when it was
 * last seen, the message sent to its Session that pd had not confirmed, and of a group, the allowed users who wrote in
 * it. `entry` is for the Pi extension.
 */
export type State = { bot?: string; entry: string; offset: number; pending: Update[]; chats: Record<string, ChatState> };

/** The chat commands answered at once; `/new` and messages go in the chat's order. */
const COMMANDS = new Set(["/ping", "/status", "/stop", "/help", "/start", "/logs", "/restart"]);
const HELP = "/ping — 检查状态\n/status — 运行与会话信息\n/new — 手动开启新会话（当前任务结束后按顺序执行）\n/stop — 停止当前任务，并取消本聊天排队消息；任务卡住时用它\n/logs — 最近服务日志\n/restart — 重启收发消息的服务，任务照常进行\n/help — 帮助";
const TEXTS = {
	failed: "🔴 处理失败。请重新发送，或用 /logs 查看错误。",
	interrupted: "⚠️ 上次任务已中断。需要继续时请重新发送。",
	renewed: "🆕 已开启新会话。后续消息会沿用它。",
	renewFailed: "🔴 开启新会话失败。请重试，或用 /logs 查看错误。",
	stopped: "🛑 已停止当前任务，并取消排队消息。",
	stopFailed: "🔴 停止失败。请重试，或用 /logs 查看错误。",
	restarting: "♻️ 正在重启服务。执行中的任务不受影响。",
	pong: "🏓 Pong!",
	noLogs: "暂无日志。",
};
/** The failures' texts in a group, where /logs gets no answer. */
const GROUP_TEXTS = {
	failed: "🔴 处理失败。请重新发送，或在与 bot 的私聊里用 /logs 查看错误。",
	renewFailed: "🔴 开启新会话失败。请重试，或在与 bot 的私聊里用 /logs 查看错误。",
	stopFailed: "🔴 停止失败。请重试，或在与 bot 的私聊里用 /logs 查看错误。",
};
/** A failure's text for the chat: a group's chat ID is negative. */
const failureText = (chat: string, key: keyof typeof GROUP_TEXTS) => (chat.startsWith("-") ? GROUP_TEXTS : TEXTS)[key];
/** The exit code for launchd to start the daemon again: a restart, or newer code. */
export const RESTART = 75;

export const commandOf = (message: any) => (message?.text || "").split(/\s/)[0].split("@")[0].toLowerCase();
const chatOfUpdate = (update: Update) => String(update.message.chat.id);
const textOf = (content: any) => (typeof content === "string" ? content : Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => part.text).join("") : "");

/** The saved state; only a missing file is a first start. */
export function readState(file: string, entry: string): State {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error: any) {
		if (error.code === "ENOENT") return { entry, offset: 0, pending: [], chats: {} };
		throw error;
	}
	try {
		return { pending: [], chats: {}, ...JSON.parse(text), entry };
	} catch {
		throw new Error(`${file} is not valid JSON.`);
	}
}

export function writeState(file: string, state: State) {
	writeFileSync(`${file}.tmp`, `${JSON.stringify(state)}\n`, { mode: 0o600 });
	renameSync(`${file}.tmp`, file);
}

/** A chat's connection to its Session, and what the chat is shown of the turn there. */
type Link = {
	rpc?: Rpc;
	connecting?: Promise<Rpc>;
	running: boolean;
	status?: ProgressState;
	progress?: ProgressReporter;
	typing?: NodeJS.Timeout;
	idle?: NodeJS.Timeout;
	check?: NodeJS.Timeout;
	quiet: number;
	last?: any;
	/** Whether /stop aborted the turn. */
	stopped?: boolean;
	/** How many times /stop was sent: a message taken before one is not sent after it. */
	stops: number;
	worker?: Promise<void>;
	waiters: Set<(stopped: boolean) => void>;
};

export type Options = {
	paths: ReturnType<typeof paths>;
	/** The entry names' prefix: `<entry>:<chat>`. */
	entry: string;
	/** The Bot API's address, Telegram's but in tests. */
	apiBase: string;
	/** pd, its environment, and the options of the hosts it starts. */
	pd: string;
	env: NodeJS.ProcessEnv;
	hostArgs: string[];
	/** How long a chat's connection stays once its Session is idle. */
	idleMs: number;
	/** How often a running turn's Session is asked whether it still runs, as when its host went away. */
	checkMs: number;
	/** How long typing shows at most for one turn. */
	typingMaxMs: number;
	/** How many times pd is started for a connection, and how long apart. */
	connectAttempts: number;
	retryMs: number;
	progressDelay?: number;
	log?: (line: string) => void;
};

export class Daemon {
	options: Options;
	state!: State;
	version = codeVersion();
	token?: string;
	request?: Request;
	download?: Download;
	api?: Api;
	allowedUsers = new Set<number>();
	polling?: { controller: AbortController; done: Promise<void> };
	links = new Map<string, Link>();
	controls = new Set<Promise<unknown>>();
	stopping = new AbortController();
	stoppedWith?: Promise<number>;
	server?: Server;
	retiring = false;
	/** Why polling fails, while it does. */
	problem?: "unauthorized" | "conflict" | "unreachable";
	/** Login, logout, and stopping, one at a time. */
	lifecycle: Promise<unknown> = Promise.resolve();
	sockets = new Set<Socket>();
	rejected = new Set<string>();
	exit: (code: number) => void = (code) => process.exit(code);

	constructor(options: Options) {
		this.options = options;
	}

	log(step: string, error: unknown, chat?: string) {
		const line = `[${new Date().toISOString()}] ${redact(`telegram: ${step}${chat === undefined ? "" : ` chat ${chat}`}: ${reason(error)}`, this.token)}`;
		(this.options.log ?? console.error)(line);
	}

	/** Makes a change to the state once it is saved. */
	commit(change: (state: State) => void) {
		const next = structuredClone(this.state);
		change(next);
		writeState(this.options.paths.stateFile, next);
		change(this.state);
	}

	/** A chat the bot serves: an allowed user's private chat, or a group where one of them wrote. */
	permitted(chat: string) {
		return this.allowedUsers.has(Number(chat)) || (this.state.chats[chat]?.members ?? []).some((user) => this.allowedUsers.has(user));
	}

	/** An allowed user's message, in any chat, as Milo took them. */
	accepts(message: any) {
		return message?.chat !== undefined && this.allowedUsers.has(message.from?.id);
	}

	notify(chat: string, text: string) {
		if (!this.api || !this.permitted(chat)) return Promise.resolve();
		return this.api("sendMessage", { chat_id: chat, text }).then(
			() => undefined,
			(error) => this.log("send", error, chat),
		);
	}

	readAllowed(): number[] {
		try {
			return JSON.parse(readFileSync(this.options.paths.allowed, "utf8"));
		} catch (error: any) {
			if (error.code !== "ENOENT") throw error;
			return [];
		}
	}

	keepAllowed(users: number[]) {
		const file = this.options.paths.allowed;
		mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
		writeFileSync(`${file}.tmp`, `${JSON.stringify(users)}\n`, { mode: 0o600 });
		renameSync(`${file}.tmp`, file);
		this.allowedUsers = new Set(users);
	}

	readToken() {
		try {
			return readFileSync(this.options.paths.token, "utf8").trim() || undefined;
		} catch (error: any) {
			if (error.code !== "ENOENT") throw error;
		}
	}

	async start() {
		const { paths } = this.options;
		mkdirSync(paths.state, { recursive: true, mode: 0o700 });
		chmodSync(paths.state, 0o700);
		this.lock();
		this.state = readState(paths.stateFile, this.options.entry);
		this.commit(() => undefined);
		this.allowedUsers = new Set(this.readAllowed());
		await this.listen();
		const token = this.readToken();
		if (token) this.startBot(token);
		this.drain();
		// Turns that ran when the daemon before this one stopped: shown if they still run, else told of if they were cut off.
		for (const [chat, each] of Object.entries(this.state.chats)) if (each.running && !each.inflight && this.permitted(chat)) void this.connect(chat).catch((error) => this.log("connect", error, chat));
	}

	/** One daemon at a time: the PID file of a live one stops another. */
	lock() {
		const file = this.options.paths.lock;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const fd = openSync(file, "wx", 0o600);
				writeFileSync(fd, String(process.pid));
				closeSync(fd);
				return;
			} catch (error: any) {
				if (error.code !== "EEXIST") throw error;
				const pid = Number(readFileSync(file, "utf8"));
				let alive = false;
				try {
					alive = pid > 0 && pid !== process.pid && (process.kill(pid, 0), true);
				} catch (e: any) {
					alive = e.code === "EPERM";
				}
				if (alive) throw new Error(`Another daemon (PID ${pid}) is running.`);
				rmSync(file, { force: true });
			}
		}
		throw new Error(`Cannot take ${file}.`);
	}

	unlock() {
		try {
			if (Number(readFileSync(this.options.paths.lock, "utf8")) === process.pid) rmSync(this.options.paths.lock, { force: true });
		} catch {}
	}

	startBot(token: string) {
		const base = this.options.apiBase;
		this.token = token;
		this.request = requester(token, base);
		this.download = downloader(token, base);
		this.api = apiOf(this.request);
		const bot = token.split(":")[0]!;
		// Another bot's update IDs are its own.
		if (this.state.bot !== bot) this.commit((state) => ((state.offset = 0), (state.bot = bot), (state.pending = [])));
		const controller = new AbortController();
		this.problem = undefined;
		this.polling = { controller, done: this.poll(controller.signal) };
	}

	async stopBot() {
		const polling = this.polling;
		this.polling = undefined;
		polling?.controller.abort();
		await polling?.done;
		this.token = this.request = this.download = this.api = this.problem = undefined;
	}

	/**
	 * Polls until stopped. A token Telegram rejects (401) stops it until the next login; other failures, as another
	 * process polling the bot (409) or no network, are tried again after a wait that doubles up to a minute. `problem`
	 * says which, for `/telegram`.
	 */
	async poll(signal: AbortSignal) {
		const api = this.api!;
		let wait = 2000;
		while (!signal.aborted) {
			try {
				const updates = await api("getUpdates", { offset: this.state.offset + 1, timeout: 50, allowed_updates: ["message"] }, signal);
				this.problem = undefined;
				wait = 2000;
				if (!signal.aborted) this.accept(updates);
			} catch (error: any) {
				if (signal.aborted) break;
				if (error?.code === 401) {
					this.problem = "unauthorized";
					return this.log("poll", `${reason(error)}; stopped until /telegram login`);
				}
				this.problem = error?.code === 409 ? "conflict" : "unreachable";
				this.log("poll", `${reason(error)}; again in ${wait / 1000} s`);
				await delay(wait, undefined, { signal }).catch(() => undefined);
				wait = Math.min(wait * 2, 60000);
			}
		}
	}

	/** Saves the updates of allowed chats with their offset, before the next poll confirms them to Telegram. */
	accept(updates: Update[]) {
		this.commit((state) => {
			for (const update of updates) {
				if (update.update_id <= state.offset) continue;
				state.offset = update.update_id;
				if (!this.accepts(update.message)) continue;
				state.pending.push({ update_id: update.update_id, message: update.message });
				const chat = String(update.message.chat.id);
				const from: number = update.message.from.id;
				if (chat !== String(from) && !state.chats[chat]?.members?.includes(from)) (state.chats[chat] ??= {}).members = [...(state.chats[chat]?.members ?? []), from];
			}
		});
		this.drain();
	}

	/** Answers the commands, and starts the work of each chat with messages to send. */
	drain() {
		if (this.stopping.signal.aborted) return;
		for (const update of [...this.state.pending]) {
			// One a command before it (/stop) took away is not answered.
			if (!COMMANDS.has(commandOf(update.message)) || !this.state.pending.includes(update)) continue;
			// Nor one of a user removed since.
			if (!this.allowedUsers.has(update.message.from?.id)) {
				this.commit((state) => (state.pending = state.pending.filter((each) => each.update_id !== update.update_id)));
				continue;
			}
			this.commit((state) => (state.pending = state.pending.filter((each) => each.update_id !== update.update_id)));
			this.track(this.command(update).catch((error) => this.log("command", error, chatOfUpdate(update))));
		}
		const chats = new Set([...this.state.pending.map(chatOfUpdate), ...Object.keys(this.state.chats).filter((chat) => this.state.chats[chat]!.inflight)]);
		for (const chat of chats) {
			const link = this.link(chat);
			if (link.worker || !this.permitted(chat)) continue;
			let failed = false;
			link.worker = this.work(chat)
				.catch((error) => ((failed = true), this.log("work", error, chat)))
				.finally(() => {
					link.worker = undefined;
					this.idleLater(chat);
					// Work that failed, as when pd does not start, is tried again a little later.
					if (failed) setTimeout(() => this.drain(), 5000).unref();
					else this.drain();
				});
		}
	}

	track(work: Promise<unknown>) {
		this.controls.add(work);
		void work.finally(() => this.controls.delete(work));
	}

	link(chat: string): Link {
		let link = this.links.get(chat);
		if (!link) this.links.set(chat, (link = { running: false, quiet: 0, stops: 0, waiters: new Set() }));
		return link;
	}

	/** Sends the chat's messages to its Session one by one, and does `/new` once the turn before it ended. */
	async work(chat: string) {
		if (this.state.chats[chat]?.inflight) await this.reconcile(chat);
		while (!this.stopping.signal.aborted) {
			const update = this.state.pending.find((each) => chatOfUpdate(each) === chat);
			if (!update) break;
			// A user removed since is not heard.
			if (!this.allowedUsers.has(update.message.from?.id)) {
				this.commit((state) => (state.pending = state.pending.filter((each) => each.update_id !== update.update_id)));
				continue;
			}
			if (commandOf(update.message) === "/new") await this.renew(chat, update);
			else await this.deliver(chat, update);
		}
	}

	/** A message into the chat's Session: a turn of its own when the Session is idle, else into the running turn. */
	async deliver(chat: string, update: Update) {
		this.commit((state) => {
			state.pending = state.pending.filter((each) => each.update_id !== update.update_id);
			(state.chats[chat] ??= {}).inflight = update;
		});
		const link = this.link(chat);
		const stops = link.stops;
		try {
			const rpc = await this.connect(chat);
			// Not after a /stop sent, or the sender's removal, while the connection opened.
			if (link.stops === stops && this.allowedUsers.has(update.message.from?.id)) await rpc.request("prompt", { message: promptFor(update.message, "user-message", { via: "telegram" }), streamingBehavior: "steer" });
		} catch (error: any) {
			// One the Session may have taken stays in flight, to be looked for in it: by the next daemon after a stop.
			if (this.stopping.signal.aborted) return;
			if (error.unanswered) return this.reconcile(chat);
			this.log("deliver", error, chat);
			await this.notify(chat, failureText(chat, "failed"));
		}
		this.commit((state) => delete state.chats[chat]?.inflight);
	}

	/**
	 * A message sent without pd's confirmation, as by the daemon before this one: once the Session is idle, so that it
	 * took what it was given, sent again unless the Session has it.
	 */
	async reconcile(chat: string) {
		const update = this.state.chats[chat]?.inflight;
		if (!update) return;
		const link = this.link(chat);
		const stops = link.stops;
		const rpc = await this.connect(chat);
		if (!(await this.idle(chat))) return;
		// Withdrawn by /stop meanwhile.
		if (link.stops !== stops) return void this.commit((state) => delete state.chats[chat]?.inflight);
		const marker = `<user-message via="telegram" chat_id="${chat}" message_id="${update.message.message_id}">`;
		const { entries } = await rpc.request("get_entries", {}, 60000);
		const found = entries.some((entry: any) => entry.type === "message" && entry.message?.role === "user" && textOf(entry.message.content).startsWith(marker));
		if (link.stops !== stops) return;
		this.commit((state) => {
			delete state.chats[chat]?.inflight;
			if (!found) state.pending.unshift(update);
		});
	}

	/** `/new`: once the running turn ended, a new main Agent for the chat's entry, which later messages go to. */
	async renew(chat: string, update: Update) {
		const link = this.link(chat);
		if (link.rpc || link.connecting) {
			await this.connect(chat);
			if (!(await this.idle(chat))) return;
		}
		let failure: unknown;
		const stops = link.stops;
		try {
			await this.disconnect(chat);
			// Withdrawn by /stop meanwhile, or of a user removed meanwhile.
			if (!this.state.pending.includes(update)) return;
			if (!this.allowedUsers.has(update.message.from?.id)) return void this.commit((state) => (state.pending = state.pending.filter((each) => each.update_id !== update.update_id)));
			await this.connect(chat, true);
		} catch (error) {
			failure = error;
		}
		if (this.stopping.signal.aborted) return;
		this.commit((state) => (state.pending = state.pending.filter((each) => each.update_id !== update.update_id)));
		if (failure) this.log("new", failure, chat);
		// A /stop while the new main Agent was made has said what the chat hears.
		if (link.stops !== stops) return;
		await this.notify(chat, failure ? failureText(chat, "renewFailed") : TEXTS.renewed);
	}

	/** Resolves once the chat's Session runs no turn, with false when the daemon stops first. */
	idle(chat: string): Promise<boolean> {
		const link = this.link(chat);
		if (this.stopping.signal.aborted) return Promise.resolve(false);
		if (!link.running) return Promise.resolve(true);
		return new Promise((resolve) => link.waiters.add((stopped) => resolve(!stopped)));
	}

	/** The chat's connection, opened if there is none; `fresh` opens a new main Agent for the entry. */
	connect(chat: string, fresh = false): Promise<Rpc> {
		const link = this.link(chat);
		if (link.rpc && !fresh) return Promise.resolve(link.rpc);
		if (link.connecting && !fresh) return link.connecting;
		const connecting = (async () => {
			const { pd, env, hostArgs, entry } = this.options;
			let rpc!: Rpc;
			let state: any;
			// pd can give up on a host that is slow to start, which then runs: tried again, it connects to that host. Only for
			// an entry's Session that exists: a new one, as of /new or a first message, could be made twice.
			const retries = fresh || !hasMain(`${entry}:${chat}`, env) ? 1 : this.options.connectAttempts;
			for (let attempt = 1; ; attempt++) {
				if (this.stopping.signal.aborted) throw new Error("The daemon is stopping.");
				const each: Rpc = new Rpc(pd, ["main", "--name", `${entry}:${chat}`, ...(fresh ? ["--new"] : []), "--mode", "rpc", ...hostArgs], { cwd: env.HOME ?? homedir(), env }, (event) => this.event(chat, each, event));
				rpc = each;
				try {
					state = await rpc.request("get_state", {}, 120000);
					break;
				} catch (error) {
					const exited = rpc.ended;
					await rpc.close();
					const failure = new Error(`${reason(error)}${rpc.stderr.trim() ? `: ${rpc.stderr.trim().split("\n").at(-1)}` : ""}`);
					// Only pd's exit: not a refusal, nor a Session that does not answer.
					if (attempt >= retries || !exited || !(error as any).unanswered || this.stopping.signal.aborted) throw failure;
					this.log("connect", failure, chat);
					await delay(this.options.retryMs, undefined, { signal: this.stopping.signal }).catch(() => undefined);
				}
			}
			if (this.stopping.signal.aborted) {
				await rpc.close();
				throw new Error("The daemon is stopping.");
			}
			link.rpc = rpc;
			void rpc.closed.then(async () => {
				if (link.rpc !== rpc) return;
				link.rpc = undefined;
				// Not idle: a turn that went on without the connection is shown again, or told of, once connected again.
				this.stopShowing(chat, false);
				// Cut off during a turn, as with its host: connected again, to show the turn or tell of its end.
				for (let wait = 1000; !this.stopping.signal.aborted && this.state.chats[chat]?.running && !link.rpc; wait = Math.min(wait * 2, 60000)) {
					await delay(wait);
					if (this.stopping.signal.aborted || link.rpc) return;
					if (await this.connect(chat).then(() => true, (error) => (this.log("connect", error, chat), false))) return;
				}
			});
			if (state.isStreaming) this.begin(chat);
			else {
				// Idle: what waited for the turn before goes on.
				void this.stopShowing(chat);
				if (this.state.chats[chat]?.running) await this.missed(chat, rpc);
			}
			this.idleLater(chat);
			return rpc;
		})();
		link.connecting = connecting;
		return connecting.finally(() => {
			if (link.connecting === connecting) link.connecting = undefined;
		});
	}

	async disconnect(chat: string) {
		const link = this.link(chat);
		const rpc = link.rpc;
		link.rpc = undefined;
		clearTimeout(link.idle);
		await Promise.all([this.stopShowing(chat), rpc?.close()]);
	}

	/** Closes the connection of a Session that ran no turn for a while, which lets its host exit when it idles. */
	idleLater(chat: string) {
		const link = this.link(chat);
		clearTimeout(link.idle);
		if (!link.rpc || link.running) return;
		link.idle = setTimeout(() => {
			const busy = link.running || link.worker || this.state.pending.some((each) => chatOfUpdate(each) === chat) || this.state.chats[chat]?.inflight;
			if (!busy) void this.disconnect(chat);
		}, this.options.idleMs);
		link.idle.unref();
	}

	event(chat: string, rpc: Rpc, event: any) {
		const link = this.link(chat);
		if (link.rpc !== rpc && link.connecting === undefined) return;
		if (event.type === "agent_start") this.begin(chat);
		if (event.type === "message_end" && event.message?.role === "assistant") link.last = event.message;
		const text = link.status?.update(event);
		if (text) link.progress?.update(text);
		if (event.type === "agent_settled") this.end(chat);
	}

	/** Typing and the progress message, while a turn runs. */
	begin(chat: string) {
		const link = this.link(chat);
		if (link.running) return;
		link.running = true;
		link.last = undefined;
		link.stopped = false;
		link.quiet = 0;
		clearTimeout(link.idle);
		// The typing deadline of the turn, kept across daemons and connections.
		if (!this.state.chats[chat]?.running || !this.state.chats[chat]?.typingUntil) this.commit((state) => Object.assign((state.chats[chat] ??= {}), { running: true, typingUntil: Date.now() + this.options.typingMaxMs }));
		if (this.api && this.permitted(chat)) {
			const api = this.api;
			const typing = () => void api("sendChatAction", { chat_id: chat, action: "typing" }).catch((error) => this.log("typing", error, chat));
			// Not for ever, as for a turn whose end the daemon does not hear of: the progress message stays.
			const until = this.state.chats[chat]!.typingUntil!;
			if (Date.now() < until) {
				typing();
				link.typing = setInterval(() => (Date.now() < until ? typing() : clearInterval(link.typing)), 4500);
			}
			link.status = new ProgressState();
			link.progress = new ProgressReporter(api, chat, (error) => this.log("progress", error, chat), this.options.progressDelay);
		}
		// A turn whose host went away ends without its events; the Session says it runs no turn.
		link.check = setInterval(() => void this.stillRunning(chat).catch((error) => this.log("check", error, chat)), this.options.checkMs);
	}

	async stillRunning(chat: string) {
		const link = this.link(chat);
		const rpc = link.rpc;
		if (!rpc || !link.running) return;
		const state = await rpc.request("get_state").catch(() => undefined);
		if (!state || link.rpc !== rpc || !link.running) return;
		// Twice, as a turn that ends settles after it stops streaming.
		link.quiet = state.isStreaming ? 0 : link.quiet + 1;
		if (link.quiet >= 2) {
			this.stopShowing(chat);
			await this.missed(chat, rpc);
		}
	}

	/** No more typing or progress message for the turn, which ended unless `idle` is false. */
	stopShowing(chat: string, idle = true) {
		const link = this.link(chat);
		link.running = false;
		clearInterval(link.check);
		link.check = undefined;
		if (idle) {
			for (const waiter of link.waiters) waiter(this.stopping.signal.aborted);
			link.waiters.clear();
		}
		return this.hide(chat);
	}

	/** Stops typing and removes the progress message. */
	hide(chat: string) {
		const link = this.link(chat);
		clearInterval(link.typing);
		link.typing = undefined;
		const progress = link.progress;
		link.progress = link.status = undefined;
		return progress?.finish();
	}

	/** The end of a turn: the chat is told when it failed after Pi's retries, or was cut off. */
	end(chat: string) {
		const link = this.link(chat);
		if (!link.running) return;
		const { last, stopped } = link;
		this.stopShowing(chat);
		this.commit((state) => (delete state.chats[chat]?.running, delete state.chats[chat]?.typingUntil));
		if (last) void this.tell(chat, last, stopped);
		this.idleLater(chat);
	}

	/** A turn that ran when last seen and runs no more: told of as if seen to end. */
	async missed(chat: string, rpc: Rpc) {
		const { messages } = await rpc.request("get_messages", {}, 60000);
		const last = [...messages].reverse().find((message: any) => ["assistant", "user", "toolResult"].includes(message.role));
		const { stopped } = this.link(chat);
		this.commit((state) => (delete state.chats[chat]?.running, delete state.chats[chat]?.typingUntil));
		return this.tell(chat, last, stopped);
	}

	/**
	 * What the chat hears of a turn by its last message: a failure after Pi's retries, or a cut, as a host that went away
	 * leaves a turn, without its reply or aborted but not by /stop.
	 */
	tell(chat: string, last: any, stopped?: boolean) {
		if (last?.role === "assistant" && last.stopReason === "error") {
			this.log("run", last.errorMessage || "Pi request failed", chat);
			return this.notify(chat, failureText(chat, "failed"));
		}
		if (last?.role === "assistant" && last.stopReason !== "toolUse" && (last.stopReason !== "aborted" || stopped)) return;
		this.log("run", "interrupted", chat);
		return this.notify(chat, TEXTS.interrupted);
	}

	async command(update: Update) {
		const chat = chatOfUpdate(update);
		const command = commandOf(update.message);
		const link = this.link(chat);
		if (command === "/ping") return this.notify(chat, TEXTS.pong);
		// Telegram sends /start when a chat opens the bot: help, without a turn.
		if (command === "/help" || command === "/start") return this.notify(chat, HELP);
		if (command === "/status") {
			const state = link.rpc ? await link.rpc.request("get_state").catch(() => undefined) : undefined;
			const session = state?.sessionId ?? (await run(this.options.pd, ["main", "--name", `${this.options.entry}:${chat}`, "--id"], { env: this.options.env, cwd: this.options.env.HOME ?? homedir() }).then(({ stdout }) => stdout.trim(), () => undefined));
			const queued = this.state.pending.filter((each) => chatOfUpdate(each) === chat).length + (state?.pendingMessageCount ?? 0);
			return this.notify(chat, `状态: ${link.running ? "运行中" : "空闲"}\n会话: ${session || "尚未开始"}\n排队消息: ${queued}`);
		}
		if (command === "/logs") {
			// The service's log, of every chat: in a private chat only; a group gets no answer.
			if (update.message.chat.type !== "private") return;
			const file = this.options.paths.log;
			const text = existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(-20).join("\n").slice(-3500) : "";
			return this.notify(chat, text.trim() ? text : TEXTS.noLogs);
		}
		if (command === "/restart") {
			await this.notify(chat, TEXTS.restarting);
			void this.shutdown(RESTART);
			return;
		}
		// /stop: the chat's messages not sent yet, those its turn has not taken yet, and the turn.
		this.commit((state) => {
			state.pending = state.pending.filter((each) => chatOfUpdate(each) !== chat);
			delete state.chats[chat]?.inflight;
		});
		link.stops++;
		await link.connecting?.catch(() => undefined);
		// A turn that went on while the connection was down is stopped too.
		if (!link.rpc && this.state.chats[chat]?.running) await this.connect(chat).catch((error) => this.log("stop", error, chat));
		let stopped = !this.state.chats[chat]?.running;
		if (link.rpc) {
			link.stopped = true;
			const done = (step: string) => (error: unknown) => (this.log("stop", error, chat), (stopped = false), step);
			stopped = true;
			await link.rpc.request("clear_queue").catch(done("clear_queue"));
			await link.rpc.request("abort").catch(done("abort"));
		}
		// Said only when the Session took the stop, or ran nothing to stop.
		await this.notify(chat, stopped ? TEXTS.stopped : failureText(chat, "stopFailed"));
	}

	/** A Bot API call of the `telegram` tool in the chat: Telegram's answer, and where `getFile` put the file. */
	async call({ chat, method, params = {}, files = {} }: { chat: string; method: string; params?: Record<string, unknown>; files?: Record<string, string> }, signal: AbortSignal) {
		const request = this.request;
		const download = this.download;
		if (!request || !download || !this.permitted(String(chat))) return { failure: "unavailable" };
		if (typeof method !== "string" || !allowedMethod(method)) return { failure: "method" };
		const body = routed(method, params, String(chat));
		let payload: object | FormData = body;
		if (Object.keys(files).length) {
			// Multipart, with the parameters that are not strings as JSON; a file that cannot be read fails the call.
			const form = new FormData();
			for (const [key, value] of Object.entries(body)) form.append(key, typeof value === "string" ? value : JSON.stringify(value));
			for (const [field, path] of Object.entries(files)) form.append(field, new Blob([readFileSync(path)]), basename(path));
			payload = form;
		}
		let result: any;
		let bytes: Uint8Array | undefined;
		try {
			result = await request(method, payload, signal);
			if (result.ok && method.toLowerCase() === "getfile" && result.result?.file_path) bytes = await download(result.result.file_path, signal);
		} catch {
			return { failure: "noAnswer" };
		}
		if (!bytes) return { result };
		const { downloads } = this.options.paths;
		mkdirSync(downloads, { recursive: true, mode: 0o700 });
		// A directory of its own, so that files of one name do not replace each other.
		const downloaded = join(mkdtempSync(join(downloads, "f-")), basename(result.result.file_path));
		writeFileSync(downloaded, bytes, { mode: 0o600, flag: "wx" });
		return { result, downloaded };
	}

	serial<T>(work: () => Promise<T>): Promise<T> {
		const done = this.lifecycle.then(work);
		this.lifecycle = done.catch(() => undefined);
		return done;
	}

	login(token: string) {
		return this.serial(async () => {
			const me = await apiOf(requester(token, this.options.apiBase))("getMe", {});
			if (this.stopping.signal.aborted) throw new Error("The daemon is stopping.");
			await this.stopBot();
			await Promise.all([...this.links.keys()].map((chat) => this.hide(chat)));
			mkdirSync(join(this.options.paths.token, ".."), { recursive: true, mode: 0o700 });
			writeFileSync(this.options.paths.token, token, { mode: 0o600 });
			this.startBot(token);
			return { username: me.username, allowed: [...this.allowedUsers] };
		});
	}

	logout() {
		return this.serial(async () => {
			await this.stopBot();
			await Promise.all([...this.links.keys()].map((chat) => this.hide(chat)));
			rmSync(this.options.paths.token, { force: true });
			this.commit((state) => ((state.offset = 0), (state.pending = [])));
			return {};
		});
	}

	/** Hands over to the code on disk once nothing is being sent, when it differs from this daemon's and loads. */
	retire() {
		const version = codeVersion();
		if (version === this.version || this.rejected.has(version) || this.retiring) return false;
		this.retiring = true;
		this.log("retire", `code ${version} replaces ${this.version} once idle`);
		void (async () => {
			// The work of chats the daemon serves; the next daemon takes over what is saved of the others.
			const busy = () =>
				this.controls.size ||
				this.state.pending.some((each) => this.permitted(chatOfUpdate(each))) ||
				[...this.links.values()].some((link) => link.worker || link.connecting) ||
				Object.entries(this.state.chats).some(([chat, each]) => each.inflight && this.permitted(chat));
			while (!this.stopping.signal.aborted) {
				if (!busy()) {
					const loads = await run(process.execPath, [join(root, "pi", "daemon.ts"), "--check"]).then(
						() => true,
						() => false,
					);
					if (codeVersion() !== version) {
						this.retiring = false;
						return void this.retire();
					}
					if (loads && !busy()) return void this.shutdown(RESTART);
					if (loads) continue;
					this.log("retire", `code ${version} does not load; keeping this daemon`);
					this.rejected.add(version);
					this.retiring = false;
					return;
				}
				await delay(1000);
			}
		})();
		return true;
	}

	async listen() {
		const { socket } = this.options.paths;
		rmSync(socket, { force: true });
		const actions: Record<string, (params: any, signal: AbortSignal) => unknown> = {
			status: () => ({ pid: process.pid, version: this.version, loggedIn: this.token !== undefined, problem: this.problem, allowed: [...this.allowedUsers], entry: this.options.entry, running: [...this.links].filter(([, link]) => link.running).map(([chat]) => chat) }),
			retire: () => ({ retiring: this.retire() }),
			stop: () => ({ stopping: true }),
			login: ({ token }) => {
				if (typeof token !== "string" || !token.trim()) throw new Error("A token is a non-empty string.");
				return this.login(token.trim());
			},
			logout: () => this.logout(),
			allow: ({ user }) => {
				const id = this.user(user);
				const users = this.readAllowed();
				if (!users.includes(id)) this.keepAllowed([...users, id]);
				this.drain();
				return { allowed: this.readAllowed() };
			},
			remove: ({ user }) => {
				const id = this.user(user);
				const users = this.readAllowed();
				if (users.includes(id)) this.keepAllowed(users.filter((each) => each !== id));
				// Chats no longer served show nothing more.
				for (const chat of this.links.keys()) if (!this.permitted(chat)) void this.hide(chat);
				return { removed: users.includes(id), allowed: this.readAllowed() };
			},
			call: (params, signal) => this.call(params, signal),
			// A turn started in a chat's Session, as an Agent's result starts one: shown as the chat's own are.
			turn: ({ chat }) => {
				if (this.permitted(String(chat))) void this.connect(String(chat)).catch((error) => this.log("connect", error, String(chat)));
				return {};
			},
		};
		this.server = createServer((connection: Socket) => {
			if (this.stopping.signal.aborted) return void connection.destroy();
			this.sockets.add(connection);
			connection.on("close", () => this.sockets.delete(connection));
			connection.on("error", () => undefined);
			const controller = new AbortController();
			connection.on("close", () => controller.abort());
			let buffer = "";
			connection.setEncoding("utf8");
			connection.on("data", (text: string) => {
				if (buffer === undefined) return;
				buffer += text;
				const end = buffer.indexOf("\n");
				if (end < 0) {
					if (buffer.length > 1 << 20) connection.destroy();
					return;
				}
				const line = buffer.slice(0, end);
				buffer = undefined as never;
				const work = (async () => {
					const { action, ...params } = JSON.parse(line);
					if (typeof action !== "string" || !Object.hasOwn(actions, action)) throw new Error(`Unknown action: ${action}`);
					const result = await actions[action]!(params, controller.signal);
					connection.end(`${JSON.stringify({ result })}\n`);
					if (action === "stop") void this.shutdown(0);
				})().catch((error) => connection.end(`${JSON.stringify({ error: redact(reason(error), this.token) })}\n`));
				this.track(work);
			});
		});
		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(socket, () => resolve());
		});
		chmodSync(socket, 0o600);
	}

	user(value: unknown) {
		if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error("A Telegram user ID is a positive integer.");
		return value as number;
	}

	/** Stops polling, closes the connections, which leaves their turns running, and exits with `code`. */
	shutdown(code: number): Promise<number> {
		this.stoppedWith ??= (async () => {
			this.stopping.abort();
			await this.serial(() => this.stopBot()).catch(() => undefined);
			await Promise.allSettled([...this.links.keys()].map((chat) => this.disconnect(chat)));
			// The answers being written, as of `stop`, before the socket closes; then the connections left.
			await Promise.race([Promise.allSettled([...this.controls]), delay(5000)]);
			for (const connection of this.sockets) connection.destroy();
			await new Promise((resolve) => (this.server ? this.server.close(resolve) : resolve(undefined)));
			rmSync(this.options.paths.socket, { force: true });
			this.unlock();
			this.exit(code);
			return code;
		})();
		return this.stoppedWith;
	}
}

/** The environment of pd and the hosts it starts: this one's, without a Pi Session's, with Pi's agent directory. */
export function hostEnv(env = process.env): NodeJS.ProcessEnv {
	const result = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("PI_SESSION_")));
	result.PI_CODING_AGENT_DIR ??= join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pi");
	return result;
}

export const HOST_ARGS = [
	"--exclude-tools",
	"questionnaire,message_user",
	"--append-system-prompt",
	join(root, "core", "resources", "milo.md"),
	"--skill",
	join(root, "core", "resources", "telegram"),
	"--extension",
	join(root, "pi", "model-fallback.ts"),
];

if (import.meta.main && !process.argv.includes("--check")) {
	process.title = "pi-telegram";
	const p = paths();
	if (!existsSync(p.enabled)) {
		console.error(`[${new Date().toISOString()}] telegram: start: not enabled (/telegram start)`);
		process.exit(0);
	}
	const env = process.env;
	const daemon = new Daemon({
		paths: p,
		entry: env.PI_TELEGRAM_ENTRY || "telegram",
		apiBase: env.PI_TELEGRAM_API || "https://api.telegram.org",
		pd: env.PI_TELEGRAM_PD || "pd",
		env: hostEnv(env),
		hostArgs: HOST_ARGS,
		idleMs: Number(env.PI_TELEGRAM_IDLE_MS) || 5 * 60_000,
		checkMs: 30_000,
		typingMaxMs: 6 * 60 * 60_000,
		connectAttempts: 4,
		retryMs: 3000,
	});
	for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void daemon.shutdown(0));
	daemon.start().then(
		() => console.error(`[${new Date().toISOString()}] telegram: online; version ${daemon.version}; offset ${daemon.state.offset}`),
		(error) => {
			daemon.log("start", error);
			daemon.unlock();
			process.exit(1);
		},
	);
}
