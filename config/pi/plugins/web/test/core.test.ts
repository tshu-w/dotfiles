// The core's rules that pi-domo's web plugin tests and the Pi extension's tests do not reach through Pi: a fetched copy's
// maximum age, a fetch every caller cancelled, malformed provider entries, and the heap a long pattern search takes.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Worker } from "node:worker_threads";
import { createWeb, fetchRequest, type Keys } from "../core/web.ts";

const NO_KEYS: Keys = { exa: null, parallel: null, jina: null, tavily: null };
const originalFetch = globalThis.fetch;
beforeEach(() => {
	// Nothing leaves the machine: a test answers each request itself.
	globalThis.fetch = async (url: string | URL | Request) => {
		throw new Error(`unexpected fetch of ${url}`);
	};
});
afterEach(() => {
	globalThis.fetch = originalFetch;
});

const json = (value: unknown) => new Response(JSON.stringify(value));
const page = (pattern: string) => `Markdown Content:\n${`${"x".repeat(450)}${pattern}`.repeat(3)}`;
const failure = (promise: Promise<unknown>) =>
	promise.then(
		() => assert.fail("expected a failure"),
		(error: Error) => error.message,
	);

test("a fetched copy past its maximum age no longer serves later pages", async (t) => {
	const web = createWeb();
	const keys = () => NO_KEYS;
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	let requests = 0;
	globalThis.fetch = async () => (requests++, new Response(page("needle")));
	const at = (offset: number) => fetchRequest({ url: "https://aged.example", pattern: "needle", ...(offset ? { offset } : {}) });
	assert.equal((await web.fetch(keys, "a", at(0))).excerpts?.length, 3);
	now += 59 * 60_000;
	assert.equal((await web.fetch(keys, "a", at(1))).excerpts?.length, 3);
	now += 60_000;
	assert.equal(await failure(web.fetch(keys, "a", at(2))), "The earlier fetch of this page has expired. Fetch again from `offset=0`.");
	assert.equal(requests, 1);
});

test("a fetch every caller cancelled does not fill the cache when its response arrives anyway", async () => {
	const web = createWeb();
	const keys = () => NO_KEYS;
	let respond!: () => void;
	globalThis.fetch = (async () => {
		await new Promise<void>((resolve) => (respond = resolve));
		return new Response(page("needle"));
	}) as typeof fetch;
	const cancelled = new AbortController();
	const call = web.fetch(keys, "a", fetchRequest({ url: "https://ignored-abort.example", pattern: "needle" }), cancelled.signal);
	await new Promise((resolve) => setTimeout(resolve, 0));
	cancelled.abort();
	assert.equal(await failure(call), "Operation aborted");
	respond();
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(await failure(web.fetch(keys, "a", fetchRequest({ url: "https://ignored-abort.example", pattern: "needle", offset: 1 }))), "The earlier fetch of this page has expired. Fetch again from `offset=0`.");
});

