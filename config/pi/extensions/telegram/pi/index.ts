// Telegram for Pi: the `telegram` tool in a chat's Session, whose Bot API calls the daemon (`daemon.ts`) makes with the
// token it alone holds, and `/telegram`, which manages the daemon, its token, and the users it answers.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Type } from "typebox";
import { allowed, FAILURES, routed, toUser } from "../core/methods.ts";
import { chatOf, control, notRunning, paths } from "./control.ts";

const run = promisify(execFile);
export const TOOL = "telegram";
/** The tools a chat's Session goes without: it says what it says to the user with `telegram`, and has no dialogs. */
const EXCLUDED = ["message_user", "questionnaire"];
/** The daemon's launchd job (`dev.pi-telegram.bot.plist`). */
const LABEL = "dev.pi-telegram.bot";
const ACTIONS = ["login", "logout", "allow", "remove", "start", "stop"];
const USAGE = "Usage: /telegram [login|logout|allow <user id>|remove <user id>|start|stop]";
const NOT_RUNNING = "Telegram 服务未运行。请先用 /telegram start 启动。";
/** Why the daemon does not get messages, as its status says. */
const PROBLEMS = {
	unauthorized: "令牌已失效，已停止接收消息，请用 /telegram login 重新登录。",
	conflict: "另有程序在接收这个 bot 的消息，正在等待重试。",
	unreachable: "暂时连不上 Telegram，正在等待重试。",
};

