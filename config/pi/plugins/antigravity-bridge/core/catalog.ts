import { getModels } from "@earendil-works/pi-ai/compat";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { antigravityModel } from "./models.ts";
import { createAcpConnection } from "./transport.ts";

type CatalogModel = Extract<ProviderModelConfig, { type?: "chat" }>;
let googleModels: Map<string, ReturnType<typeof getModels>[number]> | undefined;
const getGoogleModel = (id: string) => (googleModels ??= new Map(getModels("google").map((m) => [m.id, m]))).get(id);

export const catalogModel = (id: string): CatalogModel => antigravityModel(getGoogleModel(id)!);

export const isGeminiModelId = (id: unknown): id is string => typeof id === "string" && id.startsWith("gemini-") && getGoogleModel(id) !== undefined;

export async function discoverModels(cwd: string, signal: AbortSignal): Promise<CatalogModel[]> {
  const conn = await createAcpConnection(cwd, { update() {}, tool: async () => { throw new Error("Model discovery cannot execute tools"); } }, [], undefined, signal);
  const abort = () => conn.close();
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const session = await conn.request("session/new", { cwd, mcpServers: [] });
    const sel = session.configOptions?.find((o: any) => o.type === "select" && (o.category === "model" || o.id === "model"));
    const choices = (sel?.options ?? []).flatMap((e: any) => Array.isArray(e.options) ? e.options : [e]);
    const ids = choices.length ? choices.map((e: any) => e.value) : (session.models?.availableModels ?? []).map((e: any) => e.modelId);
    const models = new Map<string, CatalogModel>();
    for (const id of ids) if (isGeminiModelId(id) && !models.has(id)) models.set(id, catalogModel(id));
    if (!models.size) throw new Error("Antigravity did not advertise any models");
    return [...models.values()];
  } finally { signal.removeEventListener("abort", abort); conn.close(); }
}
