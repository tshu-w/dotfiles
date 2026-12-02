import { randomUUID } from "node:crypto";
import type { AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";

export interface SessionProviderBridge {
  streamSimple(model: Model<any>, transcript: TranscriptContext, request?: SimpleStreamOptions): AssistantMessageEventStream;
  reset(): unknown;
}

export function getSessionProviderRegistry<B>(registryKey: symbol): Map<string, B> {
  return ((globalThis as Record<symbol, Map<string, B>>)[registryKey] ??= new Map());
}

export function createSessionProviderRouter<B extends SessionProviderBridge>(options: {
  bridges: Map<string, B>;
  bridge: B;
  createTemporary: (sessionId: string) => B;
  isolateDisableContinuation?: boolean;
}) {
  // Sessions in one process share the provider registry, where the last registration wins.
  // Route each request to the bridge of the Session that sent it.
  const { bridges } = options;
  const temporaries = new Set<B>();
  let sessionId: string | undefined;

  return {
    bridges,
    bind(nextSessionId: string) {
      if (sessionId && bridges.get(sessionId) === options.bridge) bridges.delete(sessionId);
      sessionId = nextSessionId;
      bridges.set(sessionId, options.bridge);
    },
    async release() {
      const closing = [options.bridge.reset(), ...[...temporaries].map((temporary) => temporary.reset())];
      temporaries.clear();
      if (sessionId && bridges.get(sessionId) === options.bridge) bridges.delete(sessionId);
      sessionId = undefined;
      await Promise.all(closing);
    },
    streamSimple(model: Model<any>, transcript: TranscriptContext, request?: SimpleStreamOptions): AssistantMessageEventStream {
      const id = request?.sessionId;
      const registered = options.isolateDisableContinuation && request?.disableContinuation
        ? undefined
        : id === undefined ? options.bridge : bridges.get(id);
      if (registered) return registered.streamSimple(model, transcript, request);
      const temporary = options.createTemporary(id ?? randomUUID());
      temporaries.add(temporary);
      const stream = temporary.streamSimple(model, transcript, request);
      void stream.result().finally(() => {
        if (temporaries.delete(temporary)) temporary.reset();
      });
      return stream;
    },
  };
}
