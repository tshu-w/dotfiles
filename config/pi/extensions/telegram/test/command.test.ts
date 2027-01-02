// The Pi extension in a stand-in for Pi: `/telegram` against a daemon in this process, and which Sessions get the tool.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { paths } from "../pi/control.ts";
import { Daemon, HOST_ARGS, hostEnv } from "../pi/daemon.ts";
import { FakeBot } from "./fake-bot.ts";
import { until } from "./harness.ts";

const { createPiJiti } = createRequire(import.meta.url)("./pi-loader.cjs");
const p = paths();
const bot = new FakeBot("777:command-test-token");
let extension: any;
const exits: number[] = [];

before(async () => {
	mkdirSync(p.state, { recursive: true, mode: 0o700 });
	extension = (await createPiJiti(import.meta.filename).import("../pi/index.ts")).default;
	await bot.start();
});
after(() => bot.stop());

async function daemon() {
	mkdirSync(p.state, { recursive: true, mode: 0o700 });
	const each = new Daemon({ paths: p, entry: "telegram", apiBase: bot.base, pd: "pd", env: hostEnv(), hostArgs: HOST_ARGS, idleMs: 60000, checkMs: 1000, typingMaxMs: 60000, connectAttempts: 1, retryMs: 0, log: () => undefined });
	each.exit = (code) => void exits.push(code);
	await each.start();
	return each;
}

function load() {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, any[]>();
	let active = ["read", "bash", "message_user", "questionnaire"];
	const pi = {
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		getActiveTools: () => active,
		setActiveTools: (names: string[]) => (active = names),
	};
	extension(pi);
	const notes: [string, string][] = [];
	let answer: string | undefined;
	const ctx = (file?: string) => ({
		cwd: "/tmp",
		sessionManager: { getSessionFile: () => file },
		ui: { notify: (text: string, level: string) => notes.push([level, text]), input: async () => answer },
	});
	return {
		tools,
		active: () => active,
		emit: (event: string, file?: string) => Promise.all((handlers.get(event) ?? []).map((handler) => handler({}, ctx(file)))),
		run: async (args: string, input?: string) => {
			answer = input;
			notes.length = 0;
			await commands.get("telegram").handler(args, ctx());
			return notes.slice();
		},
	};
}

test("/telegram manages the daemon's token and allowed users, and says so when it does not run", async () => {
	const pi = load();
	assert.deepEqual(await pi.run(""), [["error", "Telegram 服务未运行。请先用 /telegram start 启动。"]]);
	writeFileSync(p.enabled, "");
	const first = await daemon();
	assert.deepEqual(await pi.run(""), [["info", "Telegram：未登录。允许的用户：无。"]]);
	assert.deepEqual(await pi.run("login", "777:wrong"), [["error", "🔴 登录失败，原令牌未更改。"]]);
	assert.ok(!existsSync(p.token));
	assert.deepEqual(await pi.run("login", bot.token), [["info", "已登录 Telegram：@test_bot。允许列表为空，请用 /telegram allow <用户 ID> 允许用户。"]]);
	assert.equal(readFileSync(p.token, "utf8"), bot.token);
	assert.deepEqual(await pi.run("allow 42"), [["info", "已允许 Telegram 用户 42。"]]);
	assert.deepEqual(await pi.run("remove 7"), [["info", "Telegram 用户 7 不在允许列表中。"]]);
	assert.deepEqual(await pi.run(""), [["info", "Telegram：已登录。允许的用户：42。"]]);
	// A token Telegram rejects: polling stops, and /telegram says why.
	bot.pollRefusal = 401;
	await until(() => first.problem === "unauthorized", "the rejection", 70000);
	assert.deepEqual(await pi.run(""), [["warning", "Telegram：已登录。令牌已失效，已停止接收消息，请用 /telegram login 重新登录。允许的用户：42。"]]);
	bot.pollRefusal = undefined;
	assert.deepEqual(await pi.run("allow x"), [["error", "Usage: /telegram [login|logout|allow <user id>|remove <user id>|start|stop]"]]);
	assert.deepEqual(await pi.run("logout"), [["info", "已退出 Telegram。"]]);
	assert.deepEqual(await pi.run(""), [["info", "Telegram：未登录。允许的用户：42。"]]);
	assert.ok(!existsSync(p.token));
	assert.deepEqual(await pi.run("remove 42"), [["info", "已移除 Telegram 用户 42。"]]);
	assert.deepEqual(await pi.run("stop"), [["info", "Telegram 服务已停止。"]]);
	await until(() => exits.includes(0), "the daemon's exit");
	await first.stoppedWith;
	assert.ok(!existsSync(p.enabled));
	// launchd (a stand-in here) starts the daemon again; /telegram start waits for it.
	const started = pi.run("start");
	await until(() => existsSync(p.enabled), "enabled");
	const second = await daemon();
	assert.deepEqual(await started, [["info", "Telegram 服务已启动。"]]);
	await second.shutdown(0);
});

