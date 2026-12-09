import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAntigravityBridge, PROVIDER_ID, type BridgeState, type ContextDiagnostic } from "./antigravity/bridge.js";
import { catalogModel, isGeminiModelId, discoverModels } from "./antigravity/catalog.js";
import { isAuthenticationRequired } from "./antigravity/transport.js";
import { createSessionProviderRouter, getSessionProviderRegistry } from "./session-provider-router.js";

const STATE_DIR = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi", "antigravity-bridge");
const statePath = (id: string) => join(STATE_DIR, `${createHash("sha256").update(id).digest("hex")}.json`);

function loadState(ctx: ExtensionContext): BridgeState | undefined {
  try {
    const { leafId, ...state } = JSON.parse(readFileSync(statePath(ctx.sessionManager.getSessionId()), "utf8"));
    return ctx.sessionManager.getBranch().some((entry) => entry.id === leafId) ? state : undefined;
  } catch {
    return undefined;
  }
}

const bridges = getSessionProviderRegistry<ReturnType<typeof createAntigravityBridge>>(Symbol.for("pi-custom:antigravity-bridges"));
const MODELS_KEY = Symbol.for("pi-custom:antigravity-models");
type CachedModel = ReturnType<typeof catalogModel>;
const cachedModels = () => (globalThis as Record<symbol, CachedModel[] | undefined>)[MODELS_KEY] ?? [];
const setCachedModels = (models: CachedModel[]) => { (globalThis as Record<symbol, CachedModel[] | undefined>)[MODELS_KEY] = models; };

function logContextFailure(message: string, diagnostic?: ContextDiagnostic) {
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const fields = diagnostic ? ` ${JSON.stringify(diagnostic)}` : "";
    appendFileSync(join(STATE_DIR, "native-errors.log"), `${new Date().toISOString()} ${message}${fields}\n`, { mode: 0o600 });
  } catch {}
}

export function registerAntigravity(pi: ExtensionAPI) {
  let context: ExtensionContext | undefined;
  let sessionId: string | undefined;
  const clear = () => { if (sessionId) rmSync(statePath(sessionId), { force: true }); };
  const bridge = createAntigravityBridge({
    cwd: () => context!.cwd,
    piSessionId: () => sessionId,
    onContextFailure: logContextFailure,
    onImport(losses) {
      if (!context?.hasUI) return;
      const fields = [
        [losses.toolResultsTruncated, "tool result", "shortened"],
        [losses.toolImagesOmitted, "image", "omitted"],
      ] as const;
      const items = fields.filter(([count]) => count > 0)
        .map(([count, noun, verb]) => `${count} ${noun}${count === 1 ? "" : "s"} ${verb}`);
      if (items.length) context.ui.notify(`Antigravity imported this history with ${items.join(", ")}.`, "warning");
    },
    claim(state) {
      const path = statePath(sessionId!), claimed = `${path}.${randomUUID()}.claimed`;
      try {
        renameSync(path, claimed);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      try {
        const saved = JSON.parse(readFileSync(claimed, "utf8"));
        return saved.sessionId === state.sessionId && saved.configuration === state.configuration
          && saved.appDataDir === state.appDataDir && saved.imported === state.imported && saved.historyLength === state.historyLength && saved.historyKey === state.historyKey;
      } finally {
        rmSync(claimed, { force: true });
      }
    },
    save(state) {
      const leafId = context!.sessionManager.getLeafId();
      if (!leafId || !context!.sessionManager.getSessionFile()) return;
      mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
      const path = statePath(sessionId!), temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ ...state, leafId }), { mode: 0o600 });
      renameSync(temp, path);
      return true;
    },
  });
  const router = createSessionProviderRouter({
    providerId: PROVIDER_ID,
    bridges,
    bridge,
    isolateDisableContinuation: true,
    createTemporary: (temporaryId, cwd) => {
      return createAntigravityBridge({
        cwd: () => cwd,
        piSessionId: () => temporaryId,
        independent: true,
        onContextFailure: logContextFailure,
      });
    },
  });
  pi.registerProvider(PROVIDER_ID, {
    name: "Antigravity",
    api: PROVIDER_ID,
    baseUrl: "https://cloudcode-pa.googleapis.com",
    // Authentication belongs to agy; Pi never reads or stores its credentials.
    apiKey: "antigravity-cli-managed",
    models: cachedModels(),
    async refreshModels({ allowNetwork, stored, publish, signal }) {
      if (!allowNetwork) {
        const cached = stored?.models.filter((model) => model.provider === PROVIDER_ID && isGeminiModelId(model.id)) ?? [];
        const models = cached.map((model) => catalogModel(model.id));
        if (!signal.aborted) setCachedModels(models);
        return models;
      }
      let models;
      try {
        models = await discoverModels(router.context()?.cwd ?? process.cwd(), signal);
      } catch (error) {
        if (!signal.aborted) router.context()?.ui.notify(`Could not refresh Antigravity models (${isAuthenticationRequired(error)
          ? "agy is not signed in" : (error as Error).message}).`, "warning");
        throw error;
      }
      if (await publish({ persist: {
        models: models.map((model) => ({ ...model, api: PROVIDER_ID, provider: PROVIDER_ID, baseUrl: "https://cloudcode-pa.googleapis.com" })),
        checkedAt: Date.now(),
      } })) setCachedModels(models);
      return models;
    },
  });
  pi.on("session_start", (_event, ctx) => {
    void router.release();
    context = ctx;
    sessionId = ctx.sessionManager.getSessionId();
    router.bind(sessionId, ctx);
    // Serve the model runtime only once bound; until then the runtime keeps the callback of a bound Session.
    pi.registerProvider(PROVIDER_ID, { api: PROVIDER_ID, streamSimple: router.streamSimple });
    bridge.restore(loadState(ctx));
  });
  const navigate = () => { bridge.rebase(); clear(); };
  pi.on("session_tree", navigate);
  pi.on("session_compact", navigate);
  pi.on("agent_settled", () => bridge.settle());
  pi.on("session_shutdown", () => router.release());
}

export default registerAntigravity;
