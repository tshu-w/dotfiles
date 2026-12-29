import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { boardHooks, showsBoard } from "../pi/index.ts";
import { parseOrg } from "../core/kanban.mjs";

const SCRIPT = fileURLToPath(new URL("../core/kanban.mjs", import.meta.url));
const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
const KANBAN = `#+title: Kanban
#+TODO: HOLD(h!) TODO(t!) WAIT(w!) NEXT(n!) | DONE(d!) CXLD(c!)
#+STARTUP: logdrawer
#+ARCHIVE: archive/%s_archive::
#+UPDATED: ${today} 09:00

* Others
* Unseen
`;
// A card's place on the board: 等我 (a result back), 排队 (TODO), or 在做.
const col = (c: { keyword: string; props: Record<string, string> }) => c.props.RETURNED ? "Later" : c.keyword === "TODO" ? "Queued" : "Doing";

type Handler = (event: any, ctx: any) => unknown;
// A Pi stand-in that keeps the handlers, a session branch, a relay.org of its own, and the board run on it.
function setup({ main = async () => "main-1" as string | undefined, branch = [] as any[], at = "" } = {}) {
	// A second setup on the same folder stands for the same session after a reload.
	const dir = at || mkdtempSync(join(tmpdir(), "board-hooks-")), file = join(dir, "relay.org");
	if (!at) writeFileSync(file, KANBAN);
	const handlers = new Map<string, Handler[]>();
	const pi = { on: (name: string, fn: Handler) => handlers.set(name, [...handlers.get(name) ?? [], fn]) };
	const board = (args: string[]) => new Promise<string>((done, fail) =>
		execFile(process.execPath, [SCRIPT, "--file", file, ...args], { encoding: "utf8" }, (e, out) => e ? fail(e) : done(out)));
	boardHooks(pi as never, { board, mainId: main, stateDir: join(dir, "state") });
	const ctx = { sessionManager: { getSessionId: () => "main-1", getBranch: () => branch } };
	const emit = async (name: string, event: any = {}) => {
		let result;
		for (const fn of handlers.get(name) ?? []) result = await fn({ type: name, ...event }, ctx);
		return result;
	};
	let n = 0;
	// A pi-agents notice as it lands in the session.
	const notice = (content: string, details: object) => branch.push({ id: `e${++n}`, type: "custom_message", customType: "pi-agents", content, details, display: true });
	const cards = () => parseOrg(readFileSync(file, "utf8")).cards as { section: string; title: string; keyword: string; props: Record<string, string> }[];
	return { dir, file, emit, board, cards, notice, branch, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const spawned = (id: string, name: string, queued = false) => ({ toolName: "agent", toolCallId: `t-${id}`, isError: false, input: { action: "spawn", name, message: "去做" }, details: { id, name, queued } });
const sentTo = (id: string, target: string) => ({ toolName: "agent", toolCallId: `s-${id}`, isError: false, input: { action: "send", target, message: "接着做" }, details: { id, queued: false } });
const told = (id: string, text: string) => ({ toolName: "message_user", toolCallId: id, isError: false, input: { text }, details: { toUser: { text } } });
const result = (short: string, name: string) => [`<agent-result name="${name}" id="${short}" status="completed">\n做完了\n</agent-result>`, { delivery: "followUp", results: [{ name, id: short, status: "completed", body: "做完了" }] }] as const;
const user = (text: string) => ({ message: { role: "user", content: [{ type: "text", text }] } });
const settle = (emit: (n: string, e?: any) => Promise<unknown>) => emit("agent_before_settle", { entries: [], continue: false });

test("does nothing outside the main session", async () => {
	const s = setup({ main: async () => "other" });
	try {
		await s.emit("session_start", { reason: "startup" });
		await s.emit("before_agent_start", { messageType: "user", prompt: "hi" });
		await s.emit("tool_result", spawned("aaaa1111bbbb", "tg-check"));
		assert.equal(await settle(s.emit), undefined);
		assert.equal(readFileSync(s.file, "utf8"), KANBAN);
	} finally { s.done(); }
});

test("takes a new main session as main from its first run, once it is recorded", async () => {
	let recorded = false;
	const s = setup({ main: async () => recorded ? "main-1" : undefined });
	try {
		await s.emit("session_start", { reason: "new" });
		recorded = true;
		await s.emit("before_agent_start", { messageType: "user", prompt: "在吗" });
		assert.match((await settle(s.emit) as { entries: { content: string }[] }).entries[0]!.content, /no reply yet/);
	} finally { s.done(); }
});

test("reminds once of a helper handed work without a card, and says nothing once it has one", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		await s.emit("tool_result", spawned("aaaa1111-bbbb-cccc", "tg-check"));
		await s.emit("tool_result", told("m1", "派出去了"));
		const first = await settle(s.emit) as { entries: { content: string; customType: string; display: boolean }[]; continue: boolean };
		assert.equal(first.continue, true);
		assert.deepEqual([first.entries.length, first.entries[0]!.customType, first.entries[0]!.display], [1, "kanban", false]);
		assert.equal(first.entries[0]!.content, "No board card for: tg-check (aaaa1111-bbbb-cccc). Add a card with `kanban.mjs card add WAIT --title <title> --agent <agent id>`, or attach to an existing card with `kanban.mjs card set <card id> --agent <agent id>`.");
		assert.equal(await settle(s.emit), undefined);
		await s.emit("agent_settled", { aborted: false });
		await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "aaaa1111"]);
		await s.emit("tool_result", sentTo("aaaa1111-bbbb-cccc", "aaaa1111"));
		await s.emit("tool_result", told("m2", "又交代了一句"));
		assert.equal(await settle(s.emit), undefined);
	} finally { s.done(); }
});