test("/telegram start that finds no daemon points to its log, in ~ when under the home directory", { timeout: 90000 }, async () => {
	const pi = load();
	assert.ok(!p.log.startsWith(`${homedir()}/`));
	assert.deepEqual(await pi.run("start"), [["error", `🔴 Telegram 服务没有启动。查看 ${p.log}；首次使用请先按 README 加载服务。`]]);
	// Under the home directory, even one given with a trailing slash.
	const saved = process.env.XDG_STATE_HOME, home = process.env.HOME;
	delete process.env.XDG_STATE_HOME;
	process.env.HOME = `${homedir()}/`;
	try {
		assert.deepEqual(await pi.run("start"), [["error", "🔴 Telegram 服务没有启动。查看 ~/.local/state/pi/telegram/daemon.log；首次使用请先按 README 加载服务。"]]);
	} finally {
		if (saved === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = saved;
		process.env.HOME = home;
	}
});

test("the telegram tool is active in a chat's Session only, which goes without message_user and questionnaire", async () => {
	const pi = load();
	const session = join(p.state, "..", "session.jsonl");
	writeFileSync(session, "");
	writeFileSync(p.stateFile, JSON.stringify({ entry: "telegram", offset: 0, pending: [], chats: {} }));
	writeFileSync(p.enabled, "");
	const agents = join(process.env.XDG_STATE_HOME!, "pi", "agents");
	mkdirSync(agents, { recursive: true });
	writeFileSync(join(agents, "main.json"), JSON.stringify({ main: "/elsewhere.jsonl", "telegram:42": session, "telegram-next:43": "/other.jsonl" }));
	await pi.emit("session_start", "/elsewhere.jsonl");
	assert.deepEqual(pi.active(), ["read", "bash", "message_user", "questionnaire"]);
	await assert.rejects(pi.tools.get("telegram").execute("id", { method: "sendMessage" }, undefined, undefined, { cwd: "/tmp", sessionManager: { getSessionFile: () => "/elsewhere.jsonl" } }), { message: "Telegram is not available in this session." });
	await pi.emit("before_agent_start", session);
	assert.deepEqual(pi.active(), ["read", "bash", "telegram"]);
	const ctx = { cwd: "/tmp", sessionManager: { getSessionFile: () => session } };
	await assert.rejects(pi.tools.get("telegram").execute("id", { method: "getUpdates" }, undefined, undefined, ctx), { message: "This Bot API method is not available." });
	// No daemon: the tool is not available.
	await assert.rejects(pi.tools.get("telegram").execute("id", { method: "sendMessage" }, undefined, undefined, ctx), { message: "Telegram is not available in this session." });
	assert.equal(pi.tools.get("telegram").defaultActive, false);
	// The model sees pi-domo's tool: its description and parameters, word for word.
	const tool = pi.tools.get("telegram");
	assert.equal(tool.description, "Call the Telegram Bot API in the current chat: send and edit messages, upload files, or download attachments.");
	assert.deepEqual(JSON.parse(JSON.stringify(tool.parameters)), {
		type: "object",
		required: ["method"],
		properties: {
			method: { type: "string", description: "Bot API method name" },
			params: { type: "object", additionalProperties: {}, description: "Bot API parameters as a JSON object; `chat_id` is set to the current chat" },
			files: { type: "object", additionalProperties: { type: "string" }, description: "Local files to upload (relative or absolute paths), keyed by Bot API field name or `attach://` name" },
		},
	});
	assert.equal(tool.promptSnippet, undefined);
	await pi.emit("session_start", "/other.jsonl");
	assert.deepEqual(pi.active(), ["read", "bash"]);
	// Disabled, the chat's Session is no chat's.
	await pi.emit("before_agent_start", session);
	assert.deepEqual(pi.active(), ["read", "bash", "telegram"]);
	rmSync(p.enabled);
	await pi.emit("before_agent_start", session);
	assert.deepEqual(pi.active(), ["read", "bash"]);
});
