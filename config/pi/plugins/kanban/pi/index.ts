import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Keeps the kanban (kanban.org, through core/kanban.mjs) in step with what the main Agent does, in the
// main session only: work handed to a helper moves its card, a helper's result moves the card to 等我 with a timer, and
// messages to the user that a reply did not pick up are listed as possibly unseen. At the end of a run it reminds the
// main Agent, once, of helpers without a card and of a user turn it never answered.
// It loads only when settings list it.

export interface Options {
	/** Runs kanban.mjs with these arguments and resolves with what it printed. */
	board?: (args: string[]) => Promise<string>;
	/** The main session's id, or undefined when there is none. */
	mainId?: () => Promise<string | undefined>;
	/** Where it keeps, per session, the notices it has handled. */
	stateDir?: string;
}

const KANBAN = fileURLToPath(new URL("../core/kanban.mjs", import.meta.url));
const run = (command: string, args: string[]) => new Promise<string>((done, fail) =>
	execFile(command, args, { encoding: "utf8" }, (error, out) => error ? fail(error) : done(out)));

// A reply picks up a message to the user when it names the message's id (as an App annotation does), or shares this
// many characters in a row with it.
const SHARED = 10;
const shares = (a: string, b: string, n: number) => {
	const short = a.length < b.length ? a : b, long = short === a ? b : a;
	for (let i = 0; i + n <= short.length; i++) if (long.includes(short.slice(i, i + n))) return true;
	return false;
};
// What the App adds to a message from it, invisible.
// kanban.mjs's options that take no value, and node's options that take one as the next word.
const FLAGS = new Set(["--preview", "--queued"]);
const NODE_VALUED = new Set(["-r", "--require", "--import", "--env-file", "--env-file-if-exists", "--loader"]);
// Whether a tool call shows the board: visualize named board, or kanban.mjs run with options only (no command), which
// renders it. The messages of a run that does are about the picture, not worth listing as unseen.
export function showsBoard(tool: string, input: { name?: unknown; command?: unknown } | undefined) {
	if (tool === "visualize") return input?.name === "board";
	if (tool !== "bash" || typeof input?.command !== "string") return false;
	return commandsOf(input.command).some(words => {
		// kanban.mjs as the script run: the command itself (past any NAME=value before it), or node's first word past its
		// own options and their values.
		let at = 0;
		while (/^\w+=/.test(words[at] ?? "")) at++;
		if (/(^|\/)node$/.test(words[at] ?? "")) do at += NODE_VALUED.has(words[at]!) ? 2 : 1; while (words[at]?.startsWith("-"));
		if (!/kanban\.mjs$/.test(words[at] ?? "")) return false;
		for (let i = at + 1; i < words.length; i++) {
			const w = words[i]!;
			// A word that is no option, or any after `--`, is a command: kanban.mjs does that, not render.
			if (w === "--") return i === words.length - 1;
			if (!w.startsWith("-")) return false;
			if (!w.includes("=") && !FLAGS.has(w)) i++;
		}
		return true;
	});
}
// A shell line's commands, each its words: separators are ; & | and a line break, though not inside quotes; a backslash
// escapes the next character as the shell has it (in double quotes only before " \ $ ` or a line break), and before a
// line break joins the two lines. A heredoc's body (after << and up to its tag's line) is text, not commands.
function commandsOf(line: string) {
	const commands: string[][] = [[]];
	let word = "", quote = "", has = false;
	const end = () => { if (has) commands.at(-1)!.push(word); word = ""; has = false; };
	const heredocs: { tag: string; tabs: boolean }[] = [];
	// How deep in $(( … )), where << shifts.
	let arith = 0;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (!quote && line.startsWith("$((", i)) arith++;
		if (!quote && arith && line.startsWith("))", i)) arith--;
		// <<< is a here-string, whole.
		if (!quote && line.startsWith("<<<", i)) { end(); i += 2; continue; }
		if (!quote && !arith && line.startsWith("<<", i)) {
			end();
			const m = /^<<(-?)[ \t]*(['"]?)([A-Za-z_][\w.-]*)\2/.exec(line.slice(i));
			if (m) { heredocs.push({ tag: m[3]!, tabs: m[1] === "-" }); i += m[0].length - 1; continue; }
		}
		if (!quote && ch === "\n" && heredocs.length) {
			// Past each body: the lines up to the one that is its tag (less leading tabs with <<-).
			for (const { tag, tabs } of heredocs.splice(0)) {
				while (i < line.length) {
					const next = line.indexOf("\n", i + 1), body = line.slice(i + 1, next < 0 ? line.length : next);
					i = next < 0 ? line.length : next;
					if ((tabs ? body.replace(/^\t+/, "") : body) === tag) break;
				}
			}
			end();
			if (commands.at(-1)!.length) commands.push([]);
			i--;
			continue;
		}
		if (ch === "\\" && quote !== "'" && (quote !== "\"" || "\"\\$`\n".includes(line[i + 1] ?? ""))) {
			if (line[++i] !== "\n") { word += line[i] ?? ""; has = true; }
			continue;
		}
		if (quote) { if (ch === quote) quote = ""; else word += ch; continue; }
		if (ch === "'" || ch === "\"") { quote = ch; has = true; }
		else if (";&|\n".includes(ch)) { end(); if (commands.at(-1)!.length) commands.push([]); }
		else if (/\s/.test(ch)) end();
		else { word += ch; has = true; }
	}
	end();
	return commands;
}
const clean = (text: string) => text.replace(/[\u2063\u200b]/g, "").replace(/\s+/g, " ");
const textOf = (content: unknown) => typeof content === "string" ? content
	: Array.isArray(content) ? content.map(p => (p as { text?: string }).text ?? "").join("\n") : "";

type Entry = { id: string; type: string; customType?: string; content?: unknown; details?: unknown; message?: { role?: string; content?: unknown; toolName?: string; toolCallId?: string; isError?: boolean; details?: unknown } };
// A result carries the keys of the notice results it stands for (`<entry id>#<n>`), handled once it reaches a card.
type Event = { kind: "sent" | "result" | "ack"; name: string; queued?: boolean; notes?: string[] };

// The helpers a pi-agents notice is from: each result it carries, or the helper that sent the message (a write is only
// a note). From its details when present, else from the tag the notice starts with.
function handedBack(entry: Entry): { id: string; name: string }[] {
	const details = entry.details as { delivery?: string; results?: { id?: string; name?: string }[]; sender?: { id?: string; name?: string; fullId?: string } } | undefined;
	if (details?.results?.length) return details.results.filter(r => r.id).map(r => ({ id: r.id!, name: r.name ?? "" }));
	if (details?.sender?.id) return details.delivery === "write" ? [] : [{ id: details.sender.fullId ?? details.sender.id, name: details.sender.name ?? "" }];
	const m = /^<agent-result name="([^"]*)" id="([^"]*)"/.exec(textOf(entry.content));
	return m ? [{ id: m[2]!, name: m[1]! }] : [];
}

export function boardHooks(pi: ExtensionAPI, {
	board = args => run(process.execPath, [KANBAN, ...args]),
	mainId = () => run("pd", ["main", "--id"]).then(out => out.trim() || undefined, () => undefined),
	stateDir = join(homedir(), ".local/state/pi/kanban"),
}: Options = {}) {
	let active = false;
	// kanban.mjs runs one at a time, in the order the events came; a failed run is skipped, as the kanban is not the work.
	let queue: Promise<unknown> = Promise.resolve();
	const later = (args: string[]) => (queue = queue.then(() => board(args)).catch(() => "")) as Promise<string>;
	// One key per helper: its events carry its full id or its short one. A full id is a key of its own; a short one (a
	// prefix of at least 6 characters) stands for the one full id it starts, if exactly one.
	const helpers: string[] = [];
	const full = (id: string) => id.length >= 20;
	const keyOf = (id: string) => {
		if (helpers.includes(id)) return id;
		const like = full(id) ? [] : helpers.filter(k => full(k) && id.length >= 6 && k.startsWith(id));
		return like.length === 1 ? like[0]! : (helpers.push(id), id);
	};
	const names = new Map<string, string>();
	// The notice results handled, kept on disk per session so a reload does not count them again: a mark, the entry up to
	// which every notice is handled, and the keys handled after it.
	let mark: string | undefined, done = new Set<string>(), stateFile = "", saving: Promise<unknown> = Promise.resolve();
	// The messages sent in a run that showed the board, the latest 50, kept on disk too.
	let boardIds: string[] = [];
	// Saves are written one after another, each whole (a temporary file renamed over the last).
	const persist = () => {
		const snapshot = JSON.stringify({ mark, done: [...done], board: boardIds }), file = stateFile;
		saving = saving.then(() => mkdir(stateDir, { recursive: true }))
			.then(() => writeFile(`${file}.tmp`, snapshot)).then(() => rename(`${file}.tmp`, file)).catch(() => {});
	};
	const settle = (notes: string[] = []) => {
		if (!notes.length) return;
		for (const n of notes) done.add(n);
		persist();
	};
	// A helper's latest event while it has no card, applied again once it has one. A result is handled when it reaches a
	// card, when an ack drops it, or when newer work for the helper takes its place.
	const pending = new Map<string, Event>(), inFlight = new Set<Event>();
	const apply = (id: string, e: Event) => {
		const key = keyOf(id), waiting = pending.get(key);
		if (e.kind === "ack") {
			if (waiting?.kind === "result") { pending.delete(key); settle(waiting.notes); }
		} else {
			if (waiting && waiting !== e) settle(waiting.notes);
			pending.set(key, e);
		}
		inFlight.add(e);
		return later(["agent", e.kind, id, e.name, ...(e.queued ? ["--queued"] : [])]).then(card => {
			inFlight.delete(e);
			if (card.trim() && pending.get(key) === e) { pending.delete(key); settle(e.notes); }
			return card.trim();
		});
	};
	// Events still without a card, tried again; one on its way to kanban.mjs waits for its answer.
	const replay = () => { for (const [id, e] of [...pending]) if (!inFlight.has(e)) apply(id, e); };
	// The session entries already read, so each pi-agents notice moves a card once.
	const read = new Set<string>();
	// Messages to the user since the user last spoke: the message_user call's id, its text, the run it came in, and
	// whether that run showed the board (such a message still counts as one the user can answer).
	let sent: { id: string; text: string; run: number; board?: boolean }[] = [];
	// The run now, and whether it showed the board.
	let runNo = 0, shown = false;
	// This run, from its start until it settles.
	let userTurn = false, told = 0, reminded = false;
	let touched = new Map<string, string>(), results = new Set<string>();

	// Reads the notices pi-agents added since last time: some reach the session without a message event.
	const scan = (ctx: ExtensionContext) => {
		for (const entry of ctx.sessionManager.getBranch() as Entry[]) {
			if (read.has(entry.id)) continue;
			read.add(entry.id);
			if (entry.type === "custom_message" && entry.customType === "pi-agents") take(entry);
		}
	};
	// Each result of a notice not yet handled.
	const take = (entry: Entry) => handedBack(entry).forEach(({ id, name }, n) => {
		const note = `${entry.id}#${n}`;
		if (done.has(note)) return;
		const key = keyOf(id), known = names.get(key) || name;
		if (known) names.set(key, known);
		results.add(key);
		apply(id, { kind: "result", name: known, notes: [note] });
	});
	const isMain = async (ctx: ExtensionContext) => (await mainId()) === ctx.sessionManager.getSessionId();

	pi.on("session_start", async (_event, ctx) => {
		active = await isMain(ctx);
		// A save still on its way (a run that just settled) lands before the file is read back.
		await saving;
		stateFile = join(stateDir, `${ctx.sessionManager.getSessionId()}.json`);
		const kept = await readFile(stateFile, "utf8").then(t => JSON.parse(t) as { mark?: string; done?: string[]; board?: string[] }).catch(() => undefined);
		boardIds = Array.isArray(kept?.board) ? kept.board : [];
		const branch = ctx.sessionManager.getBranch() as Entry[];
		// With nothing kept for this session yet, or a mark not on this branch (another branch of the tree), the notices before
		// the last assistant message are taken as handled.
		const keptAt = kept && Array.isArray(kept.done) ? branch.findIndex(e => e.id === kept.mark) : -1;
		const markAt = keptAt >= 0 ? keptAt : branch.findLastIndex(e => e.type === "message" && e.message?.role === "assistant");
		done = new Set(kept && Array.isArray(kept.done) ? kept.done : []);
		read.clear();
		sent = [];
		// What the session already holds: the helpers' names, the messages to the user since they last spoke (still waiting
		// for a reply), and the notices after the mark not yet handled, which count now.
		const notices: [Entry, number][] = [];
		branch.forEach((entry, i) => {
			read.add(entry.id);
			const m = entry.type === "message" ? entry.message : undefined;
			if (m?.role === "user") sent = [];
			const details = m?.details as { toUser?: { text?: unknown }; id?: string; name?: string } | undefined;
			if (m?.role === "toolResult" && m.toolName === "message_user" && !m.isError && typeof details?.toUser?.text === "string") sent.push({ id: m.toolCallId ?? "", text: details.toUser.text, run: runNo, board: boardIds.includes(m.toolCallId ?? "") });
			if (m?.role === "toolResult" && m.toolName === "agent" && !m.isError && details?.id && details.name) names.set(keyOf(details.id), details.name);
			if (i > markAt && entry.type === "custom_message" && entry.customType === "pi-agents") notices.push([entry, i]);
		});
		// The mark moves up to just before the first notice with a result not handled; the keys before it are dropped.
		const open = notices.filter(([e]) => handedBack(e).some((_, n) => !done.has(`${e.id}#${n}`)));
		const upTo = open.length ? open[0]![1] - 1 : branch.length - 1;
		mark = branch[upTo]?.id;
		const after = new Set(branch.slice(upTo + 1).map(e => e.id));
		done = new Set([...done].filter(n => after.has(n.slice(0, n.lastIndexOf("#")))));
		persist();
		if (active) for (const [entry] of open) take(entry);
		await queue;
		await saving;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		// A new main session is recorded as main only after it starts, and another session can become main later: ask again
		// at each run's start.
		active = await isMain(ctx);
		if (!active) return;
		if (event.messageType === "user") userTurn = true;
		runNo++;
		shown = false;
		scan(ctx);
		replay();
	});

	// The user's message as Pi took it: the message it answers is picked up, the others sent since the user last spoke
	// may have gone unseen (kanban.mjs keeps those that ask something).
	pi.on("message_end", event => {
		const message = event.message as { role?: string; content?: unknown };
		if (!active || message.role !== "user") return;
		userTurn = true;
		if (!sent.length) return;
		const text = clean(textOf(message.content));
		// An App annotation names the message it quotes in source.messageId; an older one only quotes its text.
		const quoted = new Set([...text.matchAll(/"messageId"\s*:\s*"([^"]+)"/g)].map(m => m[1]!));
		const picked = sent.filter(m => quoted.has(m.id) || text.includes(m.id) || shares(text, clean(m.text), SHARED));
		for (const m of sent) if (!(picked.length ? picked : [sent.at(-1)!]).includes(m) && !m.board) later(["unseen", "add", `--msg=${m.id}`, `--text=${m.text}`]);
		sent = [];
	});

	// Before any tool runs, the notice that started this run counts, so a card change the tool makes comes after it.
	pi.on("tool_call", async (_event, ctx) => {
		if (!active) return;
		scan(ctx);
		replay();
		await queue;
	});

	pi.on("tool_result", (event, ctx) => {
		if (!active || event.isError) return;
		// The notice that started this run is in the session by now; read it before what the assistant does about it.
		scan(ctx);
		const input = event.input as { action?: string; name?: string; target?: unknown; deliverAs?: string; command?: unknown };
		if (showsBoard(event.toolName, input)) shown = true;
		if (event.toolName === "agent" && (input.action === "spawn" || (input.action === "send" && input.deliverAs !== "write"))) {
			const details = event.details as { id?: string; name?: string; queued?: boolean } | undefined;
			if (!details?.id) return;
			const key = keyOf(details.id), name = details.name ?? input.name ?? names.get(key) ?? (typeof input.target === "string" ? input.target : "");
			names.set(key, name);
			touched.set(details.id, name);
			apply(details.id, { kind: "sent", name, queued: details.queued });
		} else if (event.toolName === "message_user") {
			const text = (event.details as { toUser?: { text?: unknown } } | undefined)?.toUser?.text;
			if (typeof text !== "string") return;
			sent.push({ id: event.toolCallId, text, run: runNo });
			told++;
			// Telling the user is the assistant's answer to the results that came in this run.
			for (const key of results) apply(key, { kind: "ack", name: names.get(key) ?? "" });
			results.clear();
		}
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (!active) return;
		scan(ctx);
		replay();
		await queue;
		await saving;
		if (reminded) return;
		const lines: string[] = [];
		if (touched.size) {
			const missing = (await later(["agent", "missing", ...[...touched].map(([id, name]) => `${id}:${name}`)]))
				.split("\n").filter(Boolean).map(h => { const [id, name] = h.split(":"); return name ? `${name} (${id})` : id; });
			if (missing.length) lines.push(`No board card for: ${missing.join(", ")}. Add a card with \`kanban.mjs card add WAIT --title <title> --agent <agent id>\`, or attach to an existing card with \`kanban.mjs card set <card id> --agent <agent id>\`.`);
		}
		if (userTurn && !told) lines.push("The user sent a message this turn that has no reply yet. Reply with message_user before ending the turn.");
		if (!lines.length) return;
		reminded = true;
		return { entries: [...event.entries, { type: "custom_message", customType: "kanban", content: lines.join("\n"), display: false }], continue: true };
	});

	pi.on("agent_settled", () => {
		if (shown) {
			for (const m of sent) if (m.run === runNo) { m.board = true; boardIds.push(m.id); }
			boardIds = boardIds.slice(-50);
			persist();
		}
		userTurn = false; told = 0; reminded = false; shown = false;
		touched = new Map(); results = new Set();
	});
}

export default function (pi: ExtensionAPI) {
	boardHooks(pi);
}
