import { randomUUID } from "node:crypto";
import { closeSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { getModels } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSessionPath } from "cc-session-io";
import { createClaudeBridge, type BridgeState } from "./claude/bridge.js";
import { PROVIDER_ID } from "./claude/convert.js";
import { createSessionProviderRouter, getSessionProviderRegistry } from "./session-provider-router.js";
import { atomicWriteJson, bridgeStateDir, readJson, stateFilePath } from "./system-prompt.js";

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
  try {
    const fd = openSync(file, "r"), buf = Buffer.alloc(4096), len = readSync(fd, buf, 0, buf.length, 0); closeSync(fd);
    const h = JSON.parse(buf.subarray(0, len).toString("utf8").split("\n", 1)[0]!);
    return h.type === "session" && typeof h.id === "string" ? h.id : undefined;
  } catch { return; }
}

type Bridge = ReturnType<typeof createClaudeBridge>;
const ORPHANS_REMOVED = Symbol.for("pi-custom:claude-orphans-removed");
const bridges = getSessionProviderRegistry<Bridge>(Symbol.for("pi-custom:claude-bridges"));

export function registerClaude(pi: ExtensionAPI) {
  let context: ExtensionContext | undefined;
  const billing: { error?: string } = {};
  const bridge: Bridge = createClaudeBridge({
    cwd: () => context!.cwd, sessionId: () => context!.sessionManager.getSessionId(), billing,
    save: (s) => { const f = context!.sessionManager.getSessionFile(); atomicWriteJson(statePath(s.piSessionId), { ...s, piSessionFile: f ? resolve(f) : undefined }); },
    clear: () => rmSync(statePath(context!.sessionManager.getSessionId()), { force: true }),
    forkSources: () => [...bridges.values()].filter((o) => o !== bridge).flatMap((o) => o.points()),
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
    models: getModels("anthropic").filter((m) => !/-\d{8}$/.test(m.id)).map((m) => ({
      id: m.id, name: m.name.replace(/ \(latest\)$/, ""), reasoning: m.reasoning, thinkingLevelMap: m.thinkingLevelMap,
      compat: m.compat, input: m.input, cost: m.cost, contextWindow: m.contextWindow, promptCache: { short: 3600, long: 3600 }, maxTokens: m.maxTokens,
    })),
  });
  pi.on("session_start", (event, ctx) => {
    const g = globalThis as Record<symbol, boolean>;
    if (!g[ORPHANS_REMOVED]) { g[ORPHANS_REMOVED] = true; try { removeOrphanedStates(); } catch {} }
    void router.release(); context = ctx;
    const sid = ctx.sessionManager.getSessionId(); router.bind(sid, ctx);
    pi.registerProvider(PROVIDER_ID, { api: PROVIDER_ID, streamSimple: router.streamSimple });
    const parent = event.reason === "fork" && event.previousSessionFile ? parentSessionId(event.previousSessionFile) : undefined;
    bridge.restore(loadState(sid), parent && parent !== sid ? loadState(parent)?.points ?? [] : []);
  });
  pi.on("session_tree", () => bridge.navigate());
  pi.on("session_compact", () => bridge.compact());
  pi.on("tool_execution_end", (e) => bridge.deliver(e.toolCallId, e.result?.content ?? [], e.isError));
  pi.on("session_shutdown", () => router.release());
}

export default registerClaude;