test("a provider's failure repeating a key leaves the key out", async () => {
	const web = createWeb();
	const keys = () => ({ ...NO_KEYS, exa: "exa-secret", tavily: "tavily-secret" });
	const long = () => ({ ...NO_KEYS, exa: "exa-secret-0123456789" });
	const quoted = () => ({ ...NO_KEYS, exa: 'exa"quoted' });
	globalThis.fetch = async (_url: string | URL | Request, init?: RequestInit) => {
		const headers = init?.headers as Record<string, string>;
		throw new TypeError(`invalid header value ${headers["x-api-key"] ?? headers.Authorization}`);
	};
	assert.equal(
		await failure(web.search(keys, "q", 5)),
		"Web search failed:\n- Exa: invalid header value [key]\n- Tavily: invalid header value Bearer [key]",
	);
	globalThis.fetch = async () => new Response("bad key exa-secret", { status: 401 });
	assert.doesNotMatch(await failure(web.search(keys, "q", 5)), /secret/);
	// A key across the 200 characters of a body kept, its start within the message's: left out before the body is cut.
	globalThis.fetch = async (url: string | URL | Request) =>
		new URL(String(url)).hostname === "api.exa.ai" ? new Response(`${"x".repeat(185)}exa-secret-0123456789`, { status: 401 }) : new Response("down", { status: 503 });
	const cut = await failure(web.search(long, "q", 5));
	assert.match(cut, /^Web search failed:\n- Exa: HTTP 401: x+\[key/);
	assert.doesNotMatch(cut, /exa-/);
	// Escaped in a JSON body, and in a body the JSON parser would quote.
	globalThis.fetch = async (url: string | URL | Request) =>
		new URL(String(url)).hostname === "api.exa.ai" ? new Response(JSON.stringify({ error: 'bad key exa"quoted' }), { status: 401 }) : new Response('bad key exa"quoted');
	const both = await failure(web.search(quoted, "q", 5));
	assert.equal(both, 'Web search failed:\n- Exa: HTTP 401: {"error":"bad key [key]"}\n- Tavily: Invalid JSON response');
});

test("a key the host could not get is said, and its provider not asked, the others answering", async () => {
	const web = createWeb();
	const asked: string[] = [];
	globalThis.fetch = async (url: string | URL | Request) => {
		asked.push(new URL(String(url)).hostname);
		return new URL(String(url)).hostname === "api.exa.ai" ? json({ results: [{ url: "https://a.example" }] }) : new Response("down", { status: 503 });
	};
	const broken = () => ({ ...NO_KEYS, exa: "key", problems: { jina: "key command failed", tavily: "key took too long" } });
	assert.equal((await web.search(broken, "q", 5)).length, 1);
	assert.deepEqual(asked, ["api.exa.ai"]);
	const none = () => ({ ...NO_KEYS, problems: { exa: "key command failed", tavily: "key took too long" } });
	assert.equal(await failure(web.search(none, "q", 5)), "Web search failed:\n- Exa: key command failed\n- Tavily: key took too long");
	asked.length = 0;
	assert.equal(await failure(web.fetch(() => ({ ...NO_KEYS, problems: { jina: "key command failed" } }), "a", fetchRequest({ url: "https://p.example" }))), "Web fetch failed:\n- Jina: key command failed");
	assert.deepEqual(asked, []);
});

test("results a host does not take are left out before the next provider is asked", async () => {
	const web = createWeb();
	const keys = () => ({ ...NO_KEYS, exa: "key" });
	globalThis.fetch = async (url: string | URL | Request) =>
		new URL(String(url)).hostname === "api.exa.ai" ? json({ results: [{ url: "https://long.example/x" }] }) : json({ results: [{ url: "https://short.example" }] });
	assert.deepEqual(await web.search(keys, "q", 5, undefined, ({ url }) => !url.includes("long")), [{ title: "short.example", url: "https://short.example", snippet: "" }]);
});

test("a caller cancelled while asking for its keys leaves another caller of the same URL its fetch", async () => {
	const web = createWeb();
	const first = new AbortController();
	// The first caller's keys come from a call its cancellation ends (Pi Roam's ask of the server); the second's at once.
	const ended = () => new Promise<Keys>((_resolve, reject) => first.signal.addEventListener("abort", () => reject(new Error("ended"))));
	let requests = 0;
	globalThis.fetch = async () => (requests++, new Response("Markdown Content:\nbody"));
	const cancelled = web.fetch(ended, "a", fetchRequest({ url: "https://keys.example" }), first.signal);
	const kept = web.fetch(() => NO_KEYS, "a", fetchRequest({ url: "https://keys.example" }));
	first.abort();
	assert.equal(await failure(cancelled), "Operation aborted");
	assert.deepEqual(await kept, { title: "keys.example", content: "body" });
	assert.equal(requests, 1);
});

test("a caller whose keys come after another call fetched the page reads that copy", async () => {
	const web = createWeb();
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	let requests = 0;
	globalThis.fetch = async () => (requests++, new Response(`Markdown Content:\ncopy ${requests}`));
	const late = web.fetch(async () => (await held, NO_KEYS), "a", fetchRequest({ url: "https://late.example" }));
	assert.equal((await web.fetch(() => NO_KEYS, "a", fetchRequest({ url: "https://late.example" }))).content, "copy 1");
	release();
	assert.equal((await late).content, "copy 1");
	assert.equal(requests, 1);
});

test("malformed provider entries are skipped without losing the valid ones", async () => {
	const web = createWeb();
	const keys = () => ({ ...NO_KEYS, exa: "key", tavily: "key" });
	globalThis.fetch = async (url: string | URL | Request) =>
		new URL(String(url)).hostname === "api.exa.ai"
			? json({ results: [null, { url: "https://a.example", title: 5, text: 7 }, { url: "https://b.example", title: "B" }] })
			: new Response("Title: Jina\nMarkdown Content:\nbody");
	assert.deepEqual(await web.search(keys, "q", 5), [
		{ title: "a.example", url: "https://a.example", snippet: "" },
		{ title: "B", url: "https://b.example", snippet: "" },
	]);
	globalThis.fetch = async (url: string | URL | Request) => (new URL(String(url)).hostname === "api.exa.ai" ? json({ results: [{ title: "Exa", text: 42 }] }) : new Response("Title: Jina\nMarkdown Content:\nbody"));
	assert.deepEqual(await web.fetch(keys, "a", fetchRequest({ url: "https://odd.example" })), { title: "Jina", content: "body" });
});

test("pattern searches of a long page that lengthens when lowercased fit in a small heap", async () => {
	// Three at once, of a page at the 2 MB limit of characters that lowercase to two code units, in a worker whose 96 MB of
	// V8's old generation, which holds no typed array's buffer, holds the core and the page but not plain arrays of positions.
	const code = `
		const { parentPort } = require("node:worker_threads");
		globalThis.fetch = async () => new Response("Markdown Content:\\n" + "İ".repeat(999_000) + "[Needle]");
		import(${JSON.stringify(new URL("../core/web.ts", import.meta.url).href)}).then(async ({ createWeb, fetchRequest }) => {
			const web = createWeb();
			const keys = () => ({ exa: null, parallel: null, jina: null, tavily: null });
			const call = () => web.fetch(keys, "a", fetchRequest({ url: "https://long.example", pattern: "[needle]" }));
			parentPort.postMessage((await Promise.all([call(), call(), call()])).map((result) => result.excerpts.length));
		});`;
	const worker = new Worker(code, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 96 } });
	const totals = await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
	await worker.terminate();
	assert.deepEqual(totals, [1, 1, 1]);
});