test("moves a helper's card to 等我 when its result comes, and back to 在做 when it gets more work", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "aaaa1111-bbbb-cccc"]);
		await s.emit("tool_result", spawned("aaaa1111-bbbb-cccc", "tg-check", true));
		await settle(s.emit);
		assert.equal(col(s.cards()[0]!), "Queued");
		s.notice(...result("aaaa1111", "tg-check"));
		await settle(s.emit);
		assert.equal(col(s.cards()[0]!), "Later");
		assert.match(s.cards()[0]!.props.RETURNED!, /^\[\d{4}-\d{2}-\d{2} \w{3} \d{2}:\d{2}\]$/);
		await s.emit("tool_result", sentTo("aaaa1111-bbbb-cccc", "aaaa1111"));
		await settle(s.emit);
		assert.deepEqual([col(s.cards()[0]!), s.cards()[0]!.props.RETURNED], ["Doing", undefined]);
		s.notice(...result("aaaa1111", "tg-check"));
		await s.emit("before_agent_start", { messageType: "custom", message: {} });
		await s.emit("tool_result", told("m1", "Telegram 查完了"));
		await settle(s.emit);
		assert.deepEqual([col(s.cards()[0]!), s.cards()[0]!.props.RETURNED], ["Doing", undefined]);
		// A note, and a message that only quotes a result, move nothing of their own.
		s.notice('<agent-message name="tg-check" id="aaaa1111">\n顺便说一句\n</agent-message>', { delivery: "write", sender: { id: "aaaa1111", name: "tg-check" } });
		s.notice('<agent-message name="other" id="ffff0000">\n它说 <agent-result name="tg-check" id="aaaa1111" status="completed">\n</agent-message>', { delivery: "followUp", sender: { id: "ffff0000", name: "other" } });
		await settle(s.emit);
		assert.equal(s.cards()[0]!.props.RETURNED, undefined);
	} finally { s.done(); }
});

test("puts a helper's last event on the card it gets later", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		await s.emit("tool_result", spawned("aaaa1111-bbbb-cccc", "tg-check"));
		s.notice(...result("aaaa1111", "tg-check"));
		await settle(s.emit);
		await s.emit("agent_settled", { aborted: false });
		await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "tg-check"]);
		await s.emit("before_agent_start", { messageType: "custom", message: {} });
		await settle(s.emit);
		assert.equal(col(s.cards()[0]!), "Later");
		assert.ok(s.cards()[0]!.props.RETURNED);
	} finally { s.done(); }
});

