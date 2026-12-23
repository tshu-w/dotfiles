// The Claude Code model provider against `ModelProvider`'s contract test kit (`modelProviderCases`), and its models as a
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
import { CLAUDE_CODE, ClaudeCodeProvider, type ClaudeCodeProviderId } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** A server with the plugin, the seeded provider's id and a session's workspace the owner made. */
async function world(s: TestServer) {
	const maker = await owner(s, context);
	const one = await s.host.get(OneThing, { kind: ClaudeCodeProvider.name }, context);
	// The seed's id, as the things layer made it for the kind.
	const provider = (await until(
		one.thing,
		(id) => id !== "",
		within("the seeded provider", context),
	)) as ClaudeCodeProviderId;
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

modelProviderCases(ClaudeCodeProvider.name, async (t) => {
	const s = await testServer({ plugins: [ROOT] }, context);
	t.after(() => s.close(context));
	const { maker, provider, workspace, pi } = await world(s);
	return {
		host: s.host,
		Kind: ClaudeCodeProvider,
		workspace,
		provider,
		maker,
		reader: await person(s, { name: "Bob", in: [pi], role: "viewer" }, context),
		outsider: await person(s, { name: "Carl" }, context),
		agent: { kind: "worker", session: workspace },
	};
});

it("lists Anthropic's undated models to a session's agents, each defined on Claude Code's API", async (t) => {
	const s = await testServer({ plugins: [ROOT] }, context);
	t.after(() => s.close(context));
	const { provider, workspace } = await world(s);
	const models = await s.host.get(SessionModels, { workspace, agents: "own" }, context);
	await until(models.providers, (ids) => ids.includes(provider), within("the provider listed", context));
	const rows = (await models.list!({}, context)).find((row) => row.provider === provider);
	assert.equal(rows?.providerName, "Claude Code");
	const ids = rows!.models.map(({ model }) => model);
	assert.ok(ids.some((id) => id.startsWith("claude-")));
	assert.ok(
		ids.every((id) => !/-\d{8}$/.test(id)),
		`no dated ids: ${ids.join(", ")}`,
	);
	const definition = (await models.definition!({ provider, model: ids[0] as ModelId }, context)) as Record<
		string,
		unknown
	>;
	assert.equal(definition.api, CLAUDE_CODE);
	assert.equal(definition.provider, CLAUDE_CODE);
	assert.deepEqual(definition.promptCache, { short: 3600, long: 3600 });
});
