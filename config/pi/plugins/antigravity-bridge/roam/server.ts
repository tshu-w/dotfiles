// The Antigravity model provider on the server: its models (the Gemini models the core knows Antigravity's context
// windows and thinking levels of, from pi-ai's Google list), `authorize` and its prompt cache settings. `agy` keeps its
// own sign-in, so `authorize` gives a placeholder key and `signInAgain` is refused; asking `agy` for its models would
// run it on the server, so the list is fixed and `refreshModels` is refused.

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
import { antigravityModel, CONTEXT_WINDOWS } from "../core/models.ts";
import { ANTIGRAVITY, AntigravityProvider } from "./contract.ts";
import { antigravityPlugin } from "./plugin.ts";

/** Antigravity's models as rows, for its `models` list. */
const AntigravityModels = antigravityPlugin.local("models", { version: 1, params: {}, members: { rows: ModelRows } });

/** Its prompt cache settings. */
const PromptCacheValue = antigravityPlugin.thingValue(AntigravityProvider, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

/** Its models' definitions: pi-ai's Google models the core has context windows for, under its provider id and API. */
async function definitions(): Promise<Model<Api>[]> {
	const google = await loadProvider("google");
	if (google === undefined) throw new Error("antigravity: pi-ai has no Google provider");
	return google
		.getModels()
		.filter(({ id }) => id in CONTEXT_WINDOWS)
		.map((model) => ({
			...antigravityModel(model),
			api: ANTIGRAVITY,
			provider: ANTIGRAVITY,
			baseUrl: "https://cloudcode-pa.googleapis.com",
		}));
}

/** The models, loaded at the first use and kept: they are pi-ai's shipped list. */
let loaded: Promise<Model<Api>[]> | undefined;
const models = () => {
	loaded ??= definitions();
	return loaded;
};

export default defineFacet((host, self) => {
	host.serve(AntigravityModels, (_params, object) => {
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
	thingServer(host, AntigravityProvider, {
		values: [PromptCacheValue],
		implement: ({ thing, self: object }) => {
			const promptCache = PromptCacheValue.at(object, thing);
			return {
				info: constant({
					providerType: ANTIGRAVITY,
					providerName: "Antigravity",
					method: "oauth" as const,
					status: "signedIn" as const,
					catalog: { kind: "listed" as const },
				}),
				// Read whole: a few models.
				models: object.list("models", object.get(AntigravityModels, {}).rows).value,
				authorize: async () => ({ auth: { apiKey: "antigravity-cli-managed" } }),
				signInAgain: async () => {
					throw invalid(
						"args",
						"Antigravity: run `agy` on the machine Pi runs on and sign in with your Google account",
					);
				},
				modelsRefreshedAt: constant<ModelsRefreshedAt>({ kind: "none" }),
				refreshModels: async () => {
					throw invalid("args", "Antigravity: nothing to refresh");
				},
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
	});
	self.contribute(ModelDefinitions, [
		{
			kind: AntigravityProvider.name,
			definition: async (_thing, model) => {
				const found = (await models()).find(({ id }) => id === model);
				return found === undefined ? undefined : modelDefinition(found);
			},
			typed: async () => [],
		},
	]);
});
