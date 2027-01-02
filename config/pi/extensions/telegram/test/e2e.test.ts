// End to end: the fake Bot API, the daemon, real `pd` hosts with this plugin's extension, and the fake model.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { TOKEN, until, World } from "./harness.ts";

let world: World | undefined;
afterEach(async (t) => {
	// What went on, for a test that failed.
	if (world && (t as any).passed === false) console.error(JSON.stringify({ log: world.log, calls: world.bot.calls.map((each) => [each.method, each.body]), requests: world.requests().map((each) => each.messages), host: (() => { try { return readFileSync(join(world.base, "agents", "host.log"), "utf8").slice(-3000); } catch { return ""; } })() }, null, 1));
	await world?.close();
	world = undefined;
});

const call = (name: string, args: object) => `call:${JSON.stringify({ name, arguments: args })}`;
const userTexts = (w: World, chat = "42") => w.entries(chat).filter((entry) => entry.type === "message" && entry.message.role === "user").map((entry) => entry.message.content.map((part: any) => part.text).join(""));
const toolResults = (w: World, name: string, chat = "42") => w.entries(chat).filter((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === name).map((entry) => entry.message);

test("a message reaches the chat's main Agent, which replies with the telegram tool", async () => {
	world = new World();
	await world.start();
	const message = world.bot.send(call("telegram", { method: "sendMessage", params: { text: "hi from Milo", chat_id: 7 } }));
	await until(() => world!.bot.sent("hi from Milo").length, "the reply");
	await until(() => toolResults(world!, "telegram").length, "the tool result");
	const [reply] = world.bot.sent("hi from Milo");
	assert.equal(reply!.body.chat_id, "42");
	// Stored as the model reads it: one element, of the user's message.
	assert.deepEqual(userTexts(world), [`<user-message via="telegram" chat_id="42" message_id="${message.message_id}">\n${call("telegram", { method: "sendMessage", params: { text: "hi from Milo", chat_id: 7 } })}\n</user-message>`]);
	const [result] = toolResults(world, "telegram");
	assert.equal(result.isError, false);
	assert.deepEqual(result.details, { toUser: { text: "hi from Milo" } });
	assert.match(result.content[0].text, /^\{"ok":true,"result":\{"message_id":\d+/);
	// The Session's tools: telegram, without message_user or questionnaire; Milo's prompt and the telegram skill.
	const request = world.requests().at(-1)!;
	assert.ok(request.tools.includes("telegram"));
	assert.ok(!request.tools.includes("message_user") && !request.tools.includes("questionnaire"));
	assert.match(JSON.stringify(request.sections), /You are Milo, the user's personal assistant/);
	assert.match(JSON.stringify(request.sections), /<name>telegram<\/name>/);
	assert.ok(world.bot.of("sendChatAction").length >= 1);
	assert.ok(world.mains()["telegram:42"]);
});

test("Milo's Session goes on, even when pd gives up on the host it starts for it", async () => {
	world = new World();
	// Milo's way: `pd main --mode json` per message, which leaves the entry's Session, with no host once it idles out.
	const { execFileSync } = await import("node:child_process");
	execFileSync("pd", ["main", "--name", "telegram:42", "--mode", "json", "from Milo"], { cwd: world.env.HOME, env: world.env, stdio: "ignore" });
	const milo = world.mains()["telegram:42"];
	for (const pid of world.hosts()) if (pid > 1) process.kill(pid, "SIGTERM");
	await until(() => world!.hosts().length === 0, "Milo's host's exit");
	// pd, the first time, starts the host but gives up on it, as when the host answers its status late.
	const pd = join(world.base, "pd-once");
	const runtime = join(world.base, "agents", "runtime");
	const first = join(world.base, "first-host");
	writeFileSync(pd, `#!/bin/sh\nif [ ! -e '${first}' ]; then pd "$@" </dev/null >/dev/null 2>&1 & i=0; while [ $i -lt 400 ] && ! ls '${runtime}'/h-*.sock >/dev/null 2>&1; do sleep 0.05; i=$((i+1)); done; ls '${runtime}' | sed -n 's/^h-\\([0-9]*\\)\\.sock$/\\1/p' > '${first}'; kill $! 2>/dev/null; echo 'Host status timed out' >&2; exit 1; fi\nexec pd "$@"\n`, { mode: 0o755 });
	await world.start({ pd });
	world.bot.send(call("telegram", { method: "sendMessage", params: { text: "back" } }));
	await until(() => world!.bot.sent("back").length, "the reply");
	assert.equal(world.mains()["telegram:42"], milo);
	assert.match(userTexts(world)[0]!, /^from Milo/);
	assert.ok(world.log.some((line) => line.includes("telegram: connect chat 42: ") && line.includes("Host status timed out")));
	assert.equal(world.bot.sent("🔴 处理失败。请重新发送，或用 /logs 查看错误。").length, 0);
	// The host the first pd started, and the message once.
	assert.deepEqual(world.hosts(), [Number(readFileSync(first, "utf8").trim())]);
	assert.equal(userTexts(world).filter((text) => text.startsWith("<user-message")).length, 1);
});

test("a message while a turn runs goes into that turn; typing and the progress message show meanwhile", async () => {
	world = new World();
	await world.start();
	world.bot.send("hold first");
	await until(() => world!.bot.of("sendMessage").some((each) => each.body.text?.startsWith("✨")), "the progress message");
	world.bot.send("second");
	const daemon = world.daemons[0]!;
	await until(() => daemon.state.offset >= 2 && daemon.state.pending.length === 0 && !daemon.state.chats["42"]?.inflight, "the steer");
	world.release();
	await until(() => world!.bot.of("deleteMessage").length, "the progress message's removal");
	const [first] = world.requests();
	const last = world.requests().at(-1)!;
	assert.equal(first!.messages.length, 1);
	assert.deepEqual(last.messages.map((each) => each.role), ["user", "assistant", "user"]);
	assert.match(last.messages[2]!.text, /\nsecond\n<\/user-message>$/);
	// One turn: the second message did not wait for the first to end.
	assert.equal(world.entries().filter((entry) => entry.type === "message" && entry.message.role === "user").length, 2);
	assert.ok(world.bot.of("sendChatAction").length >= 1);
	assert.deepEqual(world.bot.sent().filter((each) => !each.body.text.startsWith("✨")), []);
});

test("/stop stops the turn and the chat's waiting messages, without telling of a failure", async () => {
	world = new World();
	const daemon = await world.start();
	world.bot.send("hold on");
	await until(() => world!.bot.of("sendChatAction").length, "the turn");
	// Waiting for the turn to take it, which /stop withdraws.
	world.bot.send("queued");
	await until(() => daemon.state.offset >= 2 && !daemon.state.chats["42"]?.inflight, "the queued message");
	world.bot.send("/stop");
	await until(() => world!.bot.sent("🛑 已停止当前任务，并取消排队消息。").length, "the stop");
	await until(() => !world!.daemons[0]!.links.get("42")?.running, "the turn's end");
	const last = world.entries().filter((entry) => entry.type === "message" && entry.message.role === "assistant").at(-1);
	assert.equal(last.message.stopReason, "aborted");
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.deepEqual(world.bot.sent().map((each) => each.body.text).filter((text) => !text.startsWith("✨")), ["🛑 已停止当前任务，并取消排队消息。"]);
	assert.equal(userTexts(world).length, 1);
});

test("/stop stops a turn whose connection just went away", async () => {
	world = new World();
	const daemon = await world.start();
	world.bot.send("hold on");
	await until(() => daemon.links.get("42")?.running, "the turn");
	const rpc = daemon.links.get("42")!.rpc!;
	rpc.child.kill("SIGKILL");
	await rpc.closed;
	world.bot.send("/stop");
	await until(() => world!.bot.sent("🛑 已停止当前任务，并取消排队消息。").length, "the stop");
	await until(() => world!.entries().filter((entry) => entry.message?.role === "assistant").at(-1)?.message.stopReason === "aborted", "the abort");
});

test("/stop says so when it cannot reach the Session to stop its turn", async () => {
	world = new World();
	const broken = join(world.base, "pd-broken");
	const pd = join(world.base, "pd-until-broken");
	writeFileSync(pd, `#!/bin/sh\nif [ -e '${broken}' ]; then echo 'pd is broken' >&2; exit 1; fi\nexec pd "$@"\n`, { mode: 0o755 });
	const daemon = await world.start({ pd });
	world.bot.send("hold on");
	await until(() => daemon.links.get("42")?.running, "the turn");
	writeFileSync(broken, "");
	const rpc = daemon.links.get("42")!.rpc!;
	rpc.child.kill("SIGKILL");
	await rpc.closed;
	world.bot.send("/stop");
	await until(() => world!.bot.sent("🔴 停止失败。请重试，或用 /logs 查看错误。").length, "the failure");
	assert.equal(world.bot.sent("🛑 已停止当前任务，并取消排队消息。").length, 0);
	world.release();
});

test("/stop in a group that cannot reach the Session points to /logs in the private chat with the bot", async () => {
	world = new World();
	const broken = join(world.base, "pd-broken");
	const pd = join(world.base, "pd-until-broken");
	writeFileSync(pd, `#!/bin/sh\nif [ -e '${broken}' ]; then echo 'pd is broken' >&2; exit 1; fi\nexec pd "$@"\n`, { mode: 0o755 });
	const daemon = await world.start({ pd });
	const group = { id: -100, type: "supergroup", title: "Team" };
	world.bot.send("hold on", { chat: group, from: 42 });
	await until(() => daemon.links.get("-100")?.running, "the turn");
	writeFileSync(broken, "");
	const rpc = daemon.links.get("-100")!.rpc!;
	rpc.child.kill("SIGKILL");
	await rpc.closed;
	world.bot.send("/stop", { chat: group, from: 42 });
	await until(() => world!.bot.sent("🔴 停止失败。请重试，或在与 bot 的私聊里用 /logs 查看错误。").length, "the failure");
	assert.equal(world.bot.sent("🔴 停止失败。请重试，或用 /logs 查看错误。").length, 0);
	world.release();
});

test("a turn that fails after Pi's retries is told of", async () => {
	world = new World();
	await world.start();
	world.bot.send("please fail");
	await until(() => world!.bot.sent("🔴 处理失败。请重新发送，或用 /logs 查看错误。").length, "the failure notice");
	assert.ok(world.log.some((line) => line.includes("telegram: run chat 42: provider down")));
});

test("in a group, a failure points to /logs in the private chat with the bot", async () => {
	world = new World();
	await world.start();
	const group = { id: -100, type: "supergroup", title: "Team" };
	world.bot.send("please fail", { chat: group, from: 42 });
	await until(() => world!.bot.sent("🔴 处理失败。请重新发送，或在与 bot 的私聊里用 /logs 查看错误。").length, "the failure notice");
	assert.equal(world.bot.sent("🔴 处理失败。请重新发送，或在与 bot 的私聊里用 /logs 查看错误。")[0]!.body.chat_id, "-100");
	assert.equal(world.bot.sent("🔴 处理失败。请重新发送，或用 /logs 查看错误。").length, 0);
});

test("/new waits for the running turn, then later messages go to a new main Agent", async () => {
	world = new World();
	await world.start();
	world.bot.send("hold one");
	await until(() => world!.bot.of("sendChatAction").length, "the turn");
	const before = world.mains()["telegram:42"];
	world.bot.send("/new");
	world.bot.send("after new");
	await new Promise((resolve) => setTimeout(resolve, 800));
	assert.equal(world.mains()["telegram:42"], before);
	assert.equal(world.bot.sent("🆕 已开启新会话。后续消息会沿用它。").length, 0);
	world.release();
	await until(() => world!.bot.sent("🆕 已开启新会话。后续消息会沿用它。").length, "the new session");
	await until(() => userTexts(world!).length, "the next message in the new session");
	assert.notEqual(world.mains()["telegram:42"], before);
	assert.equal(userTexts(world).length, 1);
	// The new main Agent's host has the chat's options too.
	const request = world.requests().find((each) => each.messages.some((message) => message.text.includes("\nafter new\n")))!;
	assert.ok(request.tools.includes("telegram") && !request.tools.includes("message_user"));
	assert.match(JSON.stringify(request.sections), /You are Milo, the user's personal assistant/);
	assert.match(userTexts(world)[0]!, /\nafter new\n/);
});

test("/stop withdraws a /new waiting for the turn", async () => {
	world = new World();
	const daemon = await world.start();
	world.bot.send("hold one");
	await until(() => daemon.links.get("42")?.running, "the turn");
	const before = world.mains()["telegram:42"];
	world.bot.send("/new");
	await until(() => daemon.state.offset >= 2, "the /new");
	world.bot.send("/stop");
	await until(() => world!.bot.sent("🛑 已停止当前任务，并取消排队消息。").length, "the stop");
	await until(() => !daemon.links.get("42")?.worker, "the chat's work");
	assert.equal(world.mains()["telegram:42"], before);
	assert.equal(world.bot.sent("🆕 已开启新会话。后续消息会沿用它。").length, 0);
});

test("a daemon restart leaves the turn running; the next daemon shows it and its end", async () => {
	world = new World();
	const first = await world.start();
	world.bot.send("hold across the restart");
	await until(() => first.links.get("42")?.running, "the turn");
	await first.shutdown(75);
	assert.equal(first.state.chats["42"]?.running, true);
	const typing = world.bot.of("sendChatAction").length;
	const second = await world.start();
	await until(() => second.links.get("42")?.running, "the next daemon's view of the turn");
	await until(() => world!.bot.of("sendChatAction").length > typing, "typing again");
	world.release();
	await until(() => !second.links.get("42")?.running, "the turn's end");
	assert.equal(second.state.chats["42"]?.running, undefined);
	assert.equal(world.bot.sent("⚠️ 上次任务已中断。需要继续时请重新发送。").length, 0);
	assert.equal(world.entries().filter((entry) => entry.type === "message" && entry.message.role === "assistant").at(-1).message.stopReason, "stop");
});

test("a message the daemon before sent without confirmation is sent once: again unless the Session has it", async () => {
	world = new World();
	const first = await world.start();
	const one = world.bot.send("one");
	await until(() => world!.entries().some((entry) => entry.message?.role === "assistant"), "the first turn");
	await first.shutdown(75);
	const inflight = (message: object) => {
		const state = JSON.parse(readFileSync(world!.paths.stateFile, "utf8"));
		writeFileSync(world!.paths.stateFile, JSON.stringify({ ...state, chats: { 42: { inflight: { update_id: 99, message } } } }));
	};
	// In the Session already: not sent again.
	inflight(one);
	const second = await world.start();
	await until(() => second.state.chats["42"]?.inflight === undefined && !second.links.get("42")?.worker, "the first reconciliation");
	assert.equal(userTexts(world).length, 1);
	await second.shutdown(75);
	// Never in the Session: sent.
	inflight({ ...one, message_id: 5555, text: "two" });
	const third = await world.start();
	await until(() => userTexts(world!).length === 2, "the lost message");
	assert.match(userTexts(world)[1]!, /^<user-message via="telegram" chat_id="42" message_id="5555">\ntwo\n/);
	await until(() => third.state.chats["42"]?.inflight === undefined, "its confirmation");
});

test("a turn cut off with its host is told of once, whether the daemon saw it end or not", async () => {
	world = new World();
	const daemon = await world.start();
	const notice = "⚠️ 上次任务已中断。需要继续时请重新发送。";
	// The host goes; Pi, its child, saves the turn as aborted as it exits.
	world.bot.send("hold until the host goes");
	await until(() => daemon.links.get("42")?.running, "the turn");
	for (const pid of world.hosts()) if (pid > 1) process.kill(pid, "SIGKILL");
	await until(() => world!.bot.sent(notice).length, "the notice");
	assert.equal(daemon.state.chats["42"]?.running, undefined);
	// The host and Pi go at once, while no daemon runs: the turn ends without its reply.
	world.bot.send("hold again");
	await until(() => daemon.links.get("42")?.running, "the second turn");
	await daemon.shutdown(75);
	const { execFileSync } = await import("node:child_process");
	for (const pid of world.hosts()) {
		const children = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n").map(Number);
		for (const each of [pid, ...children]) if (each > 1) process.kill(each, "SIGKILL");
	}
	await world.start();
	await until(() => world!.bot.sent(notice).length === 2, "the next daemon's notice");
	await new Promise((resolve) => setTimeout(resolve, 1500));
	assert.equal(world.bot.sent(notice).length, 2);
});

test("commands are answered at once, and only allowed users are heard", async () => {
	world = new World();
	await world.start();
	writeFileSync(world.paths.log, "line one\nline two\n");
	world.bot.send("/ping");
	world.bot.send("/help");
	world.bot.send("/logs");
	world.bot.send("/status");
	world.bot.send("from a stranger", { from: 7 });
	world.bot.send("a stranger in a group", { from: 7, chat: { id: -100, type: "group" } });
	await until(() => world!.bot.sent().length >= 4, "the answers");
	const texts = world.bot.sent().map((each) => each.body.text);
	assert.deepEqual(texts.slice(0, 3), ["🏓 Pong!", "/ping — 检查状态\n/status — 运行与会话信息\n/new — 手动开启新会话（当前任务结束后按顺序执行）\n/stop — 停止当前任务，并取消本聊天排队消息；任务卡住时用它\n/logs — 最近服务日志\n/restart — 重启收发消息的服务，任务照常进行\n/help — 帮助", "line one\nline two\n"]);
	assert.equal(texts[3], "状态: 空闲\n会话: 尚未开始\n排队消息: 0");
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.equal(world.bot.sent().length, 4);
	assert.deepEqual(world.mains(), {});
	world.bot.send("hello");
	await until(() => userTexts(world!).length, "the message");
	world.bot.send("/status");
	await until(() => world!.bot.sent().length === 5, "the status");
	assert.match(world.bot.sent().at(-1)!.body.text, /^状态: (空闲|运行中)\n会话: [0-9a-f-]{36}\n排队消息: 0$/);
});

test("an allowed user's message in a group goes to the group's main Agent, with its sender; a stranger's does not", async () => {
	world = new World();
	await world.start();
	const group = { id: -100, type: "supergroup", title: "Team" };
	const message = world.bot.send(call("telegram", { method: "sendMessage", params: { text: "hi team" } }), { chat: group, from: 42 });
	await until(() => world!.bot.sent("hi team").length, "the reply in the group");
	assert.equal(world.bot.sent("hi team")[0]!.body.chat_id, "-100");
	assert.deepEqual(userTexts(world, "-100"), [`<user-message via="telegram" chat_id="-100" message_id="${message.message_id}">\n<sender id="42" first_name="Test"/>\n${call("telegram", { method: "sendMessage", params: { text: "hi team" } })}\n</user-message>`]);
	// A stranger in the group the bot serves is not heard, a command neither.
	world.bot.send("from a stranger", { from: 7, chat: group });
	world.bot.send("/help", { from: 7, chat: group });
	// The service's log stays out of groups.
	world.bot.send("/logs", { chat: group, from: 42 });
	world.bot.send("/ping", { chat: group, from: 42 });
	await until(() => world!.bot.sent("🏓 Pong!").length, "the command in the group");
	assert.equal(world.bot.sent("🏓 Pong!")[0]!.body.chat_id, "-100");
	await until(() => world!.daemons[0]!.state.offset >= 5 && !world!.daemons[0]!.links.get("-100")?.running, "the stranger's updates");
	// The commands' answers, sent each on its own, all done.
	await Promise.all([...world.daemons[0]!.controls]);
	assert.equal(userTexts(world, "-100").length, 1);
	assert.deepEqual(world.bot.sent().map((each) => each.body.text).filter((text) => !text.startsWith("✨")), ["hi team", "🏓 Pong!"]);
	assert.equal(world.entries("42").length, 0);
});

test("polling: a rejected token stops it, another poller makes it wait longer each time", async () => {
	world = new World();
	await world.bot.start();
	world.bot.pollRefusal = 409;
	const daemon = await world.start();
	await until(() => daemon.problem === "conflict", "the conflict");
	const start = world.bot.polls;
	await new Promise((resolve) => setTimeout(resolve, 3500));
	// Waits of 2 s, then 4 s: one poll more in 3.5 s, not one each 2 s.
	assert.ok(world.bot.polls - start <= 1, `${world.bot.polls - start} polls`);
	assert.ok(world.log.some((line) => line.includes("telegram: poll: Telegram getUpdates: Conflict: terminated by other getUpdates request; again in 2 s")));
	await until(() => world!.log.some((line) => line.endsWith("request; again in 4 s")), "the longer wait", 10000);
	world.bot.pollRefusal = undefined;
	await until(() => daemon.problem === undefined, "the recovery", 15000);
	world.bot.pollRefusal = 401;
	await until(() => daemon.problem === "unauthorized", "the rejection", 70000);
	const stopped = world.bot.polls;
	await new Promise((resolve) => setTimeout(resolve, 3000));
	assert.equal(world.bot.polls, stopped);
	assert.ok(world.log.some((line) => line.endsWith("telegram: poll: Telegram getUpdates: Unauthorized; stopped until /telegram login")));
});

test("typing stops after its longest time, the progress message stays", async () => {
	world = new World();
	const daemon = await world.start({ typingMaxMs: 300 });
	world.bot.send("hold long");
	await until(() => daemon.links.get("42")?.running, "the turn");
	await new Promise((resolve) => setTimeout(resolve, 5500));
	assert.equal(world.bot.of("sendChatAction").length, 1);
	assert.ok(world.bot.sent().some((each) => each.body.text.startsWith("✨")));
	assert.equal(world.bot.of("deleteMessage").length, 0);
	world.release();
	await until(() => world!.bot.of("deleteMessage").length, "the progress message's removal");
});

test("the tool uploads files from the Session's directory and downloads attachments", async () => {
	world = new World();
	await world.start();
	writeFileSync(join(world.env.HOME!, "report.txt"), "report body");
	world.bot.send(call("telegram", { method: "sendDocument", params: { caption: "Latest report", reply_parameters: { message_id: 3 } }, files: { document: "report.txt" } }));
	await until(() => world!.bot.of("sendDocument").length, "the upload");
	const [upload] = world.bot.of("sendDocument");
	assert.deepEqual(upload!.files, { document: { name: "report.txt", text: "report body" } });
	assert.equal(upload!.body.chat_id, "42");
	assert.equal(upload!.body.reply_parameters, '{"message_id":3}');
	await until(() => toolResults(world!, "telegram").length, "the upload's result");
	assert.deepEqual(toolResults(world, "telegram")[0].details, { toUser: { text: "Latest report" } });
	world.bot.send(call("telegram", { method: "getFile", params: { file_id: "abc" } }));
	await until(() => toolResults(world!, "telegram").length === 2, "the download");
	const text = toolResults(world, "telegram")[1].content[0].text;
	const [json, line] = text.split("\n");
	assert.equal(json, '{"ok":true,"result":{"file_id":"abc","file_path":"documents/abc.txt"}}');
	const path = line!.slice("Downloaded to: ".length);
	assert.ok(line!.startsWith("Downloaded to: ") && path.startsWith(`${world.paths.downloads}/f-`) && path.endsWith("/abc.txt"));
	assert.equal(readFileSync(path, "utf8"), "bytes of abc.txt");
});

test("the tool's failures: a method it refuses, Telegram's refusal, and no answer", async () => {
	world = new World();
	await world.start();
	world.bot.refuse.add("sendPhoto");
	world.bot.silent.add("sendVoice");
	for (const method of ["getUpdates", "sendPhoto", "sendVoice"]) world.bot.send(call("telegram", { method, params: {} }));
	await until(() => toolResults(world!, "telegram").length === 3, "the results");
	assert.deepEqual(
		toolResults(world, "telegram").map((result) => [result.isError, result.content[0].text]),
		[
			[true, "This Bot API method is not available."],
			[true, '{"ok":false,"error_code":400,"description":"Bad Request: sendPhoto refused"}'],
			[true, "Telegram did not answer. The message may have been sent."],
		],
	);
	assert.ok(toolResults(world, "telegram").every((result) => !result.details?.toUser));
});

test("the token stays out of the Session's environment and its commands'", async () => {
	world = new World();
	await world.start();
	world.bot.send(call("bash", { command: "env" }));
	await until(() => toolResults(world!, "bash").length, "the command");
	const output = toolResults(world, "bash")[0].content[0].text;
	assert.match(output, /PI_CODING_AGENT_DIR=/);
	assert.ok(!output.includes(TOKEN) && !output.includes(TOKEN.split(":")[1]!));
});

test("a turn another client starts shows typing; a Session outside the chats has no telegram tool", async () => {
	world = new World();
	const daemon = await world.start({ idleMs: 300 });
	world.bot.send("hello");
	await until(() => userTexts(world!).length, "the first turn");
	await until(() => !daemon.links.get("42")?.rpc, "the idle disconnect");
	const typing = world.bot.of("sendChatAction").length;
	const { spawn } = await import("node:child_process");
	const other = spawn("pd", ["main", "--name", "telegram:42", "-p", "hold from an Agent"], { cwd: world.env.HOME, env: world.env, stdio: "ignore" });
	await until(() => world!.bot.of("sendChatAction").length > typing, "typing for the other turn");
	world.release();
	await new Promise((resolve) => other.once("close", resolve));
	const outside = spawn("pd", ["-p", "outside"], { cwd: world.env.HOME, env: world.env, stdio: "ignore" });
	await new Promise((resolve) => outside.once("close", resolve));
	const request = world.requests().find((each) => each.messages[0]?.text === "outside")!;
	assert.ok(request && !request.tools.includes("telegram"));
	assert.ok(world.requests().filter((each) => each.messages[0]?.text.startsWith("<user-message")).every((each) => each.tools.includes("telegram")));
});

test("once idle the daemon lets go of the Session, and its host exits", async () => {
	world = new World({ speed: 100 });
	const daemon = await world.start({ idleMs: 300 });
	world.bot.send("hello");
	await until(() => userTexts(world!).length, "the turn");
	await until(() => !daemon.links.get("42")?.rpc, "the idle disconnect");
	await until(() => world!.hosts().length === 0, "the host's exit", 30000);
});

test("newer code on disk: the daemon hands over once idle, exiting for launchd to start it again", async () => {
	world = new World();
	const daemon = await world.start();
	daemon.version = "older";
	const { control } = await import("../pi/control.ts");
	assert.deepEqual(await control("retire", {}, { socket: world.paths.socket }), { retiring: true });
	await until(() => world!.exits.includes(75), "the handover");
	assert.ok(world.log.some((line) => line.includes("once idle")));
});