test("a cancelled search fails as aborted", async () => {
	const aborted = new AbortController();
	aborted.abort();
	assert.equal(await failure(createWeb().search(() => NO_KEYS, "q", 5, aborted.signal)), "Operation aborted");
});

test("a call cancelled before or while its excerpts are found from the copy fails as aborted", async () => {
	const web = createWeb();
	globalThis.fetch = async () => new Response("Markdown Content:\nneedle");
	await web.fetch(() => NO_KEYS, "a", fetchRequest({ url: "https://scan.example" }));
	const cancelled = new AbortController();
	cancelled.abort();
	assert.equal(await failure(web.fetch(() => NO_KEYS, "a", fetchRequest({ url: "https://scan.example" }), cancelled.signal)), "Operation aborted");
	const aborted = new AbortController();
	const call = web.fetch(() => NO_KEYS, "a", fetchRequest({ url: "https://scan.example", pattern: "needle" }), aborted.signal);
	aborted.abort();
	assert.equal(await failure(call), "Operation aborted");
});

test("a fetch's arguments checked under a cancelled call are refused as aborted", () => {
	const aborted = new AbortController();
	aborted.abort();
	assert.throws(() => fetchRequest({ url: "https://example.com" }, aborted.signal), { message: "Operation aborted" });
});
