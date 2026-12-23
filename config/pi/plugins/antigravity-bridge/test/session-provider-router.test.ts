import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessage, AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSessionProviderRouter, getSessionProviderRegistry, type SessionProviderBridge } from "../pi/session-provider-router.ts";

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

type Runtime = { config?: { streamSimple: unknown } };

// Each Session's working folder, made so it exists.
const root = mkdtempSync(join(tmpdir(), "session-provider-router-"));
const dir = (name: string) => { const path = join(root, name); mkdirSync(path, { recursive: true }); return path; };

// A Session ctx in a model runtime whose getters throw once Pi disposes the Session, as Pi's do.
function fakeSession(cwd: string, runtime: Runtime) {
  const session = {
    stale: false,
    ctx: {
      get cwd() {
        if (session.stale) throw new Error("stale ctx");
        return cwd;
      },
      modelRegistry: { getRegisteredProviderConfig: () => runtime.config },
    } as unknown as ExtensionContext,
  };
  return session;
}

const emptyModel = {} as Model<any>, emptyTranscript = { messages: [] } as unknown as TranscriptContext;
const send = (router: ReturnType<typeof createSessionProviderRouter>, options?: SimpleStreamOptions) => router.streamSimple(emptyModel, emptyTranscript, options);
function bindSession(bridges: Map<string, SessionProviderBridge>, createTemporary: (id: string, cwd: string) => SessionProviderBridge, id: string, cwd: string, runtime: Runtime, bridge = fakeBridge().bridge) {
  const router = createSessionProviderRouter({ providerId: "test", bridges, bridge, createTemporary });
  const session = fakeSession(cwd, runtime);
  router.bind(id, session.ctx);
  runtime.config = { streamSimple: router.streamSimple };
  return { router, session };
}

test("routes registered sessions, isolates unknown requests, and respects isolateDisableContinuation", async () => {
  const bridges = getSessionProviderRegistry<SessionProviderBridge>(Symbol("test:session-provider-router"));
  const runtime: Runtime = {};
  const bridgeA = fakeBridge();
  const bridgeB = fakeBridge();
  const temps: Array<ReturnType<typeof fakeBridge> & { id: string; cwd: string }> = [];
  const createTemporary = (id: string, cwd: string) => {
    const temp = Object.assign(fakeBridge(), { id, cwd });
    temps.push(temp);
    return temp.bridge;
  };
  const { router: routerA } = bindSession(bridges, createTemporary, "sess-a", dir("a"), runtime, bridgeA.bridge);
  const { router: routerB } = bindSession(bridges, createTemporary, "sess-b", dir("b"), runtime, bridgeB.bridge);

  // Default mode: disableContinuation with a known sessionId still routes to that session's bridge (e.g. Claude cache warming).
  send(routerB, { sessionId: "sess-a", disableContinuation: true } as SimpleStreamOptions);
  assert.equal(bridgeA.calls.length, 1);
  assert.equal(bridgeB.calls.length, 0);
  assert.equal(temps.length, 0);
  await routerB.release();
  assert.equal(bridgeA.resets, 0);
  assert.equal(bridgeB.resets, 1);
  bridgeA.finish();

  // Unknown sessionId uses a disposable temporary bridge in the newest live Session's cwd and resets once finished,
  // even through the router of a Session that ended.
  const unknownStream = send(routerB, { sessionId: "unknown" });
  assert.equal(temps.length, 1);
  assert.equal(temps[0].id, "unknown");
  assert.equal(temps[0].cwd, dir("a"));
  assert.equal(bridges.has("unknown"), false);
  temps[0].finish();
  await unknownStream.result();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(temps[0].resets, 1);

  // A request without a routing ID cannot name its Session, so it never uses a Session bridge.
  send(routerB);
  assert.equal(temps.length, 2);
  assert.equal(temps[1].cwd, dir("a"));
  assert.equal(bridgeA.calls.length, 1);

  // isolateDisableContinuation: true bypasses the registered bridge in its Session's cwd.
  const isolated = createSessionProviderRouter({ providerId: "test", bridges, bridge: fakeBridge().bridge, createTemporary, isolateDisableContinuation: true });
  send(isolated, { sessionId: "sess-a", disableContinuation: true } as SimpleStreamOptions);
  assert.equal(temps.length, 3);
  assert.equal(temps[2].cwd, dir("a"));
  assert.equal(bridgeA.calls.length, 1);
  assert.equal(temps[2].resets, 0);

  await isolated.release();
  assert.equal(bridges.has("sess-a"), true); // isolated never bound sess-a; routerA still owns it
  await routerA.release();
  await routerB.release();
  assert.equal(bridges.has("sess-a"), false);
  // Only a one-shot request's end resets it, not the release of a Session whose cwd it took.
  assert.deepEqual([temps[1].resets, temps[2].resets], [0, 0]);
  temps[1].finish();
  temps[2].finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([temps[1].resets, temps[2].resets], [1, 1]);
});

