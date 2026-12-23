// The pi-ai provider a session's worker sends Claude Code requests through: one bridge per conversation (Durable's
// provider session id), its resume points saved in the worker's directory, so a conversation resumes its Claude Code
// session after the worker stopped. A conversation's bridge offers its points to the others as fork sources (a fork or
// a subagent starting from its history). A request with no session id runs once on a bridge of its own.

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { Api, Model, Provider } from "@earendil-works/pi-roam/v1";
import { clampThinkingLevel, type SimpleStreamOptions } from "@earendil-works/pi-roam/v1/worker";
import { type BridgeState, createClaudeBridge } from "../core/bridge.ts";
import { atomicWriteJson, readJson, stateFilePath } from "../core/system-prompt.ts";
import { CLAUDE_CODE } from "./contract.ts";
import { withoutIdentities } from "./identity.ts";

/** A conversation's bridge. */
type Bridge = ReturnType<typeof createClaudeBridge>;

/**
 * `asked` for `model` as the bridge takes it, and what to call once its response is in:
 * - Durable's signal is one invocation's, aborted also when the invocation ends after a response with tool calls, while
 *   Claude Code waits for their results: so it aborts the request only until the response is in, as Pi's run signal.
 * - Durable's compaction shares the conversation's session id; it asks for no caching and gives no `onPayload`, which
 *   every generation gives: it runs beside the conversation (`disableContinuation`), never replacing its resume point.
 * - Roam may ask for a thinking level the model lacks ("off" on a model that always thinks): it is clamped to the
 *   model's levels, as Pi does before it asks.
 */
function asRequest(
	model: Model<Api>,
	asked: SimpleStreamOptions | undefined,
): { readonly request: SimpleStreamOptions & { disableContinuation?: boolean }; readonly answered: () => void } {
	const level = clampThinkingLevel(model, asked?.reasoning ?? "off");
	const compaction = asked?.cacheRetention === "none" && asked.onPayload === undefined;
	const request = {
		...asked,
		reasoning: level === "off" ? undefined : level,
		...(compaction ? { disableContinuation: true } : {}),
	};
	const signal = asked?.signal;
	if (signal === undefined) return { request, answered: () => {} };
	const scoped = new AbortController();
	const abort = () => scoped.abort(signal.reason);
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	return {
		request: { ...request, signal: scoped.signal },
		answered: () => signal.removeEventListener("abort", abort),
	};
}

/** The provider and `close`, which ends every running Claude Code request. */
export type ClaudeCodeRequests = { readonly provider: Provider<Api>; close(): Promise<void> };

/**
 * The provider over bridges whose state is in `dir` and whose Claude Code runs in `cwd()`; `query` stands in for the
 * Agent SDK's in tests.
 */
export function claudeCodeRequests(options: {
	readonly dir: string;
	readonly cwd: () => string;
	readonly query?: Parameters<typeof createClaudeBridge>[0]["query"];
}): ClaudeCodeRequests {
	const bridges = new Map<string, Bridge>();
	/** The bridges of requests with no session id, while they run. */
	const once = new Set<Bridge>();
	const billing: { error?: string } = {};
	const statePath = (id: string) => stateFilePath(options.dir, id);
	const points = (except?: Bridge) =>
		[...bridges.values()].filter((other) => other !== except).flatMap((other) => other.points());
	const bridgeOf = (sessionId: string): Bridge => {
		const known = bridges.get(sessionId);
		if (known !== undefined) return known;
		const bridge: Bridge = createClaudeBridge({
			cwd: options.cwd,
			sessionId: () => sessionId,
			billing,
			query: options.query,
			save: (state) => atomicWriteJson(statePath(sessionId), state),
			clear: () => rmSync(statePath(sessionId), { force: true }),
			forkSources: () => points(bridge),
		});
		bridge.restore(readJson<BridgeState>(statePath(sessionId)));
		bridges.set(sessionId, bridge);
		return bridge;
	};
	const streamSimple: Provider<Api>["streamSimple"] = (model, asContext, asked) => {
		const context = withoutIdentities(asContext);
		const { request, answered } = asRequest(model, asked);
		if (request.sessionId !== undefined) {
			const stream = bridgeOf(request.sessionId).streamSimple(model, context, request);
			void stream.result().finally(answered);
			return stream;
		}
		const id = randomUUID();
		const bridge = createClaudeBridge({
			cwd: options.cwd,
			sessionId: () => id,
			billing,
			query: options.query,
			save: () => {},
			clear: () => {},
			forkSources: () => points(),
		});
		once.add(bridge);
		const stream = bridge.streamSimple(model, context, request);
		void stream.result().finally(() => {
			answered();
			once.delete(bridge);
			bridge.reset();
		});
		return stream;
	};
	return {
		provider: {
			id: CLAUDE_CODE,
			name: "Claude Code",
			auth: { apiKey: { name: "Claude Code", resolve: async () => ({ auth: {} }) } },
			getModels: () => [],
			// Claude Code takes the simple options only: a request's own API options are not its.
			stream: (model, context, request) => streamSimple(model, context, request as SimpleStreamOptions | undefined),
			streamSimple,
		},
		close: async () => {
			for (const bridge of [...bridges.values(), ...once]) bridge.reset();
			bridges.clear();
			once.clear();
		},
	};
}