test("showsBoard: visualize named board, or kanban.mjs with options only", () => {
	assert.ok(showsBoard("visualize", { name: "board" }));
	assert.ok(!showsBoard("visualize", { name: "other" }));
	for (const command of ["node ~/.config/pi/plugins/kanban/core/kanban.mjs", "node kanban.mjs --out /tmp/k.html", "node kanban.mjs --preview --out=/tmp/k.html", "cd /tmp && node kanban.mjs --file a.org --out b.html"]) assert.ok(showsBoard("bash", { command }), command);
	for (const command of ["node kanban.mjs card list", "node kanban.mjs --preview list", "node kanban.mjs --out /tmp/k.html list", "node other.mjs", "node kanban.mjs -- list", "node kanban.mjs --out 'a;b' list", 'echo "kanban.mjs"', 'node kanban.mjs --out "a\\"b.html" card list']) assert.ok(!showsBoard("bash", { command }), command);
	assert.ok(showsBoard("bash", { command: "node kanban.mjs --" }));
	assert.ok(showsBoard("bash", { command: "node --no-warnings ./kanban.mjs" }));
	assert.ok(showsBoard("bash", { command: "node kanban.\\\nmjs --out /tmp/k.html" }));
	assert.ok(!showsBoard("bash", { command: "echo node ./kanban.mjs" }));
	for (const command of ["cd /tmp\nnode ./kanban.mjs", "NODE_NO_WARNINGS=1 node ./kanban.mjs", "node --env-file .env ./kanban.mjs --out /tmp/k.html"]) assert.ok(showsBoard("bash", { command }), command);
	// A heredoc's body is text; the line after its tag is a command again.
	assert.ok(!showsBoard("bash", { command: "cat > /tmp/s.sh <<'EOF'\nnode ./kanban.mjs\nEOF\nchmod +x /tmp/s.sh" }));
	assert.ok(showsBoard("bash", { command: "cat > /tmp/s.sh <<-EOF\n\tnode ./kanban.mjs card list\n\tEOF\nnode ./kanban.mjs --out /tmp/k.html" }));
	assert.ok(showsBoard("bash", { command: "echo $((1<<2))\nnode ./kanban.mjs" }));
	assert.ok(showsBoard("bash", { command: "node --env-file-if-exists .env ./kanban.mjs" }));
	assert.ok(showsBoard("bash", { command: "cat <<< \"hello\"\nnode ./kanban.mjs" }));
	assert.ok(showsBoard("bash", { command: "bits=10\nsize=$((1 << bits))\nnode ./kanban.mjs" }));
	// A render on any line of a script counts.
	assert.ok(showsBoard("bash", { command: "node ./kanban.mjs --out /tmp/k.html\nnode ./kanban.mjs list" }));
	assert.ok(showsBoard("bash", { command: "~/.config/pi/plugins/kanban/core/kanban.mjs --out /tmp/k.html" }));
	assert.ok(showsBoard("bash", { command: "echo 'x;y' && node kanban.mjs --out \"/tmp/a b.html\"" }));
});

