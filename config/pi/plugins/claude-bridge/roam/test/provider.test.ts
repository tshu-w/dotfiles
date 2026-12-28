// The provider a session's worker sends Claude Code requests through (`claudeCodeRequests`), with the Agent SDK's
// `query` stood in: Claude Code's sessions are written in a temporary Claude Code folder, as the SDK would.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-roam/v1";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { createSession } from "cc-session-io";
import { type ClaudeCodeRequests, claudeCodeRequests } from "../provider.ts";

const root = mkdtempSync(join(tmpdir(), "claude-code-provider-"));
// Claude Code's own folder, where the stand-in and the bridge read and write its sessions.
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");

const MODEL = {
	id: "claude-haiku-4-5",
	name: "Claude Haiku 4.5",
	api: "claude-code",
	provider: "claude-code",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8192,
} as Model<Api>;

/** One stand-in Claude Code query: its options, and what it answers when told. */
type Call = {
	readonly options: Record<string, unknown>;
	readonly sessionId: string;
	readonly closed: boolean;
	answer(text: string): void;
	/** Answers with a call of tool `echo`, as Claude Code does before it waits for the result. */
	call(id: string): void;
};

/** The SDK's `query`, stood in: each call writes a Claude Code session, then answers as the test says. */
function standIn(cwd: string) {
	const calls: Call[] = [];
	const query = ({ options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
		const queue: unknown[] = [];
		let wake: (() => void) | undefined;
		let closed = false;
		const forked = options.forkSession === true && typeof options.sessionId === "string";
		const session = createSession({
			projectPath: cwd,
			...(forked ? { sessionId: options.sessionId as string } : {}),
		});
		session.addUserMessage("fixture");
		const uuid = session.addAssistantMessage([{ type: "text", text: "fixture" }]);
		session.save();
		const sessionId =
			options.forkSession || options.resume === undefined ? session.sessionId : (options.resume as string);
		const emit = (message: unknown) => {
			queue.push(message);
			wake?.();
		};
		const event = (e: unknown) => emit({ type: "stream_event", parent_tool_use_id: null, event: e });
		const close = () => {
			closed = true;
			wake?.();
		};
		const call: Call = {
			options,
			sessionId,
			get closed() {
				return closed;
			},
			call(id) {
				event({ type: "message_start", message: { id: "msg", model: MODEL.id, usage: { input_tokens: 3 } } });
				event({
					type: "content_block_start",
					index: 0,
					content_block: { type: "tool_use", id, name: "mcp__pi__echo", input: {} },
				});
				event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } });
				// Claude Code records each block it keeps before the block's stop.
				emit({
					type: "assistant",
					uuid,
					message: { id: "msg", content: [{ type: "tool_use", id, name: "mcp__pi__echo", input: {} }] },
				});
				event({ type: "content_block_stop", index: 0 });
				event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } });
				event({ type: "message_stop" });
			},
			answer(text) {
				event({ type: "message_start", message: { id: "msg", model: MODEL.id, usage: { input_tokens: 3 } } });
				event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
				event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
				emit({ type: "assistant", uuid, message: { id: "msg", content: [{ type: "text", text }] } });
				event({ type: "content_block_stop", index: 0 });
				event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
				event({ type: "message_stop" });
				emit({ type: "assistant", uuid });
				emit({ type: "result", subtype: "success", is_error: false, result: text });
			},
		};
		calls.push(call);
		emit({ type: "system", subtype: "init", session_id: sessionId });
		return {
			accountInfo: async () => ({ apiProvider: "firstParty", subscriptionType: "max" }),
			close,
			interrupt: async () => {},
			return: async () => {
				close();
				return { done: true, value: undefined };
			},
			async *[Symbol.asyncIterator]() {
				while (!closed) {
					if (queue.length === 0)
						await new Promise<void>((resolve) => {
							wake = resolve;
						});
					wake = undefined;
					while (queue.length > 0 && !closed) yield queue.shift();
				}
			},
		};
	};
	return { calls, query: query as unknown as NonNullable<Parameters<typeof claudeCodeRequests>[0]["query"]> };
}

