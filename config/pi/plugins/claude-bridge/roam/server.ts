// The Claude Code model provider on the server: its models (pi-ai's Anthropic models as Claude Code serves them),
// `authorize` and its prompt cache settings. Claude Code keeps its own sign-in, so `authorize` gives a placeholder key
// and `signInAgain` is refused; the models have no live catalog, so `refreshModels` is refused.

import { type Api, constant, defineFacet, invalid, type Model } from "@earendil-works/pi-roam/v1";
import {
	DEFAULT_PROMPT_CACHE,
	type ModelInfo,
	type ModelsRefreshedAt,
	PromptCache,
} from "@earendil-works/pi-roam/v1/providers";
import { loadProvider, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	ModelDefinitions,
	ModelRows,
	modelDefinition,
	modelInfo,
	modelRows,
	setPromptCache,
} from "@earendil-works/pi-roam/v1/server/providers";
import { claudeCodeModels } from "../core/models.ts";
import { CLAUDE_CODE, ClaudeCodeProvider } from "./contract.ts";
import { claudePlugin } from "./plugin.ts";

/** Claude Code's models as rows, for its `models` list. */
const ClaudeCodeModels = claudePlugin.local("models", { version: 1, params: {}, members: { rows: ModelRows } });

/** Its prompt cache settings. */
const PromptCacheValue = claudePlugin.thingValue(ClaudeCodeProvider, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

/** Its models' definitions: pi-ai's Anthropic models as Claude Code serves them, under its provider id and API. */
async function definitions(): Promise<Model<Api>[]> {
	const anthropic = await loadProvider("anthropic");
	if (anthropic === undefined) throw new Error("claude-code: pi-ai has no Anthropic provider");
	return claudeCodeModels(anthropic.getModels()).map((model) => ({
		...model,
		api: CLAUDE_CODE,
		provider: CLAUDE_CODE,
		baseUrl: "https://api.anthropic.com",
	}));
}

/** The models, loaded at the first use and kept: they are pi-ai's shipped list. */
let loaded: Promise<Model<Api>[]> | undefined;
const models = () => {
	loaded ??= definitions();
	return loaded;
};

export default defineFacet((host, self) => {
	host.serve(ClaudeCodeModels, (_params, object) => {
		const infos = object.writable<ModelInfo[]>([]);
		object.open(
			async () => infos.set((await models()).map(modelInfo)),
			() => {},
		);
		return {
			rows: modelRows(
				object,
				object.derive([infos], ([rows]) => rows),
			),
		};
	});
	thingServer(host, ClaudeCodeProvider, {
		values: [PromptCacheValue],
		implement: ({ thing, self: object }) => {
			const promptCache = PromptCacheValue.at(object, thing);
			return {
				info: constant({
					providerType: CLAUDE_CODE,
					providerName: "Claude Code",
					method: "oauth" as const,
					status: "signedIn" as const,
					catalog: { kind: "listed" as const },
				}),
				// Read whole: a few models.
				models: object.list("models", object.get(ClaudeCodeModels, {}).rows).value,
				authorize: async () => ({ auth: { apiKey: "claude-code-managed" } }),
				signInAgain: async () => {
					throw invalid("args", "Claude Code: run `claude auth login` with your Claude subscription account");
				},
				modelsRefreshedAt: constant<ModelsRefreshedAt>({ kind: "none" }),
				refreshModels: async () => {
					throw invalid("args", "Claude Code: nothing to refresh");
				},
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
	});
	self.contribute(ModelDefinitions, [
		{
			kind: ClaudeCodeProvider.name,
			definition: async (_thing, model) => {
				const found = (await models()).find(({ id }) => id === model);
				return found === undefined ? undefined : modelDefinition(found);
			},
			typed: async () => [],
		},
	]);
});
