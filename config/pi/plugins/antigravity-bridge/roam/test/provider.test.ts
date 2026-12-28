// The provider a session's worker sends Antigravity requests through (`antigravityRequests`), with `agy`'s ACP
// connection and its native usage stood in: Antigravity's folder (`GEMINI_HOME`) is a temporary one, where the core
// writes an imported history as `agy` would read it.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-roam/v1";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { type AntigravityRequests, antigravityRequests } from "../provider.ts";

const { createNativeTrajectoryDb } = createRequire(import.meta.url)("../../test/antigravity-helpers.cjs") as {
	createNativeTrajectoryDb(path: string, options: { sessionId: string }): unknown;
};

const root = realpathSync(mkdtempSync(join(tmpdir(), "antigravity-provider-")));
// Antigravity's own folder, where the core reads native usage and writes imported histories.
const gemini = join(root, "gemini");
mkdirSync(gemini);
process.env.GEMINI_HOME = gemini;

const MODEL = {
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: "antigravity",
	provider: "antigravity",
	baseUrl: "https://cloudcode-pa.googleapis.com",
	reasoning: true,
	thinkingLevelMap: {
		off: null,
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: null,
	},
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 256_000,
	maxTokens: 65_536,
} as Model<Api>;

const agentCapabilities = {
	_meta: { antigravity: { systemPrompt: { append: true } } },
	mcpCapabilities: { http: true },
	promptCapabilities: { image: true, embeddedContext: true },
	sessionCapabilities: { close: {} },
};
const configOptions = [
	{ id: "model", category: "model", type: "select", options: [{ value: MODEL.id }] },
	{
		id: "thinking_level",
		category: "thought_level",
		options: ["low", "medium", "high", "xhigh"].map((value) => ({ value })),
	},
];

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };
const deferred = <T>(): Deferred<T> => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
};

/** One stand-in `agy acp`: the calls it took, its prompts, and what it answers when told. */
type Connection = {
	readonly profile?: { geminiDir: string; historyTarget?: true };
	readonly calls: { method: string; params: Record<string, unknown> }[];
	readonly prompts: (Deferred<unknown> & { params: { prompt: { type: string; text?: string }[] } })[];
	closed: boolean;
	sessionId?: string;
	/** Calls Pi's tool `name` through the connection's MCP server, as `agy` does. */
	tool(name: string, args: unknown): Promise<unknown>;
	answer(text: string): void;
};

/** The core's `connect`, stood in: each connection answers ACP as `agy` 1.5.15 does, as the test says. */
function standIn() {
	const connections: Connection[] = [];
	const connect = async (
		_cwd: string,
		handlers: { update(params: unknown): void; tool(name: string, args: unknown): Promise<unknown> },
		tools: { name: string }[],
		_env: unknown,
		_signal: unknown,
		profile?: { geminiDir: string; historyTarget?: true },
	) => {
		const connection = {
			profile,
			calls: [] as Connection["calls"],
			prompts: [] as Connection["prompts"],
			closed: false,
			sessionId: undefined as string | undefined,
			initialized: { agentCapabilities, agentInfo: { version: "1.5.15" } },
			mcpServer: tools.length
				? { name: "pi", type: "http", url: "http://fixture.invalid/mcp", headers: [] }
				: undefined,
			stopped: Promise.resolve(),
			tool: (name: string, args: unknown) => handlers.tool(name, args),
			cancel() {
				this.prompts.at(-1)?.resolve({ stopReason: "cancelled" });
			},
			close() {
				this.closed = true;
				return Promise.resolve();
			},
			setPromptWatchdog() {},
			request(method: string, params: Record<string, unknown>) {
				this.calls.push({ method, params });
				if (method === "session/new" || method === "session/resume") {
					this.sessionId = (params.sessionId as string | undefined) ?? randomUUID();
					if (method === "session/new" && profile?.historyTarget) {
						const path = join(profile.geminiDir, "antigravity-cli", "conversations", `${this.sessionId}.db`);
						createNativeTrajectoryDb(path, { sessionId: this.sessionId });
					}
					return Promise.resolve({ sessionId: this.sessionId, configOptions });
				}
				if (method === "session/close" || method === "session/set_config_option") return Promise.resolve({});
				if (method === "session/prompt") {
					const prompt = { ...deferred<unknown>(), params: params as Connection["prompts"][number]["params"] };
					this.prompts.push(prompt);
					return prompt.promise;
				}
				throw new Error(`Unexpected request: ${method}`);
			},
			answer(text: string) {
				handlers.update({
					sessionId: this.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
				});
				handlers.update({ sessionId: this.sessionId, update: { sessionUpdate: "usage_update", used: 10 } });
				this.prompts.at(-1)!.resolve({ stopReason: "end_turn" });
			},
		};
		connections.push(connection);
		return connection;
	};
	// Native usage read from `agy`'s database, stood in: every generation intact.
	const usageReader = () => ({
		beginPrompt() {},
		observeContext() {},
		readTool: () => ({
			generationIndex: 0,
			input: 1,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1,
			generations: [{ index: 0, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }],
			contextIntegrity: { status: "intact" },
		}),
		readCompletion: (used: number) => ({
			generationIndex: 1,
			input: used,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: used,
			generations: [{ index: 1, input: used, output: 0, cacheRead: 0, cacheWrite: 0 }],
			contextIntegrity: { status: "intact" },
		}),
	});
	return { connections, connect: connect as never, usageReader: usageReader as never };
}