const user = (text: string): Message => ({ role: "user", content: text, timestamp: Date.now() });

/** A request's transcript, as Durable sends it. */
const transcript = (messages: Message[]) => ({ messages }) as TranscriptContext;

/** A transcript whose system message gives the tool `echo`. */
const withEcho = (messages: Message[]) =>
	transcript([
		{
			role: "system",
			content: "",
			toolsAdded: [{ name: "echo", description: "Echo", parameters: { type: "object", properties: {} } }],
			timestamp: 0,
		} as unknown as Message,
		...messages,
	]);

/** Waits until `calls` has `count` calls. */
async function started(calls: readonly Call[], count: number): Promise<Call> {
	for (let i = 0; i < 200 && calls.length < count; i++) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.length, count, "Claude Code started");
	return calls[count - 1]!;
}

let dir: string;
let cwd: string;
let opened: ClaudeCodeRequests[];
beforeEach(() => {
	const at = mkdtempSync(join(root, "case-"));
	dir = join(at, "worker", "claude-code");
	cwd = join(at, "project");
	mkdirSync(cwd, { recursive: true });
	opened = [];
});
afterEach(async () => {
	await Promise.all(opened.map((requests) => requests.close()));
});

/** A worker's provider over `dir`, closed after the case. */
function open(query: ReturnType<typeof standIn>["query"]): ClaudeCodeRequests {
	const requests = claudeCodeRequests({ dir, cwd: () => cwd, query });
	opened.push(requests);
	return requests;
}

