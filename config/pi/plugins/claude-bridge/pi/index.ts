import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { getModels } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSessionPath } from "cc-session-io";
import { createClaudeBridge, type BridgeState } from "../core/bridge.ts";
import { PROVIDER_ID } from "../core/convert.ts";
import { claudeCodeModels } from "../core/models.ts";
import { createSessionProviderRouter, getSessionProviderRegistry } from "./session-provider-router.ts";
import { atomicWriteJson, bridgeStateDir, readJson, stateFilePath } from "../core/system-prompt.ts";

const STATE_DIR = bridgeStateDir("claude-bridge");
const statePath = (id: string) => stateFilePath(STATE_DIR, id);
type StoredState = BridgeState & { piSessionFile?: string };
const loadState = (id: string): BridgeState | undefined => { const d = readJson<StoredState>(statePath(id)); if (!d) return; const { piSessionFile: _, ...s } = d; return s; };

export function removeOrphanedStates(stateDir = STATE_DIR, now = Date.now()) {
  const states = readdirSync(stateDir).filter((n) => n.endsWith(".json")).flatMap((name) => {
    const path = join(stateDir, name), state = readJson<StoredState>(path);
    try { return state ? [{ path, state, mtime: statSync(path).mtimeMs }] : []; } catch { return []; }
  });
  const orphaned = new Set(states.filter(({ state, mtime }) => {
    if (!state.piSessionFile || now - mtime <= 60_000) return false;
    try { statSync(state.piSessionFile); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT"; }
  }));
  const sessions = (s: BridgeState) => [s, ...(s.points ?? [])].filter((p) => p.sessionId);
  const kept = new Set(states.filter((e) => !orphaned.has(e)).flatMap(({ state }) => sessions(state).map((p) => p.sessionId)));
  for (const { path, state } of orphaned) {
    rmSync(path, { force: true });
    for (const p of sessions(state)) if (!kept.has(p.sessionId!)) rmSync(getSessionPath(p.sessionId!, p.cwd!), { force: true });
  }
}

function parentSessionId(file: string): string | undefined {
  let fd: number | undefined;
  try {
    // Without blocking on a FIFO a header might name, and only from a file.
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return;
    const buf = Buffer.alloc(4096), len = readSync(fd, buf, 0, buf.length, 0);
    const h = JSON.parse(buf.subarray(0, len).toString("utf8").split("\n", 1)[0]!);
    return h.type === "session" && typeof h.id === "string" ? h.id : undefined;
  } catch { return; } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

/**
 * The resume points a starting Session takes from its parent: a fork keeps them as its own; any other Session whose
 * header names a parent, as a Side Chat written from what its parent's model sees and then opened, may fork from them
 * but keeps none, so its state holds no Claude Code session of another. They serve only history that matches them.
 */
export function parentPoints(event: { reason: string; previousSessionFile?: string }, sid: string, header: { parentSession?: string } | null | undefined) {
  const file = event.reason === "fork" ? event.previousSessionFile : header?.parentSession;
  const parent = file ? parentSessionId(file) : undefined;
  const stored = parent && parent !== sid ? loadState(parent)?.points : undefined;
  const points = Array.isArray(stored) ? stored.filter((p) => p && typeof p === "object") : [];
  return event.reason === "fork" ? { inherited: points, linked: [] } : { inherited: [], linked: points.filter((p) => !p.pending) };
}

type Bridge = ReturnType<typeof createClaudeBridge>;
const ORPHANS_REMOVED = Symbol.for("pi-custom:claude-orphans-removed");
const bridges = getSessionProviderRegistry<Bridge>(Symbol.for("pi-custom:claude-bridges"));

/** `query` stands in for the Claude Agent SDK in tests. */
export function registerClaude(pi: ExtensionAPI, { query }: { query?: Parameters<typeof createClaudeBridge>[0]["query"] } = {}) {
  let context: ExtensionContext | undefined, linked: NonNullable<BridgeState["points"]> = [];
  const billing: { error?: string } = {};
  const bridge: Bridge = createClaudeBridge({
    cwd: () => context!.cwd, sessionId: () => context!.sessionManager.getSessionId(), billing,
    save: (s) => { const f = context!.sessionManager.getSessionFile(); atomicWriteJson(statePath(s.piSessionId), { ...s, piSessionFile: f ? resolve(f) : undefined }); },
    clear: () => rmSync(statePath(context!.sessionManager.getSessionId()), { force: true }),
    forkSources: () => [...bridges.values()].filter((o) => o !== bridge).flatMap((o) => o.points()).concat(linked),
    ...(query ? { query } : {}),
  });
  const router = createSessionProviderRouter<Bridge>({
    providerId: PROVIDER_ID, bridges, bridge,
    createTemporary: (_id, cwd) => {
      const temporaryId = randomUUID();
      return createClaudeBridge({ cwd: () => cwd, sessionId: () => temporaryId, save: () => {}, clear: () => {}, billing, forkSources: () => [...bridges.values()].flatMap((o) => o.points()) });
    },
  });
  pi.registerProvider(PROVIDER_ID, {
    name: "Claude Code", api: PROVIDER_ID, baseUrl: "https://api.anthropic.com", apiKey: "claude-code-managed",
    models: claudeCodeModels(getModels("anthropic")),
  });
  pi.on("session_start", (event, ctx) => {
    const g = globalThis as Record<symbol, boolean>;
    if (!g[ORPHANS_REMOVED]) { g[ORPHANS_REMOVED] = true; try { removeOrphanedStates(); } catch {} }
    void router.release(); context = ctx;
    const sid = ctx.sessionManager.getSessionId(); router.bind(sid, ctx);
    pi.registerProvider(PROVIDER_ID, { api: PROVIDER_ID, streamSimple: router.streamSimple });
    const from = parentPoints(event, sid, event.reason === "fork" ? undefined : ctx.sessionManager.getHeader?.());
    linked = from.linked;
    bridge.restore(loadState(sid), from.inherited);
  });
  pi.on("session_tree", () => bridge.navigate());
  pi.on("session_compact", () => bridge.compact());
  pi.on("tool_execution_end", (e) => bridge.deliver(e.toolCallId, e.result?.content ?? [], e.isError));
  pi.on("session_shutdown", () => router.release());
}

export default registerClaude;
