// The Antigravity model provider against `ModelProvider`'s contract test kit (`modelProviderCases`), and its models as a
// session lists them: the seeded provider in Pi, held by the owner (Manage), a Viewer of Pi and a session's agents; a
// person let in nowhere is refused. Its models have no live catalog: `modelsRefreshedAt` `none`, `refreshModels`
// refused.

import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { type ModelId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { OneThing } from "@earendil-works/pi-roam/v1/server";

import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	modelProviderCases,
	owner,
	person,
	type TestServer,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { ANTIGRAVITY, AntigravityProvider, type AntigravityProviderId } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** A server with the plugin, the seeded provider's id and a session's workspace the owner made. */
async function world(s: TestServer) {
	const maker = await owner(s, context);
	const one = await s.host.get(OneThing, { kind: AntigravityProvider.name }, context);
	// The seed's id, as the things layer made it for the kind.
	const provider = (await until(
		one.thing,
		(id) => id !== "",
		within("the seeded provider", context),
	)) as AntigravityProviderId;
	const store = await thingsStore(s.host, context);
	const workspace = sessionOf(
		await store.makeWorkspace(
			{
				kind: SessionWorkspace.name,
				workspace: store.pi,
				name: "Kit",
				input: {},
				by: { kind: "person", person: maker.person },
			},
			context,
		),
	);
	return { maker, provider, workspace, pi: store.pi };
}

modelProviderCases(AntigravityProvider.name, async (t) => {
	const s = await testServer({ plugins: [ROOT] }, context);
	t.after(() => s.close(context));
	const { maker, provider, workspace, pi } = await world(s);
	return {
		host: s.host,
		Kind: AntigravityProvider,
		workspace,
		provider,
		maker,
		reader: await person(s, { name: "Bob", in: [pi], role: "viewer" }, context),
		outsider: await person(s, { name: "Carl" }, context),
		agent: { kind: "worker", session: workspace },
	};
});

it("lists the Gemini models Antigravity thinks with to a session's agents, each defined on Antigravity's API", async (t) => {
	const s = await testServer({ plugins: [ROOT] }, context);
	t.after(() => s.close(context));
	const { provider, workspace } = await world(s);
	const models = await s.host.get(SessionModels, { workspace, agents: "own" }, context);
	await until(models.providers, (ids) => ids.includes(provider), within("the provider listed", context));
	const rows = (await models.list!({}, context)).find((row) => row.provider === provider);
	assert.equal(rows?.providerName, "Antigravity");
	const ids = rows!.models.map(({ model }) => model);
	assert.deepEqual(ids.toSorted(), ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"]);
	const definition = (await models.definition!(
		{ provider, model: "gemini-4-hydrogen" as ModelId },
		context,
	)) as Record<string, unknown>;
	assert.equal(definition.api, ANTIGRAVITY);
	assert.equal(definition.provider, ANTIGRAVITY);
	assert.equal(definition.contextWindow, 256_000);
	assert.equal(definition.reasoning, true);
});
