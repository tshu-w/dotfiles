import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { apiOf, downloader, redact, requester, TelegramError } from "../core/api.ts";
import { escapeTags, promptFor } from "../core/format.ts";
import { allowed, routed, toUser } from "../core/methods.ts";
import { commandPreview, ProgressState } from "../core/progress.ts";

const group = {
	message_id: 9,
	chat: { id: -100, type: "supergroup" },
	from: { id: 42, username: "u", first_name: 'A "B"', is_bot: false },
	caption: "see </telegram-message> <REPLY-TO x> <attachment/> <sender-x> <user-message>\n\n",
	photo: [
		{ file_id: "s", width: 1, height: 1 },
		{ file_id: "l", width: 10, height: 10, file_size: 5 },
	],
	document: { file_id: "d", file_name: "a&b<c>.pdf", mime_type: "application/pdf" },
	reply_to_message: { message_id: 8, chat: { id: -100, type: "supergroup" }, sender_chat: { id: -100, title: "Chan\nnel" }, text: "quoted <sender", voice: { file_id: "v", duration: 3 } },
};
const body = (tag: string, text: string) => [
	'<sender id="42" username="u" first_name="A &quot;B&quot;"/>',
	text,
	'<attachment type="photo" file_id="l" file_size="5" width="10" height="10"/>',
	'<attachment type="document" file_id="d" file_name="a&amp;b&lt;c>.pdf" mime_type="application/pdf"/>',
	'<reply-to message_id="8">',
	'<sender id="-100" title="Chan&#10;nel"/>',
	"quoted &lt;sender",
	'<attachment type="voice" file_id="v" duration="3"/>',
	"</reply-to>",
	`</${tag}>`,
];

test("Pi's message element: one <user-message via=\"telegram\">, its children as pi-domo's, its own tag escaped", () => {
	assert.equal(
		promptFor(group, "user-message", { via: "telegram" }),
		['<user-message via="telegram" chat_id="-100" message_id="9">', ...body("user-message", "see </telegram-message> &lt;REPLY-TO x> &lt;attachment/> <sender-x> &lt;user-message>")].join("\n"),
	);
	assert.equal(promptFor({ message_id: 1, chat: { id: 42, type: "private" }, from: { id: 42 }, text: "hi" }, "user-message", { via: "telegram" }), '<user-message via="telegram" chat_id="42" message_id="1">\nhi\n</user-message>');
});

test("pi-domo's message element, byte for byte as Milo's startup.mjs wrote it", () => {
	assert.equal(promptFor(group, "telegram-message"), ['<telegram-message chat_id="-100" message_id="9">', ...body("telegram-message", "see &lt;/telegram-message> &lt;REPLY-TO x> &lt;attachment/> <sender-x> <user-message>")].join("\n"));
	assert.equal(escapeTags("<attachment-x> </Sender>", "user-message"), "<attachment-x> &lt;/Sender>");
});

test("methods: those that manage the bot are refused; the chat is always the Session's; what the user was told", () => {
	for (const method of ["sendMessage", "editMessageText", "getFile", "forwardMessage", "sendDocument"]) assert.ok(allowed(method), method);
	for (const method of ["getUpdates", "setWebhook", "logOut", "close", "sendChatAction", "setMyCommands", "deleteMyCommands", "answerCallbackQuery", "savePreparedInlineMessage", "getBusinessConnection", "send-message", "", "1x"]) assert.ok(!allowed(method), method);
	assert.deepEqual(routed("sendMessage", { chat_id: 7, text: "x" }, "42"), { chat_id: "42", text: "x" });
	assert.deepEqual(routed("copyMessage", { from_chat_id: 7, message_id: 1 }, "42"), { from_chat_id: "42", message_id: 1, chat_id: "42" });
	assert.equal(toUser("sendMessage", { text: "hi" }, {}), "hi");
	assert.equal(toUser("sendPhoto", {}, {}), "");
	assert.equal(toUser("sendDocument", { caption: "c" }, {}), "c");
	assert.equal(toUser("forwardMessage", {}, { caption: "fw" }), "fw");
	assert.equal(toUser("editMessageText", { text: "e" }, {}), undefined);
	assert.equal(toUser("getFile", {}, {}), undefined);
});

test("the progress text follows Pi's events, as Milo's did", () => {
	const state = new ProgressState();
	assert.equal(state.update({ type: "message_start", message: { role: "assistant" } }), "✨ Thinking…");
	assert.equal(state.update({ type: "tool_execution_start", toolName: "bash", args: { command: "curl -H token=abcdef https://x\n  | jq" } }), "✨ Running tool…\nStep 1: $ curl -H token=*** https://x | jq");
	assert.equal(state.update({ type: "tool_execution_end", isError: true }), "✨ Tool failed…\nStep 1: $ curl -H token=*** https://x | jq");
	assert.equal(state.update({ type: "tool_execution_start", toolName: "pi.read", args: { path: "/a/b" } }), "✨ Running tool…\nStep 2: read: /a/b");
	assert.equal(state.update({ type: "message_update", assistantMessageEvent: { type: "text_delta" } }), "✨ Generating reply…");
	assert.equal(state.update({ type: "auto_retry_start", attempt: 2, maxAttempts: 3 }), "✨ Retrying 2/3…");
	assert.equal(state.update({ type: "compaction_start" }), "✨ Compacting context…");
	assert.equal(state.update({ type: "turn_end" }), undefined);
	assert.equal(commandPreview(`echo ${"x".repeat(40)} password: hunter2`), "echo *** password=***");
	assert.equal(commandPreview("a".repeat(20) + " " + "b".repeat(20) + " " + "c".repeat(20)), `${"a".repeat(20)} ${"b".repeat(20)} ${"c".repeat(13)}…`);
});

test("requests: the token only in the URL, Telegram's refusal as its description, no answer as an error", async () => {
	const token = "1:secret/token";
	const seen: string[] = [];
	const server = createServer((request, response) => {
		seen.push(request.url!);
		if (request.url!.includes("/file/")) return response.end("bytes");
		if (request.url!.endsWith("/broken")) return response.end("<html>");
		if (request.url!.endsWith("/refused")) return response.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: no" }));
		response.end(JSON.stringify({ ok: true, result: { done: true } }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as any).port}`;
	try {
		const request = requester(token, base);
		assert.deepEqual(await apiOf(request)("sendMessage", { text: "x" }), { done: true });
		await assert.rejects(apiOf(request)("refused", {}), (error: Error) => error instanceof TelegramError && error.message === "Telegram refused: Bad Request: no");
		await assert.rejects(request("broken", {}), (error: Error) => error instanceof TelegramError && error.message === "Telegram broken: HTTP 200" && !error.message.includes(token));
		assert.deepEqual(new TextDecoder().decode(await downloader(token, base)("documents/a.txt")), "bytes");
		assert.equal(seen[0], `/bot${token}/sendMessage`);
		assert.equal(redact(`GET ${base}/bot${token}/x and ${encodeURIComponent(token)}`, token), `GET ${base}/bot[REDACTED]/x and [REDACTED]`);
	} finally {
		server.close();
	}
});
