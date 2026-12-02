import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { createSessionProviderRouter, getSessionProviderRegistry, type SessionProviderBridge } from "../session-provider-router.ts";

function fakeBridge() {
  const calls: Array<{ sessionId?: string; disableContinuation?: boolean }> = [];
  let resets = 0;
  let resolveStream: ((value: AssistantMessage) => void) | undefined;
  const bridge: SessionProviderBridge = {
    streamSimple(_model: Model<any>, _transcript: TranscriptContext, request?: SimpleStreamOptions) {
      calls.push({
        sessionId: request?.sessionId,
        disableContinuation: (request as { disableContinuation?: boolean } | undefined)?.disableContinuation,
      });
      const promise = new Promise<AssistantMessage>((resolve) => { resolveStream = resolve; });
      return { result: () => promise } as AssistantMessageEventStream;
    },
    reset() {
      resets++;
    },
  };
  const finish = () => resolveStream?.({ role: "assistant", content: [], stopReason: "stop" } as unknown as AssistantMessage);
  return { bridge, calls, finish, get resets() { return resets; } };
}

test("routes registered sessions, isolates unknown requests, and respects isolateDisableContinuation", async () => {
  const bridges = getSessionProviderRegistry<SessionProviderBridge>(Symbol("test:session-provider-router"));
  const bridgeA = fakeBridge();
  const bridgeB = fakeBridge();
  const temps: Array<ReturnType<typeof fakeBridge> & { id: string }> = [];
  const createTemporary = (id: string) => {
    const temp = Object.assign(fakeBridge(), { id });
    temps.push(temp);
    return temp.bridge;
  };
  const routerA = createSessionProviderRouter({ bridges, bridge: bridgeA.bridge, createTemporary });
  const routerB = createSessionProviderRouter({ bridges, bridge: bridgeB.bridge, createTemporary });
  routerA.bind("sess-a");
  routerB.bind("sess-b");

  // Default mode: disableContinuation with a known sessionId still routes to that session's bridge (e.g. Claude cache warming).
  routerB.streamSimple({} as Model<any>, { messages: [] } as unknown as TranscriptContext, { sessionId: "sess-a", disableContinuation: true } as SimpleStreamOptions);
  assert.equal(bridgeA.calls.length, 1);
  assert.equal(bridgeB.calls.length, 0);
  assert.equal(temps.length, 0);
  await routerB.release();
  assert.equal(bridgeA.resets, 0);
  assert.equal(bridgeB.resets, 1);
  bridgeA.finish();

  // Unknown sessionId uses a disposable temporary bridge and resets once finished.
  const unknownStream = routerA.streamSimple({} as Model<any>, { messages: [] } as unknown as TranscriptContext, { sessionId: "unknown" });
  assert.equal(temps.length, 1);
  assert.equal(temps[0].id, "unknown");
  assert.equal(bridges.has("unknown"), false);
  temps[0].finish();
  await unknownStream.result();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(temps[0].resets, 1);

  // isolateDisableContinuation: true bypasses the registered bridge and resets on release().
  const isolated = createSessionProviderRouter({ bridges, bridge: bridgeA.bridge, createTemporary, isolateDisableContinuation: true });
  isolated.streamSimple({} as Model<any>, { messages: [] } as unknown as TranscriptContext, { sessionId: "sess-a", disableContinuation: true } as SimpleStreamOptions);
  assert.equal(temps.length, 2);
  assert.equal(bridgeA.calls.length, 1);
  assert.equal(temps[1].resets, 0);

  await isolated.release();
  assert.equal(temps[1].resets, 1);
  assert.equal(bridges.has("sess-a"), true); // isolated never bound sess-a; routerA still owns it
  await routerA.release();
  assert.equal(bridges.has("sess-a"), false);
});