const user = (text: string): Message => ({ role: "user", content: text, timestamp: Date.now() });
const ECHO = { name: "echo", description: "Echo", parameters: { type: "object", properties: {} } };

/** A request's transcript, as Durable sends it: a system message giving the tool `echo`, then `messages`. */
const transcript = (messages: Message[]) =>
	({
		messages: [
			{
				role: "system",
				content: "",
				sections: { identity: "You are Pi. Use `echo`." },
				toolsAdded: [ECHO],
				timestamp: 0,
			},
			...messages,
		],
	}) as unknown as TranscriptContext;

/** Durable's system entry changing the prompt's `sections`. */
const systemEntry = (sections: Record<string, string>) =>
	({ role: "system", content: "", sections, timestamp: 2 }) as unknown as Message;

/** Waits until `connections` has `count` connections whose last has a prompt. */
async function prompted(connections: readonly Connection[], count: number): Promise<Connection> {
	for (let i = 0; i < 200 && !(connections.length >= count && connections[count - 1]!.prompts.length > 0); i++)
		await new Promise((resolve) => setImmediate(resolve));
	assert.ok(connections[count - 1]?.prompts.length, "agy prompted");
	return connections[count - 1]!;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

let dir: string;
let cwd: string;
let opened: AntigravityRequests[];
beforeEach(() => {
	const at = mkdtempSync(join(root, "case-"));
	dir = join(at, "worker", "antigravity");
	cwd = join(at, "project");
	mkdirSync(cwd, { recursive: true });
	opened = [];
});
afterEach(async () => {
	await Promise.all(opened.map((requests) => requests.close()));
});

/** A worker's provider over `dir`, closed after the case. */
function open(agy: ReturnType<typeof standIn>, idleMs?: number, localTools?: () => boolean): AntigravityRequests {
	const requests = antigravityRequests({
		dir,
		cwd: () => cwd,
		localTools,
		connect: agy.connect,
		usageReader: agy.usageReader,
		idleMs,
	});
	opened.push(requests);
	return requests;
}

/** A conversation's first exchange: "hi", answered "hello". */
async function hello(requests: AntigravityRequests, agy: ReturnType<typeof standIn>) {
	const asked = [user("hi")];
	const stream = requests.provider.streamSimple(MODEL, transcript(asked), { sessionId: "conv-1" });
	(await prompted(agy.connections, 1)).answer("hello");
	const answer: AssistantMessage = await stream.result();
	assert.equal(answer.stopReason, "stop");
	return { asked, answer };
}

/** A conversation's request that calls `echo`, its response in: the call, `agy` waiting for its result. */
async function calling(requests: AntigravityRequests, agy: ReturnType<typeof standIn>, signal?: AbortSignal) {
	const asked = [user("echo")];
	const stream = requests.provider.streamSimple(MODEL, transcript(asked), { sessionId: "conv-1", signal });
	const connection = await prompted(agy.connections, 1);
	const result = connection.tool("echo", {}).catch((error: unknown) => error);
	const answer = await stream.result();
	assert.equal(answer.stopReason, "toolUse");
	const call = answer.content.find((block) => block.type === "toolCall")!;
	const toolResult: Message = {
		role: "toolResult",
		toolCallId: call.id,
		toolName: "echo",
		content: [{ type: "text", text: "echoed" }],
		isError: false,
		timestamp: Date.now(),
	};
	return { asked, answer, connection, result, toolResult };
}

describe("a conversation's requests", () => {
	it("answers through agy, and resumes its session from the worker's directory after the worker stopped", async () => {
		const agy = standIn();
		const first = open(agy);
		const { asked, answer } = await hello(first, agy);
		assert.deepEqual(answer.content, [{ type: "text", text: "hello" }]);
		assert.equal(readdirSync(dir).length, 1, "its checkpoint saved");
		await first.close();
		assert.equal(agy.connections[0]!.closed, true);

		const next = open(agy);
		const again = next.provider.streamSimple(MODEL, transcript([...asked, answer, user("again")]), {
			sessionId: "conv-1",
		});
		const resumed = await prompted(agy.connections, 2);
		assert.deepEqual(
			resumed.calls.find(({ method }) => method.startsWith("session/")),
			{
				method: "session/resume",
				params: { ...resumed.calls[0]!.params, sessionId: agy.connections[0]!.sessionId },
			},
		);
		assert.deepEqual(resumed.prompts[0]!.params.prompt, [{ type: "text", text: "again" }]);
		resumed.answer("hello again");
		assert.equal((await again.result()).stopReason, "stop");
	});

	it("saves an imported tool result too long for agy for the session's `read` only when its tools are on this machine", async () => {
		const READ = { name: "read", description: "Read", parameters: { type: "object", properties: {} } };
		for (const [localTools, saved] of [
			[() => true, true],
			[() => false, false],
			[undefined, false],
		] as const) {
			const agy = standIn();
			const requests = open(agy, undefined, localTools);
			const body = `${"r".repeat(60_000)}END`;
			const messages = [
				user("read it"),
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
					stopReason: "toolUse",
					timestamp: 0,
				},
				{
					role: "toolResult",
					toolCallId: "c1",
					toolName: "read",
					content: [{ type: "text", text: body }],
					isError: false,
					timestamp: 0,
				},
				{ role: "assistant", content: [{ type: "text", text: "read" }], stopReason: "stop", timestamp: 0 },
				user("next"),
			] as unknown as Message[];
			const context = transcript(messages);
			(context.messages[0] as unknown as { toolsAdded: unknown[] }).toolsAdded = [ECHO, READ];
			const stream = requests.provider.streamSimple(MODEL, context, { sessionId: `conv-${randomUUID()}` });
			const active = await prompted(agy.connections, 2);
			const file = join(
				gemini,
				"antigravity-cli",
				"brain",
				agy.connections[0]!.sessionId!,
				".system_generated",
				"steps",
				"2",
				"output.txt",
			);
			assert.equal(existsSync(file), saved);
			if (saved) assert.equal(readFileSync(file, "utf8"), body);
			active.answer("done");
			assert.equal((await stream.result()).stopReason, "stop");
		}
	});

	it("stops agy once its conversation sat idle, and resumes the session with the next request", async () => {
		const agy = standIn();
		const requests = open(agy, 20);
		const { asked, answer } = await hello(requests, agy);
		assert.equal(agy.connections[0]!.closed, false);
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(agy.connections[0]!.closed, true);
		assert.equal(readdirSync(dir).length, 1, "its checkpoint kept");
		const again = requests.provider.streamSimple(MODEL, transcript([...asked, answer, user("again")]), {
			sessionId: "conv-1",
		});
		const resumed = await prompted(agy.connections, 2);
		assert.equal(readdirSync(dir).length, 0, "the saved checkpoint taken");
		assert.deepEqual(
			resumed.calls.find(({ method }) => method.startsWith("session/")),
			{
				method: "session/resume",
				params: { ...resumed.calls[0]!.params, sessionId: agy.connections[0]!.sessionId },
			},
		);
		assert.deepEqual(resumed.prompts[0]!.params.prompt, [{ type: "text", text: "again" }]);
		resumed.answer("hello again");
		assert.equal((await again.result()).stopReason, "stop");
	});

	it("runs a request without a session id once, keeping nothing", async () => {
		const agy = standIn();
		const requests = open(agy);
		const stream = requests.provider.streamSimple(MODEL, transcript([user("title?")]), {});
		(await prompted(agy.connections, 1)).answer("A title");
		assert.equal((await stream.result()).stopReason, "stop");
		await tick();
		assert.equal(agy.connections[0]!.closed, true);
		assert.equal(existsSync(dir), false, "nothing saved");
	});

	it("runs a request asking for no caching (a compaction's) beside its conversation, keeping its session", async () => {
		const agy = standIn();
		const requests = open(agy);
		await hello(requests, agy);
		const saved = readFileSync(join(dir, readdirSync(dir)[0]!), "utf8");
		const stream = requests.provider.streamSimple(MODEL, transcript([user("summarize")]), {
			sessionId: "conv-1",
			cacheRetention: "none",
		});
		(await prompted(agy.connections, 2)).answer("A summary");
		assert.equal((await stream.result()).stopReason, "stop");
		await tick();
		assert.equal(agy.connections[0]!.closed, false, "the conversation's session kept");
		assert.equal(agy.connections[1]!.closed, true);
		assert.equal(readFileSync(join(dir, readdirSync(dir)[0]!), "utf8"), saved, "its checkpoint untouched");
	});

	it("keeps agy waiting for a tool result when Durable's invocation ends after the response", async () => {
		const agy = standIn();
		const requests = open(agy);
		const invocation = new AbortController();
		const { asked, answer, connection, result, toolResult } = await calling(requests, agy, invocation.signal);
		invocation.abort(new Error("Task invocation has ended"));
		await tick();
		assert.equal(connection.closed, false, "still waiting for the result");
		const next = requests.provider.streamSimple(MODEL, transcript([...asked, answer, toolResult]), {
			sessionId: "conv-1",
			signal: new AbortController().signal,
		});
		assert.deepEqual(await result, { content: toolResult.content, isError: false });
		connection.answer("echoed it");
		assert.equal((await next.result()).stopReason, "stop");
		assert.equal(agy.connections.length, 1, "one agy prompt for the whole turn");
	});

	it("stops a request whose signal aborts before the response is in", async () => {
		const agy = standIn();
		const requests = open(agy);
		const stop = new AbortController();
		const stream = requests.provider.streamSimple(MODEL, transcript([user("hi")]), {
			sessionId: "conv-1",
			signal: stop.signal,
		});
		const running = await prompted(agy.connections, 1);
		stop.abort();
		assert.equal((await stream.result()).stopReason, "aborted");
		assert.equal(running.closed, true);
	});

	it("ends the running requests when the worker closes, one with no session id too", async () => {
		const agy = standIn();
		const requests = open(agy);
		const streams = [requests.provider.streamSimple(MODEL, transcript([user("hi")]), { sessionId: "conv-1" })];
		await prompted(agy.connections, 1);
		streams.push(requests.provider.streamSimple(MODEL, transcript([user("title?")]), {}));
		await prompted(agy.connections, 2);
		await requests.close();
		for (const stream of streams) {
			const ended = await stream.result();
			assert.ok(ended.stopReason === "aborted" || ended.stopReason === "error", ended.stopReason);
		}
		assert.ok(agy.connections.every((connection) => connection.closed));
	});

	it("continues from a tool result after each compaction placed, as Pi does after its own, also one with the same summary", async () => {
		const agy = standIn();
		const requests = open(agy);
		const { answer, connection, result, toolResult } = await calling(requests, agy);
		// Durable's compaction entry, the first message after the system's.
		const compacted = (timestamp: number): Message => ({
			role: "user",
			content:
				"The conversation history before this point was compacted into the following summary:\n\n<summary>\n" +
				"The user asked for an echo.\n</summary>",
			timestamp,
		});
		const next = requests.provider.streamSimple(MODEL, transcript([compacted(1), answer, toolResult]), {
			sessionId: "conv-1",
		});
		// The history imported into a new native session (connection 2), resumed by connection 3.
		const resumed = await prompted(agy.connections, 3);
		assert.equal(connection.closed, true, "the parked session ended");
		assert.ok((await result) instanceof Error);
		assert.equal(agy.connections[1]!.profile?.historyTarget, true);
		assert.deepEqual(resumed.prompts[0]!.params.prompt, [
			{ type: "text", text: "Continue from the tool result above." },
		]);
		// It calls the tool again; a second compaction, with the same summary, is placed before its result.
		const again = resumed.tool("echo", {}).catch((error: unknown) => error);
		const second = await next.result();
		assert.equal(second.stopReason, "toolUse");
		const call = second.content.find((block) => block.type === "toolCall")!;
		const last = requests.provider.streamSimple(
			MODEL,
			transcript([compacted(2), second, { ...toolResult, toolCallId: call.id }]),
			{ sessionId: "conv-1" },
		);
		const resumedAgain = await prompted(agy.connections, 5);
		assert.ok((await again) instanceof Error);
		assert.deepEqual(resumedAgain.prompts[0]!.params.prompt, [
			{ type: "text", text: "Continue from the tool result above." },
		]);
		resumedAgain.answer("echoed it");
		assert.equal((await last.result()).stopReason, "stop");
	});

	for (const [what, delta] of [
		["a prompt section arrived (Roam's skills)", { skills: "<available_skills>\n</available_skills>" }],
		[
			"a section's text moved to one whose tool names the core projects",
			{ identity: "", rules: "You are Pi. Use `echo`." },
		],
	] as const)
		it(`continues from a tool result when ${what} during the tool call`, async () => {
			const agy = standIn();
			const requests = open(agy);
			const { asked, answer, connection, result, toolResult } = await calling(requests, agy);
			// Durable's system entry adding a section, placed after the tool's result.
			const skills = systemEntry(delta);
			const context = transcript([...asked, answer, toolResult]);
			const next = requests.provider.streamSimple(
				MODEL,
				{ ...context, messages: [...context.messages, skills] },
				{ sessionId: "conv-1" },
			);
			// The history imported into a new native session (connection 2), resumed by connection 3.
			const resumed = await prompted(agy.connections, 3);
			assert.equal(connection.closed, true, "the parked session ended");
			assert.ok((await result) instanceof Error);
			assert.deepEqual(resumed.prompts[0]!.params.prompt, [
				{ type: "text", text: "Continue from the tool result above." },
			]);
			resumed.answer("echoed it");
			assert.equal((await next.result()).stopReason, "stop");
		});

	it("keeps a parked tool call when a system entry leaves the prompt as it was", async () => {
		const agy = standIn();
		const requests = open(agy);
		const { asked, answer, connection, result, toolResult } = await calling(requests, agy);
		const context = transcript([...asked, answer, toolResult]);
		// A system entry with a section that renders nothing.
		const same = systemEntry({ skills: "" });
		const next = requests.provider.streamSimple(
			MODEL,
			{ ...context, messages: [...context.messages, same] },
			{ sessionId: "conv-1" },
		);
		assert.deepEqual(await result, { content: toolResult.content, isError: false });
		connection.answer("echoed it");
		assert.equal((await next.result()).stopReason, "stop");
		assert.equal(agy.connections.length, 1, "no new session");
	});

	it("keeps a request with no caching but its own payload hook (a generation's) on its conversation", async () => {
		const agy = standIn();
		const requests = open(agy);
		const stream = requests.provider.streamSimple(MODEL, transcript([user("hi")]), {
			sessionId: "conv-1",
			cacheRetention: "none",
			onPayload: () => undefined,
		});
		(await prompted(agy.connections, 1)).answer("hello");
		assert.equal((await stream.result()).stopReason, "stop");
		await tick();
		assert.equal(agy.connections[0]!.closed, false, "the conversation's session");
		assert.equal(readdirSync(dir).length, 1, "its checkpoint saved");
	});

	it("continues a parked tool call while a compaction's summary is not placed yet", async () => {
		const agy = standIn();
		const requests = open(agy);
		const { asked, answer, connection, result, toolResult } = await calling(requests, agy);
		// A background compaction answered; its summary is placed later.
		const summarizing = requests.provider.streamSimple(MODEL, transcript([user("summarize")]), {
			sessionId: "conv-1",
			cacheRetention: "none",
		});
		(await prompted(agy.connections, 2)).answer("echo");
		await summarizing.result();
		const next = requests.provider.streamSimple(MODEL, transcript([...asked, answer, toolResult]), {
			sessionId: "conv-1",
		});
		assert.deepEqual(await result, { content: toolResult.content, isError: false });
		connection.answer("echoed it");
		assert.equal((await next.result()).stopReason, "stop");
		assert.equal(agy.connections.length, 2, "no new session");
	});

	it("thinks at a level the model has: none gives its lowest, one above its highest its highest", async () => {
		const agy = standIn();
		const requests = open(agy);
		const levels: unknown[] = [];
		for (const [index, reasoning] of [undefined, "max"].entries()) {
			const stream = requests.provider.streamSimple(MODEL, transcript([user("hi")]), {
				...(reasoning === undefined ? {} : { reasoning: reasoning as "max" }),
			});
			const connection = await prompted(agy.connections, index + 1);
			levels.push(connection.calls.find(({ params }) => params.configId === "thinking_level")?.params.value);
			connection.answer("hello");
			await stream.result();
		}
		assert.deepEqual(levels, ["low", "xhigh"]);
	});
});

process.on("exit", () => rmSync(root, { recursive: true, force: true }));
