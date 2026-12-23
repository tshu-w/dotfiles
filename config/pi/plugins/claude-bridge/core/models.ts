import type { Model } from "@earendil-works/pi-ai";

/** Anthropic's models as Claude Code serves them: undated ids only, names without "(latest)", one-hour prompt cache. */
export const claudeCodeModels = (models: readonly Model<any>[]) => models.filter((m) => !/-\d{8}$/.test(m.id)).map((m) => ({
  id: m.id, name: m.name.replace(/ \(latest\)$/, ""), reasoning: m.reasoning, thinkingLevelMap: m.thinkingLevelMap,
  compat: m.compat, input: m.input, cost: m.cost, contextWindow: m.contextWindow, promptCache: { short: 3600, long: 3600 }, maxTokens: m.maxTokens,
}));