test("leaves out the messages of a run that showed the board, also across a reload, and still reads a reply to them", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		const unseen = () => s.cards().filter(c => c.section === "Unseen").map(c => c.props.MSG);
		const shown = (id: string, toolName: string, input: object) => s.emit("tool_result", { toolName, toolCallId: id, isError: false, input, details: {} });
		const runOf = async (kind: string, body: () => Promise<unknown>) => {
			await s.emit("before_agent_start", { messageType: kind, prompt: "2", message: {} });
			await body();
			await settle(s.emit);
			await s.emit("agent_settled", { aborted: false });
		};
		// A run that sends the picture: its words about the board are not listed, even quoting questions.
		await runOf("user", async () => { await s.emit("tool_result", told("e1", "看板在下面：等你 2 件，推送吗、装上试吗")); await shown("v1", "visualize", { name: "board", path: "/tmp/kanban.html" }); });
		// One that renders with kanban.mjs (no command) counts the same; one that only lists cards does not.
		await runOf("custom", async () => { await s.emit("tool_result", told("e2", "又出了一张，看看吗")); await shown("b1", "bash", { command: "node kanban.mjs --out /tmp/k.html" }); });
		await runOf("custom", async () => { await s.emit("tool_result", told("e3", "这个要不要先停")); await shown("b2", "bash", { command: "node kanban.mjs card list" }); });
		await s.emit("tool_result", told("e4", "最后一句"));
		await s.emit("message_end", user("嗯"));
		await settle(s.emit);
		assert.deepEqual(unseen(), ["e3"]);
		// A reply quoting the board message picks it: the question before it may have gone unseen.
		await runOf("custom", async () => { await s.emit("tool_result", told("q1", "先推哪个？")); });
		await runOf("custom", async () => { await s.emit("tool_result", told("q2", "看板在下面，等你 1 件")); await shown("v2", "visualize", { name: "board" }); });
		await s.emit("message_end", user("关于 q2：好"));
		await settle(s.emit);
		assert.deepEqual(unseen(), ["e3", "q1"]);
		// After a reload, the state kept on disk tells the board's messages.
		await runOf("user", async () => { await s.emit("tool_result", told("g1", "看板在下面，推吗")); await shown("v3", "visualize", { name: "board" }); });
		const r = { role: "toolResult", toolName: "message_user", isError: false };
		s.branch.push({ id: "u1", type: "message", message: { role: "user", content: "2" } },
			{ id: "t1", type: "message", message: { ...r, toolCallId: "g1", details: { toUser: { text: "看板在下面，推吗" } } } },
			{ id: "t2", type: "message", message: { ...r, toolCallId: "g2", details: { toUser: { text: "结果回来了，推吗" } } } },
			{ id: "t3", type: "message", message: { ...r, toolCallId: "g3", details: { toUser: { text: "最后" } } } });
		await s.emit("session_start", { reason: "reload" });
		await s.emit("message_end", user("好"));
		await settle(s.emit);
		assert.deepEqual(unseen(), ["e3", "q1", "g2"]);
	} finally { s.done(); }
});

test("lists the messages that ask something and a reply did not pick up as possibly unseen, also across a reload", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		const three = async (prefix: string) => {
			await s.emit("tool_result", told(`${prefix}1`, "- Telegram 旧服务留到月底再清，可以吗"));
			await s.emit("tool_result", told(`${prefix}2`, "看板的历史页签可以按天折叠了，你看看"));
			await s.emit("tool_result", told(`${prefix}3`, "pd 的验证要不要等明早再跑？"));
		};
		const unseen = () => s.cards().filter(c => c.section === "Unseen").map(c => c.props.MSG);
		await three("a");
		await s.emit("message_end", user("看板的历史页签可以按天折叠挺好"));
		await settle(s.emit);
		assert.deepEqual(unseen(), ["a1", "a3"]);
		assert.equal(s.cards().find(c => c.props.MSG === "a1")!.title, "Telegram 旧服务留到月底再清，可以吗");
		await three("b");
		await s.emit("message_end", user("关于 b1 那条：好的"));
		await settle(s.emit);
		assert.deepEqual(unseen(), ["a1", "a3", "b3"]);
		await three("c");
		await s.emit("message_end", user("嗯⁣​"));
		await settle(s.emit);
		assert.deepEqual(unseen(), ["a1", "a3", "b3", "c1"]);
		// After a reload, the messages since the user last wrote come back from the session.
		const r = { role: "toolResult", toolName: "message_user", isError: false };
		s.branch.push({ id: "u1", type: "message", message: { role: "user", content: "早" } },
			{ id: "t1", type: "message", message: { ...r, toolCallId: "d1", details: { toUser: { text: "第一条要不要改" } } } },
			{ id: "t2", type: "message", message: { ...r, toolCallId: "d2", details: { toUser: { text: "第二条" } } } });
		await s.emit("session_start", { reason: "reload" });
		await s.emit("message_end", user("好"));
		await settle(s.emit);
		assert.deepEqual(unseen().slice(4), ["d1"]);
	} finally { s.done(); }
});

test("reminds of a user turn with no reply, not of a turn a helper's result started", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		await s.emit("before_agent_start", { messageType: "user", prompt: "在吗" });
		const nudge = await settle(s.emit) as { entries: { content: string }[] };
		assert.equal(nudge.entries[0]!.content, "The user sent a message this turn that has no reply yet. Reply with message_user before ending the turn.");
		await s.emit("agent_settled", { aborted: false });
		await s.emit("before_agent_start", { messageType: "custom", message: {} });
		assert.equal(await settle(s.emit), undefined);
	} finally { s.done(); }
});

