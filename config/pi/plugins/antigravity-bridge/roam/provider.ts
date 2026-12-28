// The pi-ai provider a session's worker sends Antigravity requests through: one bridge per conversation (Durable's
// provider session id), its checkpoint saved in the worker's directory, so a conversation resumes its Antigravity
// session after the worker stopped. A request with no session id, or one that must not replace the conversation's
// session (no continuation, or no caching: a compaction's), runs once on a bridge of its own, as on Pi.

import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Api, type Model, type Provider, reportError } from "@earendil-works/pi-roam/v1";
import {
	clampThinkingLevel,
	getCurrentSystemMessage,
	getCurrentTools,
	getSystemMessageText,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { type BridgeState, type ContextDiagnostic, createAntigravityBridge } from "../core/bridge.ts";
import { atomicWriteJson, digest, projectSystemPrompt, readJson, stateFilePath } from "../core/system-prompt.ts";
import { mcpServerName } from "../core/transport.ts";
import { ANTIGRAVITY } from "./contract.ts";
import { withoutIdentities } from "./identity.ts";

/** A bridge, a conversation's or a request's own. */
type Bridge = ReturnType<typeof createAntigravityBridge>;

/** What a request takes besides the bridge's own options. */
type Request = SimpleStreamOptions & { disableContinuation?: boolean };

/**
 * `asked` as the bridge takes it. Durable's signal is one invocation's, aborted also when the invocation ends after a
 * response with tool calls, while `agy` waits for their results in the same prompt: so it aborts the request only until
 * the response is in (`answered`), as Pi's run signal does. Roam passes the agent's thinking level as it is ("off" as
 * none), so it is clamped to the model's levels, as Pi does before it asks.
 */
function asRequest(
	model: Model<Api>,
	asked: Request | undefined,
): { readonly request: Request; readonly answered: () => void } {
	const level = clampThinkingLevel(model, asked?.reasoning ?? "off");
	const leveled = { ...asked, reasoning: level === "off" ? undefined : level } as Request;
	const signal = asked?.signal;
	if (signal === undefined) return { request: leveled, answered: () => {} };
	const scoped = new AbortController();
	const abort = () => scoped.abort(signal.reason);
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	return {
		request: { ...leveled, signal: scoped.signal },
		answered: () => signal.removeEventListener("abort", abort),
	};
}

/**
 * The compaction entry `context` starts from, by time and text: its first message besides the system's when that is
 * Durable's (a user message ending in the summary inside `<summary>`), else "".
 */
function compactionEntry(context: TranscriptContext): string {
	const first = context.messages.find((message) => message.role !== "system");
	if (first?.role !== "user") return "";
	const text =
		typeof first.content === "string"
			? first.content
			: first.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	return /<summary>\n[\s\S]*\n<\/summary>$/.test(text) ? digest([first.timestamp, text]) : "";
}

/**
 * What a conversation's live Antigravity session was made for besides its history: the compaction entry its context
 * starts from, and its current system prompt (projected as the core projects it) and tools (`agy` keeps the prompt a
 * session was made with). Roam adds a section after a session's first request at times (its skills, once found), also
 * during a tool call.
 */
function basisOf(context: TranscriptContext): string {
	const system = getCurrentSystemMessage(context.messages);
	const tools = getCurrentTools(context.messages);
	const server = mcpServerName(tools);
	const names = new Map(tools.map((tool) => [`mcp_${server}_${tool.name}`, tool.name]));
	const prompt = system?.sections ? projectSystemPrompt(system, names) : system ? getSystemMessageText(system) : "";
	return digest([compactionEntry(context), prompt, tools]);
}

/**
 * Whether `request` is Durable's compaction: no caching, and no `onPayload` (a generation's request has one, also when
 * the provider's prompt cache retention is "none").
 */
const compaction = (request: Request) => request.cacheRetention === "none" && request.onPayload === undefined;

/** The provider and `close`, which ends every running Antigravity request. */
export type AntigravityRequests = { readonly provider: Provider<Api>; close(): Promise<void> };

/**
 * The provider over bridges whose state is in `dir` and whose `agy` runs in `cwd()`, the session's tools on this machine
 * when `localTools()`; `connect` and `usageReader` stand
 * in for `agy`'s connection and its native usage in tests; a conversation's `agy` stops after it sat idle `idleMs`
 * (the core's default when not given), and its next request resumes the session.
 */
export function antigravityRequests(options: {
	readonly dir: string;
	readonly cwd: () => string;
	readonly localTools?: () => boolean;
	readonly connect?: Parameters<typeof createAntigravityBridge>[0]["connect"];
	readonly usageReader?: Parameters<typeof createAntigravityBridge>[0]["usageReader"];
	readonly idleMs?: number;
}): AntigravityRequests {
	const { dir, cwd, localTools, connect, usageReader, idleMs } = options;
	const bridges = new Map<string, Bridge>();
	/** The bridges of requests run once, while they run. */
	const once = new Set<Bridge>();
	/** What each conversation's last request was made for (`basisOf`). */
	const bases = new Map<string, string>();
	const statePath = (id: string) => stateFilePath(dir, id);
	const onContextFailure = (message: string, diagnostic?: ContextDiagnostic) => {
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			appendFileSync(
				join(dir, "native-errors.log"),
				`${new Date().toISOString()} ${message}${diagnostic ? ` ${JSON.stringify(diagnostic)}` : ""}\n`,
				{ mode: 0o600 },
			);
		} catch {}
	};
	const bridgeOf = (sessionId: string): Bridge => {
		const known = bridges.get(sessionId);
		if (known !== undefined) return known;
		const bridge = createAntigravityBridge({
			cwd,
			localTools,
			piSessionId: () => sessionId,
			onContextFailure,
			connect,
			usageReader,
			idleMs,
			// The saved checkpoint is taken once: a second taker of the same file starts over.
			claim: (state) => {
				const path = statePath(sessionId);
				const claimed = `${path}.${randomUUID()}.claimed`;
				try {
					renameSync(path, claimed);
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
					throw e;
				}
				try {
					const s = JSON.parse(readFileSync(claimed, "utf8")) as BridgeState;
					return (
						s.sessionId === state.sessionId &&
						s.configuration === state.configuration &&
						s.appDataDir === state.appDataDir &&
						s.imported === state.imported &&
						s.pointers === state.pointers &&
						s.historyLength === state.historyLength &&
						s.historyKey === state.historyKey
					);
				} finally {
					rmSync(claimed, { force: true });
				}
			},
			save: (state) => {
				atomicWriteJson(statePath(sessionId), state);
				return true;
			},
		});
		bridge.restore(readJson<BridgeState>(statePath(sessionId)));
		bridges.set(sessionId, bridge);
		return bridge;
	};
	const streamSimple: Provider<Api>["streamSimple"] = (model, asContext, asked) => {
		const context = withoutIdentities(asContext);
		const { request, answered } = asRequest(model, asked as Request | undefined);
		const id = request.sessionId;
		const beside = request.disableContinuation === true || compaction(request);
		if (id !== undefined && !beside) {
			const bridge = bridgeOf(id);
			// A compaction placed, or the prompt changed, since the conversation's last request here: Pi's
			// `session_compact`, so a run cut at a tool result continues from it in a new native session.
			const basis = basisOf(context);
			const last = bases.get(id);
			bases.set(id, basis);
			if (last !== undefined && last !== basis) void bridge.rebase();
			const stream = bridge.streamSimple(model, context, request);
			// A response without tool calls ends the turn: Pi's `agent_settled`, which saves the checkpoint.
			void stream.result().then((answer) => {
				answered();
				try {
					if (answer.stopReason !== "toolUse") bridge.settle();
				} catch (error) {
					// Saving the checkpoint failed: it stays unsaved, and the answer stands.
					reportError("antigravity: saving a conversation's checkpoint", error);
				}
			}, answered);
			return stream;
		}
		const bridge = createAntigravityBridge({
			cwd,
			localTools,
			piSessionId: () => id ?? randomUUID(),
			independent: true,
			onContextFailure,
			connect,
			usageReader,
		});
		once.add(bridge);
		const stream = bridge.streamSimple(model, context, request);
		void stream.result().finally(() => {
			answered();
			// Tracked until its `agy` exited, so a close meanwhile waits for it.
			void Promise.resolve(bridge.reset()).finally(() => once.delete(bridge));
		});
		return stream;
	};
	return {
		provider: {
			id: ANTIGRAVITY,
			name: "Antigravity",
			auth: { apiKey: { name: "Antigravity", resolve: async () => ({ auth: {} }) } },
			getModels: () => [],
			// Antigravity takes the simple options only: a request's own API options are not its.
			stream: (model, context, request) => streamSimple(model, context, request as SimpleStreamOptions | undefined),
			streamSimple,
		},
		close: async () => {
			const closing = [...bridges.values(), ...once].map((bridge) => bridge.reset());
			bridges.clear();
			once.clear();
			bases.clear();
			await Promise.all(closing);
		},
	};
}