export default function telegram(pi: ExtensionAPI) {
	/** The chat of the current Session, as its main Agent's entry names it. */
	const chatIn = (ctx: ExtensionContext) => chatOf(ctx.sessionManager.getSessionFile());
	const activate = (ctx: ExtensionContext) => {
		const chat = chatIn(ctx);
		const current = pi.getActiveTools();
		const active = current.filter((name) => name !== TOOL && !(chat !== undefined && EXCLUDED.includes(name)));
		const next = chat === undefined ? active : [...active, TOOL];
		if (next.length !== current.length || next.some((name) => !current.includes(name))) pi.setActiveTools(next);
		return chat;
	};

	pi.registerTool({
		name: TOOL,
		label: "Telegram",
		description: "Call the Telegram Bot API in the current chat: send and edit messages, upload files, or download attachments.",
		// Maps as pi-domo's schema builders write them, with `additionalProperties`.
		parameters: Type.Object({
			method: Type.String({ description: "Bot API method name" }),
			params: Type.Optional(Type.Unsafe<Record<string, unknown>>({ type: "object", additionalProperties: {}, description: "Bot API parameters as a JSON object; `chat_id` is set to the current chat" })),
			files: Type.Optional(Type.Unsafe<Record<string, string>>({ type: "object", additionalProperties: { type: "string" }, description: "Local files to upload (relative or absolute paths), keyed by Bot API field name or `attach://` name" })),
		}),
		defaultActive: false,
		async execute(_id, { method, params = {}, files = {} }, signal, _update, ctx) {
			const chat = chatIn(ctx);
			if (chat === undefined) throw new Error(FAILURES.unavailable);
			if (!allowed(method)) throw new Error(FAILURES.method);
			// Read by the daemon, where the Session's tools read them.
			const absolute = Object.fromEntries(Object.entries(files).map(([field, path]) => [field, isAbsolute(path) ? path : resolve(ctx.cwd, path)]));
			let answer: any;
			try {
				answer = await control("call", { chat, method, params, files: absolute }, { timeout: 15 * 60_000, signal });
			} catch (error) {
				if (signal?.aborted) throw error;
				throw new Error(notRunning(error) ? FAILURES.unavailable : (error as Error).message);
			}
			if (answer.failure) throw new Error(FAILURES[answer.failure as keyof typeof FAILURES] ?? FAILURES.unavailable);
			const text = JSON.stringify(answer.result);
			if (!answer.result.ok) throw new Error(text);
			const said = toUser(method, routed(method, params, chat), answer.result.result);
			return { content: [{ type: "text", text: answer.downloaded ? `${text}\nDownloaded to: ${answer.downloaded}` : text }], details: said === undefined ? {} : { toUser: { text: said } } };
		},
	});

	pi.on("session_start", (_event, ctx) => {
		activate(ctx);
		// The daemon hands over to newer code on disk once idle.
		void control("retire", {}, { timeout: 5000 }).catch(() => undefined);
	});
	pi.on("before_agent_start", (_event, ctx) => void activate(ctx));
	// A turn the chat did not start, as an Agent's result starts one, shows its progress there too.
	pi.on("agent_start", (_event, ctx) => {
		const chat = chatIn(ctx);
		if (chat !== undefined) void control("turn", { chat }, { timeout: 5000 }).catch(() => undefined);
	});

	pi.registerCommand("telegram", {
		description: "Log in to Telegram with a bot token, log out, allow and remove users, or start and stop the bot",
		getArgumentCompletions: (prefix) => ACTIONS.filter((action) => action.startsWith(prefix.trim())).map((action) => ({ value: action, label: action })),
		handler: async (args, ctx) => {
			const [action = "", id, ...rest] = args.trim().split(/\s+/);
			try {
				if (action === "" && id === undefined) {
					const { loggedIn, allowed, problem } = await control("status");
					ctx.ui.notify(`Telegram：${loggedIn ? "已登录" : "未登录"}。${PROBLEMS[problem as keyof typeof PROBLEMS] ?? ""}允许的用户：${allowed.length ? allowed.join("、") : "无"}。`, problem ? "warning" : "info");
				} else if (action === "login" && id === undefined) {
					await control("status");
					const token = (await ctx.ui.input("请输入 Telegram Bot 令牌"))?.trim();
					if (!token) return;
					try {
						const { username, allowed } = await control("login", { token });
						ctx.ui.notify(`已登录 Telegram：@${username}。${allowed.length ? "" : "允许列表为空，请用 /telegram allow <用户 ID> 允许用户。"}`, "info");
					} catch {
						ctx.ui.notify("🔴 登录失败，原令牌未更改。", "error");
					}
				} else if (action === "logout" && id === undefined) {
					await control("logout");
					ctx.ui.notify("已退出 Telegram。", "info");
				} else if ((action === "allow" || action === "remove") && id !== undefined && /^\d+$/.test(id) && !rest.length) {
					const user = Number(id);
					if (action === "allow") {
						await control("allow", { user });
						ctx.ui.notify(`已允许 Telegram 用户 ${user}。`, "info");
					} else {
						const { removed } = await control("remove", { user });
						ctx.ui.notify(removed ? `已移除 Telegram 用户 ${user}。` : `Telegram 用户 ${user} 不在允许列表中。`, "info");
					}
				} else if (action === "start" && id === undefined) {
					const p = paths();
					mkdirSync(p.state, { recursive: true, mode: 0o700 });
					writeFileSync(p.enabled, "", { mode: 0o600 });
					await run("launchctl", ["kickstart", `gui/${process.getuid!()}/${LABEL}`]).catch(() => undefined);
					for (let i = 0; i < 60; i++) {
						if (await control("status", {}, { timeout: 2000 }).then(() => true, () => false)) return ctx.ui.notify("Telegram 服务已启动。", "info");
						await delay(250);
					}
					const rel = relative(homedir(), p.log), log = rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? `~${sep}${rel}` : p.log;
					ctx.ui.notify(`🔴 Telegram 服务没有启动。查看 ${log}；首次使用请先按 README 加载服务。`, "error");
				} else if (action === "stop" && id === undefined) {
					rmSync(paths().enabled, { force: true });
					await control("stop").catch((error) => {
						if (!notRunning(error)) throw error;
					});
					ctx.ui.notify("Telegram 服务已停止。", "info");
				} else ctx.ui.notify(USAGE, "error");
			} catch (error) {
				ctx.ui.notify(notRunning(error) ? NOT_RUNNING : `🔴 ${(error as Error).message}`, "error");
			}
		},
	});
}
