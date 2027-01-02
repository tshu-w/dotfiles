import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAntigravityBridge, PROVIDER_ID, type BridgeState, type ContextDiagnostic } from "../core/bridge.ts";
import { catalogModel, isGeminiModelId, discoverModels } from "../core/catalog.ts";
import { isAuthenticationRequired } from "../core/transport.ts";
import { createSessionProviderRouter, getSessionProviderRegistry } from "./session-provider-router.ts";
import { atomicWriteJson, bridgeStateDir, readJson, stateFilePath } from "../core/system-prompt.ts";

const STATE_DIR = bridgeStateDir("antigravity-bridge");
const statePath = (id: string) => stateFilePath(STATE_DIR, id);
const bridges = getSessionProviderRegistry<ReturnType<typeof createAntigravityBridge>>(Symbol.for("pi-custom:antigravity-bridges"));
const MODELS_KEY = Symbol.for("pi-custom:antigravity-models");
type CachedModel = ReturnType<typeof catalogModel>;

/** Whether Pi's tools run on this machine: not when pi-exec's latest environment entry is another machine's or unavailable. */
export function toolsRunHere(branch: readonly { type: string; customType?: string; data?: unknown }[]): boolean {
  const env = branch.findLast((e) => e.type === "custom" && e.customType === "env-state")?.data as { environment?: unknown; error?: unknown } | undefined;
  return env === undefined || (env.environment == null && env.error === undefined);
}

function logContextFailure(message: string, diagnostic?: ContextDiagnostic) {
  try { mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 }); appendFileSync(join(STATE_DIR, "native-errors.log"), `${new Date().toISOString()} ${message}${diagnostic ? ` ${JSON.stringify(diagnostic)}` : ""}\n`, { mode: 0o600 }); } catch {}
}

export function registerAntigravity(pi: ExtensionAPI, options: { idleMs?: number } = {}) {
  let context: ExtensionContext | undefined, sessionId: string | undefined;
  const clear = () => { if (sessionId) rmSync(statePath(sessionId), { force: true }); };
  const bridge = createAntigravityBridge({
    cwd: () => context!.cwd, piSessionId: () => sessionId, localTools: () => !!context && toolsRunHere(context.sessionManager.getBranch()), onContextFailure: logContextFailure, idleMs: options.idleMs,
    onImport(losses) {
      if (!context?.hasUI) return;
      const items = ([[losses.toolResultsTruncated, "tool result", "shortened"], [losses.toolResultsMissing, "tool result", "missing"], [losses.toolImagesOmitted + losses.userImagesOmitted, "image", "omitted"]] as const)
        .filter(([n]) => n > 0).map(([n, noun, verb]) => `${n} ${noun}${n === 1 ? "" : "s"} ${verb}`);
      if (items.length) context.ui.notify(`Antigravity imported this history with ${items.join(", ")}.`, "warning");
    },
    claim(state) {
      const path = statePath(sessionId!), claimed = `${path}.${randomUUID()}.claimed`;
      try { renameSync(path, claimed); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
      try {
        const s = JSON.parse(readFileSync(claimed, "utf8"));
        return s.sessionId === state.sessionId && s.configuration === state.configuration && s.appDataDir === state.appDataDir
          && s.imported === state.imported && s.pointers === state.pointers && s.historyLength === state.historyLength && s.historyKey === state.historyKey;
      } finally { rmSync(claimed, { force: true }); }
    },
    save(state) {
      const leafId = context!.sessionManager.getLeafId();
      if (!leafId || !context!.sessionManager.getSessionFile()) return;
      atomicWriteJson(statePath(sessionId!), { ...state, leafId });
      return true;
    },
  });
  const router = createSessionProviderRouter({
    providerId: PROVIDER_ID, bridges, bridge, isolateDisableContinuation: true,
    createTemporary: (id, cwd) => createAntigravityBridge({ cwd: () => cwd, piSessionId: () => id, independent: true, onContextFailure: logContextFailure }),
  });
  const g = globalThis as Record<symbol, CachedModel[] | undefined>;
  pi.registerProvider(PROVIDER_ID, {
    name: "Antigravity", api: PROVIDER_ID, baseUrl: "https://cloudcode-pa.googleapis.com", apiKey: "antigravity-cli-managed", models: g[MODELS_KEY] ?? [],
    async refreshModels({ allowNetwork, stored, publish, signal }) {
      if (!allowNetwork) {
        const models = (stored?.models.filter((m) => m.provider === PROVIDER_ID && isGeminiModelId(m.id)) ?? []).map((m) => catalogModel(m.id));
        if (!signal.aborted) g[MODELS_KEY] = models;
        return models;
      }
      let models;
      try { models = await discoverModels(router.context()?.cwd ?? process.cwd(), signal); }
      catch (error) {
        if (!signal.aborted) router.context()?.ui.notify(isAuthenticationRequired(error) ? "Could not refresh Antigravity models (not signed in). Run `agy` to sign in." : `Could not refresh Antigravity models (${(error as Error).message}).`, "warning");
        throw error;
      }
      if (await publish({ persist: { models: models.map((m) => ({ ...m, api: PROVIDER_ID, provider: PROVIDER_ID, baseUrl: "https://cloudcode-pa.googleapis.com" })), checkedAt: Date.now() } })) g[MODELS_KEY] = models;
      return models;
    },
  });
  pi.on("session_start", (_event, ctx) => {
    void router.release(); context = ctx; sessionId = ctx.sessionManager.getSessionId();
    router.bind(sessionId, ctx); pi.registerProvider(PROVIDER_ID, { api: PROVIDER_ID, streamSimple: router.streamSimple });
    const data = readJson<BridgeState & { leafId?: string }>(statePath(sessionId));
    const state = data && ctx.sessionManager.getBranch().some((e) => e.id === data.leafId) ? (({ leafId: _, ...s }) => s)(data) : undefined;
    bridge.restore(state);
  });
  pi.on("session_tree", () => { bridge.reset(); clear(); });
  pi.on("session_compact", () => { bridge.rebase(); clear(); });
  pi.on("agent_settled", () => bridge.settle());
  pi.on("session_shutdown", () => router.release());
}

export default registerAntigravity;