test("reads the result that started a run before the assistant's reply to it, and keeps a helper's newest event", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "tg-check"]);
		await s.emit("before_agent_start", { messageType: "custom", message: {} });
		s.notice(...result("aaaa1111", "tg-check"));
		await s.emit("tool_result", told("m1", "Telegram 查完了"));
		await settle(s.emit);
		assert.deepEqual([col(s.cards()[0]!), s.cards()[0]!.props.RETURNED], ["Doing", undefined]);
		await s.emit("agent_settled", { aborted: false });
		// Work handed out by full id while the helper had no card, then its result by short id: the result wins.
		await s.emit("tool_result", spawned("bbbb2222-cccc-dddd", "pd-run", true));
		s.notice(...result("bbbb2222", "pd-run"));
		await settle(s.emit);
		await s.board(["card", "add", "WAIT", "--title", "跑 pd", "--agent", "bbbb2222"]);
		await s.emit("agent_settled", { aborted: false });
		await s.emit("before_agent_start", { messageType: "custom", message: {} });
		await settle(s.emit);
		assert.deepEqual(s.cards().filter(c => c.title === "跑 pd").map(c => [col(c), !!c.props.RETURNED]), [["Later", true]]);
	} finally { s.done(); }
});

test("after a restart, counts the results no run saw and knows its helpers' names", async () => {
	const branch: any[] = [
		{ id: "u1", type: "message", message: { role: "user", content: "去查" } },
		{ id: "t1", type: "message", message: { role: "toolResult", toolName: "agent", isError: false, toolCallId: "c1", details: { id: "aaaa1111-bbbb-cccc", name: "tg-check", queued: false } } },
		{ id: "a1", type: "message", message: { role: "assistant", content: [] } },
		{ id: "n1", type: "custom_message", customType: "pi-agents", content: "", details: { results: [{ id: "aaaa1111", name: "tg-check", status: "completed" }] } },
	];
	const s = setup({ branch });
	try {
		await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "tg-check"]);
		await s.emit("session_start", { reason: "startup" });
		await settle(s.emit);
		assert.equal(col(s.cards()[0]!), "Later");
		await s.emit("tool_result", sentTo("aaaa1111-bbbb-cccc", "aaaa1111"));
		await settle(s.emit);
		assert.equal(col(s.cards()[0]!), "Doing");
	} finally { s.done(); }
});

test("counts the result before the run's first tool, and not again after a reload", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		const id = (await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "tg-check"])).trim();
		await s.emit("before_agent_start", { messageType: "custom", message: {} });
		s.notice(...result("aaaa1111", "tg-check"));
		await s.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: { command: "kanban.mjs card ack" } });
		await s.board(["card", "ack", id]);
		await s.emit("tool_result", { toolName: "bash", toolCallId: "b1", isError: false, input: {}, details: {} });
		await settle(s.emit);
		assert.deepEqual([col(s.cards()[0]!), s.cards()[0]!.props.RETURNED], ["Doing", undefined]);
		await s.emit("agent_settled", { aborted: false });
		await s.emit("session_start", { reason: "reload" });
		await settle(s.emit);
		assert.equal(s.cards()[0]!.props.RETURNED, undefined);
	} finally { s.done(); }
});

test("keeps a result that found no card across a restart, and lets a later ack stand", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		s.branch.push({ id: "a0", type: "message", message: { role: "assistant", content: [] } });
		s.notice(...result("aaaa1111", "tg-check"));
		await settle(s.emit);
		await s.emit("agent_settled", { aborted: false });
		await s.emit("session_start", { reason: "reload" });
		// The first tool adds the card, the second answers the result.
		await s.emit("before_agent_start", { messageType: "user", prompt: "处理一下" });
		await s.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: {} });
		const id = (await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "tg-check"])).trim();
		await s.emit("tool_result", { toolName: "bash", toolCallId: "b1", isError: false, input: {}, details: {} });
		await s.emit("tool_call", { toolName: "bash", toolCallId: "b2", input: {} });
		assert.deepEqual([col(s.cards()[0]!), !!s.cards()[0]!.props.RETURNED], ["Later", true]);
		await s.board(["card", "ack", id]);
		await s.emit("tool_result", { toolName: "bash", toolCallId: "b2", isError: false, input: {}, details: {} });
		await s.emit("tool_result", told("m1", "处理了"));
		await settle(s.emit);
		assert.equal(s.cards()[0]!.props.RETURNED, undefined);
		// A message from a root Agent names it by its full id.
		await s.board(["card", "add", "WAIT", "--title", "另一个", "--agent", "cccc3333-dddd-eeee-ffff-000000000000"]);
		s.notice('<agent-message name="side" id="cccc3333">\n好了\n</agent-message>', { delivery: "followUp", sender: { id: "cccc3333", name: "side", fullId: "cccc3333-dddd-eeee-ffff-000000000000" } });
		await settle(s.emit);
		assert.equal(col(s.cards().find(c => c.title === "另一个")!), "Later");
	} finally { s.done(); }
});