describe("a conversation's requests", () => {
	it("answers through Claude Code, and resumes its session from the worker's directory after the worker stopped", async () => {
		const sdk = standIn(cwd);
		const first = open(sdk.query);
		const asked = [user("hi")];
		const stream = first.provider.streamSimple(MODEL, transcript(asked), { sessionId: "conv-1" });
		(await started(sdk.calls, 1)).answer("hello");
		const answer: AssistantMessage = await stream.result();
		assert.equal(answer.stopReason, "stop");
		assert.deepEqual(answer.content, [{ type: "text", text: "hello" }]);
		assert.equal(readdirSync(dir).length, 1, "its resume point saved");
		await first.close();

		const next = open(sdk.query);
		const again = next.provider.streamSimple(MODEL, transcript([...asked, answer, user("again")]), {
			sessionId: "conv-1",
		});
		const resumed = await started(sdk.calls, 2);
		assert.equal(resumed.options.resume, sdk.calls[0]!.sessionId);
		assert.notEqual(resumed.options.forkSession, true);
		resumed.answer("hello again");
		assert.equal((await again.result()).stopReason, "stop");
	});

	it("starts a conversation from another's history as a fork of its session", async () => {
		const sdk = standIn(cwd);
		const requests = open(sdk.query);
		const asked = [user("hi")];
		const stream = requests.provider.streamSimple(MODEL, transcript(asked), { sessionId: "conv-1" });
		(await started(sdk.calls, 1)).answer("hello");
		const answer = await stream.result();
		const other = requests.provider.streamSimple(MODEL, transcript([...asked, answer, user("other")]), {
			sessionId: "conv-2",
		});
		const forked = await started(sdk.calls, 2);
		assert.equal(forked.options.resume, sdk.calls[0]!.sessionId);
		assert.equal(forked.options.forkSession, true);
		forked.answer("forked");
		assert.equal((await other.result()).stopReason, "stop");
	});

	it("runs a request without a session id once, keeping nothing", async () => {
		const sdk = standIn(cwd);
		const requests = open(sdk.query);
		const stream = requests.provider.streamSimple(MODEL, transcript([user("title?")]), {});
		const once = await started(sdk.calls, 1);
		assert.equal(once.options.persistSession, false);
		once.answer("A title");
		assert.equal((await stream.result()).stopReason, "stop");
		assert.equal(existsSync(dir), false, "nothing saved");
	});

	it("ends the running requests when the worker closes, one with no session id too", async () => {
		const sdk = standIn(cwd);
		const requests = open(sdk.query);
		const streams = [
			requests.provider.streamSimple(MODEL, transcript([user("hi")]), { sessionId: "conv-1" }),
			requests.provider.streamSimple(MODEL, transcript([user("title?")]), {}),
		];
		await started(sdk.calls, 2);
		await requests.close();
		for (const stream of streams) {
			const ended = await stream.result();
			assert.ok(ended.stopReason === "aborted" || ended.stopReason === "error", ended.stopReason);
		}
		assert.ok(sdk.calls.every((call) => call.closed));
	});

	it("keeps Claude Code waiting for tool results when Durable's invocation ends after the response", async () => {
		const sdk = standIn(cwd);
		const requests = open(sdk.query);
		const invocation = new AbortController();
		const stream = requests.provider.streamSimple(MODEL, withEcho([user("echo")]), {
			sessionId: "conv-1",
			signal: invocation.signal,
		});
		(await started(sdk.calls, 1)).call("call-a");
		assert.equal((await stream.result()).stopReason, "toolUse");
		invocation.abort(new Error("Task invocation has ended"));
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(sdk.calls[0]!.closed, false, "still waiting for the result");
	});

	it("stops a request whose signal aborts before the response is in", async () => {
		const sdk = standIn(cwd);
		const requests = open(sdk.query);
		const stop = new AbortController();
		const stream = requests.provider.streamSimple(MODEL, transcript([user("hi")]), {
			sessionId: "conv-1",
			signal: stop.signal,
		});
		const running = await started(sdk.calls, 1);
		stop.abort();
		assert.equal((await stream.result()).stopReason, "aborted");
		// The bridge interrupts Claude Code first, then closes it.
		for (let i = 0; i < 100 && !running.closed; i++) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(running.closed, true);
	});

	it("runs a request asking for no caching (a compaction's) beside its conversation, saving nothing", async () => {
		const sdk = standIn(cwd);
		const requests = open(sdk.query);
		const stream = requests.provider.streamSimple(MODEL, transcript([user("summarize")]), {
			sessionId: "conv-1",
			cacheRetention: "none",
		});
		const summary = await started(sdk.calls, 1);
		assert.equal(summary.options.persistSession, false);
		summary.answer("A summary");
		assert.equal((await stream.result()).stopReason, "stop");
		assert.equal(existsSync(dir), false, "no resume point saved");
	});

	it("thinks at a level the model has: off on a model that always thinks gives its lowest", async () => {
		const sdk = standIn(cwd);
		const requests = open(sdk.query);
		const adaptive = {
			...MODEL,
			id: "claude-fable-5",
			reasoning: true,
			thinkingLevelMap: { xhigh: "xhigh", max: "max", off: null },
			compat: { forceAdaptiveThinking: true },
		} as Model<Api>;
		const stream = requests.provider.streamSimple(adaptive, transcript([user("hi")]), { sessionId: "conv-1" });
		const call = await started(sdk.calls, 1);
		assert.deepEqual(call.options.thinking, { type: "adaptive", display: "summarized" });
		// Its lowest level, minimal, is Claude Code's low effort.
		assert.equal(call.options.effort, "low");
		call.answer("hello");
		await stream.result();
	});

	it("keeps a generation asking for no caching on its conversation", async () => {
		const sdk = standIn(cwd);
		const requests = open(sdk.query);
		const stream = requests.provider.streamSimple(MODEL, transcript([user("hi")]), {
			sessionId: "conv-1",
			cacheRetention: "none",
			onPayload: (payload) => payload,
		});
		const call = await started(sdk.calls, 1);
		call.answer("hello");
		assert.equal((await stream.result()).stopReason, "stop");
		assert.equal(readdirSync(dir).length, 1, "its resume point saved");
	});
});

process.on("exit", () => rmSync(root, { recursive: true, force: true }));
