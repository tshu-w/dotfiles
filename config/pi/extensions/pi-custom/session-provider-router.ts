import { randomUUID } from "node:crypto";
import type { AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface SessionProviderBridge {
  streamSimple(model: Model<any>, transcript: TranscriptContext, request?: SimpleStreamOptions): AssistantMessageEventStream;
  reset(): unknown;
}

type Member = { ctx: ExtensionContext; models: ExtensionContext["modelRegistry"] };
const members = ((globalThis as Record<symbol, WeakMap<object, Member>>)[Symbol.for("pi-custom:session-provider-members")] ??= new WeakMap());

export function getSessionProviderRegistry<B>(registryKey: symbol): Map<string, B> {
  return ((globalThis as Record<symbol, Map<string, B>>)[registryKey] ??= new Map());
}

// A Session's ctx goes stale once Pi disposes it, which can precede its session_shutdown handlers.
function live(ctx: ExtensionContext) {
  try {
    void ctx.cwd;
    return true;
  } catch {
    return false;
  }
}

export function createSessionProviderRouter<B extends SessionProviderBridge>(options: {
  providerId: string;
  bridges: Map<string, B>;
  bridge: B;
  createTemporary: (sessionId: string, cwd: string) => B;
  isolateDisableContinuation?: boolean;
}) {
  // Sessions in one process share the provider registry, where the last registration wins.
  // Route each request to the bridge of the Session that sent it.
  const { bridges } = options;
  let sessionId: string | undefined;

  // Requests without a registered routing ID cannot name their Session; use it if known and live, else
  // the newest live Session of this router's model runtime. Callers register streamSimple only once
  // bound, so a router serving requests knows its runtime; Sessions share a runtime when their
  // registries return the same config.
  function session(id?: string) {
    const bridge = id === undefined ? undefined : bridges.get(id);
    const own = bridge && members.get(bridge);
    if (own && live(own.ctx)) return own;
    const configOf = (member?: Member) => member?.models.getRegisteredProviderConfig(options.providerId);
    const config = configOf(members.get(options.bridge));
    return [...bridges.values()].reverse().map((bridge) => members.get(bridge)!)
      .find((member) => configOf(member) === config && live(member.ctx));
  }

  return {
    bridges,
    context: (id?: string) => session(id)?.ctx,
    bind(nextSessionId: string, ctx: ExtensionContext) {
      if (sessionId && bridges.get(sessionId) === options.bridge) bridges.delete(sessionId);
      sessionId = nextSessionId;
      members.set(options.bridge, { ctx, models: ctx.modelRegistry });
      bridges.set(sessionId, options.bridge);
    },
    async release() {
      const closing = options.bridge.reset();
      if (sessionId && bridges.get(sessionId) === options.bridge) bridges.delete(sessionId);
      sessionId = undefined;
      await closing;
    },
    streamSimple(model: Model<any>, transcript: TranscriptContext, request?: SimpleStreamOptions): AssistantMessageEventStream {
      const id = request?.sessionId;
      const registered = id === undefined || options.isolateDisableContinuation && request?.disableContinuation
        ? undefined
        : bridges.get(id);
      if (registered) return registered.streamSimple(model, transcript, request);
      const temporary = options.createTemporary(id ?? randomUUID(), session(id)?.ctx.cwd ?? process.cwd());
      // A one-shot request may borrow the cwd of another Session, so only the request's signal or end stops it.
      const stream = temporary.streamSimple(model, transcript, request);
      void stream.result().finally(() => temporary.reset());
      return stream;
    },
  };
}