test("records each result as handled once it reaches a card, so a reload after the ack lights nothing again", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		s.branch.push({ id: "a0", type: "message", message: { role: "assistant", content: [] } });
		s.notice(...result("aaaa1111", "tg-check"));
		await settle(s.emit);
		const id = (await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "tg-check"])).trim();
		await s.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: {} });
		await s.board(["card", "ack", id]);
		await settle(s.emit);
		await s.emit("agent_settled", { aborted: false });
		assert.equal(s.cards()[0]!.props.RETURNED, undefined);
		const again = setup({ at: s.dir, branch: s.branch });
		await again.emit("session_start", { reason: "reload" });
		await settle(again.emit);
		assert.equal(again.cards()[0]!.props.RETURNED, undefined);
		const state = JSON.parse(readFileSync(join(s.dir, "state", "main-1.json"), "utf8"));
		assert.deepEqual(state, { mark: s.branch.at(-1).id, done: [], board: [] });
	} finally { s.done(); }
});

test("moves the mark past handled notices, reads an unreadable state file as none, and takes the annotated message as picked up", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		writeFileSync(join(s.dir, "state", "main-1.json"), "{not json");
		await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "tg-check"]);
		s.notice(...result("aaaa1111", "tg-check"));
		s.branch.push({ id: "a0", type: "message", message: { role: "assistant", content: [] } });
		await s.emit("session_start", { reason: "reload" });
		await settle(s.emit);
		assert.equal(col(s.cards()[0]!), "Doing");
		s.notice(...result("aaaa1111", "tg-check"));
		await settle(s.emit);
		assert.equal(col(s.cards()[0]!), "Later");
		await s.emit("session_start", { reason: "reload" });
		assert.deepEqual(JSON.parse(readFileSync(join(s.dir, "state", "main-1.json"), "utf8")), { mark: s.branch.at(-1).id, done: [], board: [] });
		await s.emit("tool_result", told("toolu_01aa", "第一条：Telegram 迁移做完了"));
		await s.emit("tool_result", told("toolu_01bb", "第二条：看板改好了，看看吗"));
		await s.emit("message_end", user('<response-annotations>[{"id":"x","text":"做完了","annotation":"好","source":{"messageId":"toolu_01aa","turnId":"t","startOffset":0,"endOffset":3}}]</response-annotations>'));
		await settle(s.emit);
		assert.deepEqual(s.cards().filter(c => c.section === "Unseen").map(c => c.props.MSG), ["toolu_01bb"]);
	} finally { s.done(); }
});

test("on another branch of the session, takes the notices before its last assistant message as handled", async () => {
	const s = setup();
	try {
		await s.emit("session_start", { reason: "startup" });
		await s.board(["card", "add", "WAIT", "--title", "查 Telegram", "--agent", "tg-check"]);
		s.branch.push({ id: "x1", type: "message", message: { role: "user", content: "别的分支" } });
		await s.emit("session_start", { reason: "reload" });
		// The kept mark (x1) is not on the branch now in view.
		s.branch.length = 0;
		s.notice(...result("aaaa1111", "tg-check"));
		s.branch.push({ id: "a1", type: "message", message: { role: "assistant", content: [] } });
		await s.emit("session_start", { reason: "reload" });
		await settle(s.emit);
		assert.equal(col(s.cards()[0]!), "Doing");
	} finally { s.done(); }
});
