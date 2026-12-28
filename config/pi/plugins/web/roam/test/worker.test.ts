// The web tools as a session's agents call them, from scripts on a faux model: search and fetch without setup (Tavily's
// keyless access, Jina Reader), with the owner's keys from the server, a refused local address, and a page cut at Pi's
// limits. The services are stood in: every request to them is answered here, and nothing else is touched. The server's
// login shell is `/bin/sh` in an empty home folder of the test's own, so no key comes from the environment. One server
// and one harness for the file: each case fetches its own URLs and leaves no key kept.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
	owner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { WebToolsKind } from "../contract.ts";
import { WebKeys } from "../own.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVICES = new Set(["api.exa.ai", "api.parallel.ai", "s.jina.ai", "r.jina.ai", "api.tavily.com"]);

/** A request to a service, as the stand-in saw it. */
type Asked = { host: string; url: string; headers: Record<string, string>; body: unknown };

const realFetch = globalThis.fetch;
let asked: Asked[] = [];
let answer: (request: Asked) => Response = () => new Response("down", { status: 503 });

let t: TestServer;
let h: TestHarness;
const saved = { HOME: process.env.HOME, SHELL: process.env.SHELL };
const home = mkdtempSync(join(tmpdir(), "pi-web-home-"));
before(async () => {
	Object.assign(process.env, { HOME: home, SHELL: "/bin/sh" });
	// The services' requests are answered here; Pi Roam's own go on as they would.
	globalThis.fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (!SERVICES.has(url.hostname)) return realFetch(input, init);
		const request = {
			host: url.hostname,
			url: url.href,
			headers: { ...(init?.headers as Record<string, string>) },
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
		};
		asked.push(request);
		return answer(request);
	};
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT] }, context);
	// Pi's web tools thing, seeded when the kind registers, held by the session's agents with Use a moment later.
	const tools = await t.host.root(
		async (ctx) =>
			until((await ctx.get(OneThing, { kind: WebToolsKind.name })).thing, (id) => id !== "", within("Web", ctx)),
		context,
	);
	await h.held(tools, (held) => held.granted.has("use"), context);
});
afterEach(() => {
	asked = [];
});
after(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
		globalThis.fetch = realFetch;
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(home, { recursive: true, force: true });
	}
});

/** What the script `code` returns, run by the agent in one turn: a value as JSON, a text as it is. */
async function script(code: string): Promise<unknown> {
	h.respond([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Done.")]),
	]);
	assert.equal((await h.ask("Go.", context)).status, "done");
	const text = h.results().at(-1)!.text;
	const output = text.slice(text.indexOf("Output:\n") + "Output:\n".length);
	return /^[[{]/.test(output) ? JSON.parse(output) : output;
}

const json = (value: unknown) => new Response(JSON.stringify(value));

it("searches through Tavily and reads pages through Jina Reader with no keys kept", async () => {
	answer = ({ host }) =>
		host === "api.tavily.com"
			? json({ results: [{ title: "Found", url: "https://a.example", content: "one\ntwo" }] })
			: new Response(`Title: Doc\nMarkdown Content:\n${`${"x".repeat(450)}needle`.repeat(3)}`);
	const answered = await script(
		"const search = await tools.tshuw__web__tools__search({ query: ' q ' }); " +
			"const first = await tools.tshuw__web__tools__fetch({ url: 'example.com/doc', pattern: 'needle', limit: 2 }); " +
			"const rest = await tools.tshuw__web__tools__fetch({ url: 'https://example.com/doc', pattern: 'needle', offset: first.nextOffset }); " +
			"return { search, first: [first.title, first.total, first.excerpts.length, first.nextOffset], rest: [rest.excerpts.length, rest.nextOffset ?? null] };",
	);
	assert.deepEqual(answered, {
		search: { results: [{ title: "Found", url: "https://a.example", snippet: "one\ntwo" }] },
		first: ["Doc", 3, 2, 2],
		rest: [1, null],
	});
	assert.deepEqual(
		asked.map(({ host, headers }) => [host, headers["X-Tavily-Access-Mode"] ?? headers.Authorization ?? null]),
		[
			["api.tavily.com", "keyless"],
			["r.jina.ai", null],
		],
	);
	assert.deepEqual(asked[0]!.body, { query: "q", max_results: 5, include_answer: false, search_depth: "basic" });
});

it("asks the services with the owner's keys, taken from the server for the call", async () => {
	const principal = await owner(t, context);
	await t.host.root(
		async (ctx) => {
			await until(
				(await ctx.get(OneThing, { kind: FileVaultKind.name })).thing,
				(id) => id !== "",
				within("the vault", ctx),
			);
			await (await ctx.get(WebKeys, {})).setKey({ provider: "exa", key: "exa-key" }, ctx);
		},
		context,
		{ principal },
	);
	try {
		answer = ({ host }) =>
			host === "api.exa.ai"
				? json({ results: [{ title: "Exa", url: "https://e.example", highlights: ["hit"], text: "page" }] })
				: new Response("down", { status: 503 });
		assert.deepEqual(
			await script(
				"const { results } = await tools.tshuw__web__tools__search({ query: 'q', limit: 1 }); " +
					"const page = await tools.tshuw__web__tools__fetch({ url: 'https://keyed.example' }); " +
					"return { results, page };",
			),
			{
				results: [{ title: "Exa", url: "https://e.example", snippet: "hit" }],
				page: { title: "Exa", chars: 4, content: "page", truncated: false },
			},
		);
		assert.deepEqual(
			asked.map(({ host, headers }) => [host, headers["x-api-key"]]),
			[
				["api.exa.ai", "exa-key"],
				["api.exa.ai", "exa-key"],
			],
		);
		assert.equal((asked[0]!.body as { numResults: number }).numResults, 1);
	} finally {
		await t.host.root(async (ctx) => (await ctx.get(WebKeys, {})).removeKey({ provider: "exa" }, ctx), context, {
			principal,
		});
	}
});

it("takes the number of results as limit only", async () => {
	const refusal = await script(
		"try { await tools.tshuw__web__tools__search({ query: 'q', numResults: 1 }); return 'searched'; } " +
			"catch (error) { return String(error.message ?? error); }",
	);
	assert.match(String(refusal), /numResults: unknown field/);
	assert.deepEqual(asked, []);
});

it("refuses a local address without asking a service, as the script's error", async () => {
	const refusal = await script(
		"try { await tools.tshuw__web__tools__fetch({ url: 'http://localhost:3000' }); return 'fetched'; } " +
			"catch (error) { return String(error.message ?? error); }",
	);
	assert.match(String(refusal), /Web fetch failed: The fetch services cannot reach local or private addresses/);
	assert.deepEqual(asked, []);
});

it("cuts a long page at Pi's limits and says so", async () => {
	const page = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n");
	answer = () => new Response(`Title: Long\nMarkdown Content:\n${page}`);
	const answered = (await script(
		"const page = await tools.tshuw__web__tools__fetch({ url: 'https://long.example' }); " +
			"return { chars: page.chars, truncated: page.truncated, last: page.content.split('\\n').at(-1), path: page.fullOutputPath ?? null };",
	)) as Record<string, unknown>;
	// Two lines of the 2,000 are the title's; no machine in the harness, so no file.
	assert.deepEqual(answered, { chars: page.length, truncated: true, last: "line 1997", path: null });
});
