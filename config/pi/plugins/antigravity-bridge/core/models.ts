import type { Model } from "@earendil-works/pi-ai";

/** Native context windows of the Gemini models Antigravity thinks with; other models keep pi-ai's. */
export const CONTEXT_WINDOWS: Record<string, number> = { "gemini-4-hydrogen": 256_000, "gemini-4-neon": 512_000, "gemini-4-carbon": 512_000 };

/** pi-ai's Google model `m` as Antigravity serves it. */
export function antigravityModel(m: Model<any>) {
  const reasoning = m.id in CONTEXT_WINDOWS;
  return {
    id: m.id, name: m.name, reasoning, input: ["text", "image"] as ("text" | "image")[], ...(reasoning ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
    compat: { supportsMidConvoSystemMessages: false }, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: CONTEXT_WINDOWS[m.id] ?? m.contextWindow, maxTokens: m.maxTokens,
  };
}
