import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface SessionProviderBridge {
  streamSimple(model: Model<any>, transcript: TranscriptContext, request?: SimpleStreamOptions): AssistantMessageEventStream;
  reset(): unknown;
}
type Member = { ctx: ExtensionContext; models: ExtensionContext["modelRegistry"] };
const members = ((globalThis as Record<symbol, WeakMap<object, Member>>)[Symbol.for("pi-custom:session-provider-members")] ??= new WeakMap());

export const getSessionProviderRegistry = <B>(key: symbol): Map<string, B> =>
  ((globalThis as Record<symbol, Map<string, B>>)[key] ??= new Map());

const live = (ctx: ExtensionContext) => { try { void ctx.cwd; return true; } catch { return false; } };
const isFolder = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };
const processCwd = () => { try { const cwd = process.cwd(); return isFolder(cwd) ? cwd : tmpdir(); } catch { return tmpdir(); } };

export function createSessionProviderRouter<B extends SessionProviderBridge>(options: {
  providerId: string; bridges: Map<string, B>; bridge: B;
  createTemporary: (sessionId: string, cwd: string) => B; isolateDisableContinuation?: boolean;
}) {
  const { bridges } = options;
  let sessionId: string | undefined;

  function session(id?: string) {
    const own = id === undefined ? undefined : members.get(bridges.get(id)!);
    if (own && live(own.ctx)) return own;
    const cfg = (m?: Member) => m?.models.getRegisteredProviderConfig(options.providerId), config = cfg(members.get(options.bridge));
    const values = [...bridges.values()];
    for (let i = values.length - 1; i >= 0; i--) {
      const m = members.get(values[i]!);
      if (m && cfg(m) === config && live(m.ctx)) return m;
    }
  }

  return {
    bridges,
    context: (id?: string) => session(id)?.ctx,
    bind(nextSessionId: string, ctx: ExtensionContext) {
      if (sessionId && bridges.get(sessionId) === options.bridge) bridges.delete(sessionId);
      members.set(options.bridge, { ctx, models: ctx.modelRegistry });
      bridges.set(sessionId = nextSessionId, options.bridge);
    },
    async release() {
      const closing = options.bridge.reset();
      if (sessionId && bridges.get(sessionId) === options.bridge) bridges.delete(sessionId);
      sessionId = undefined; await closing;
    },
    streamSimple(model: Model<any>, transcript: TranscriptContext, request?: SimpleStreamOptions): AssistantMessageEventStream {
      const id = request?.sessionId;
      const registered = id === undefined || (options.isolateDisableContinuation && request?.disableContinuation) ? undefined : bridges.get(id);
      if (registered) return registered.streamSimple(model, transcript, request);
      // The borrowed cwd is another Session's, which may have been removed since: Claude Code and agy can't start there.
      const borrowed = session(id)?.ctx.cwd, cwd = borrowed !== undefined && isFolder(borrowed) ? borrowed : processCwd();
      const temporary = options.createTemporary(id ?? randomUUID(), cwd);
      const stream = temporary.streamSimple(model, transcript, request);
      void stream.result().finally(() => temporary.reset());
      return stream;
    },
  };
}