test("one-shot requests take the cwd of the newest live Session in the serving model runtime", () => {
  const bridges = getSessionProviderRegistry<SessionProviderBridge>(Symbol("test:session-provider-router-runtimes"));
  const cwds: string[] = [];
  const createTemporary = (_id: string, cwd: string) => {
    cwds.push(cwd);
    return fakeBridge().bridge;
  };
  const shared: Runtime = {}, other: Runtime = {};
  const main = bindSession(bridges, createTemporary, "main", dir("main"), shared);
  bindSession(bridges, createTemporary, "other", dir("other"), other);
  const child = bindSession(bridges, createTemporary, "child", dir("child"), shared);
  // Pi disposes the child before its session_shutdown handlers release it, as after a shutdown timeout.
  child.session.stale = true;
  for (const options of [{ sessionId: "summary-request" }, undefined]) send(child.router, options);
  assert.deepEqual(cwds, [dir("main"), dir("main")]);
  assert.equal(child.router.context(), main.session.ctx);
  main.session.stale = true;
  assert.equal(child.router.context(), undefined);
  send(child.router);
  assert.equal(cwds.at(-1), process.cwd());
});

test("a one-shot request outlives the Session whose cwd it borrowed", async () => {
  const bridges = getSessionProviderRegistry<SessionProviderBridge>(Symbol("test:session-provider-router-lifetime"));
  const temps: Array<ReturnType<typeof fakeBridge> & { cwd: string }> = [];
  const createTemporary = (_id: string, cwd: string) => {
    temps.push(Object.assign(fakeBridge(), { cwd }));
    return temps.at(-1)!.bridge;
  };
  const shared: Runtime = {};
  const main = bindSession(bridges, createTemporary, "main", dir("main"), shared);
  const child = bindSession(bridges, createTemporary, "child", dir("child"), shared);
  // Main's summary is sent while the child is live and newest, then the child ends mid-request.
  const summary = send(main.router, { sessionId: "summary-request" });
  assert.equal(temps[0].cwd, dir("child"));
  await child.router.release();
  child.session.stale = true;
  assert.equal(temps[0].resets, 0);
  temps[0].finish();
  assert.equal((await summary.result()).stopReason, "stop");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(temps[0].resets, 1);
});

test("a one-shot request whose borrowed cwd is gone runs in the process's cwd", () => {
  const bridges = getSessionProviderRegistry<SessionProviderBridge>(Symbol("test:session-provider-router-gone"));
  const cwds: string[] = [];
  const createTemporary = (_id: string, cwd: string) => {
    cwds.push(cwd);
    return fakeBridge().bridge;
  };
  const shared: Runtime = {};
  const main = bindSession(bridges, createTemporary, "main", join(root, "removed"), shared);
  send(main.router, { sessionId: "summary-request" });
  assert.deepEqual(cwds, [process.cwd()]);
});
