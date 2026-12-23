// The providers' keys on the server: an owner keeps, replaces and removes one (`WebKeys`), a key typed or a reference
// to one (`"$NAME"`, `"!command"`), a session's worker reads them for a call (`CallKeys`), each reference resolved
// then, and nobody else holds either. The server's login shell is `/bin/sh` in a home folder of the test's own, whose
// `.profile` sets the variable the references read. One server for the file: each case keeps its own keys and ends
// with none kept.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	sessionOf,
	until,
} from "@earendil-works/pi-roam/v1";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	person,
	refused,
	type TestServer,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { CallKeys, WebKeys } from "../own.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

let s: TestServer;
let ownerOf: PiRoamPrincipal;
let editor: PiRoamPrincipal;
let worker: PiRoamPrincipal;
const saved = { HOME: process.env.HOME, SHELL: process.env.SHELL };
const home = mkdtempSync(join(tmpdir(), "pi-web-home-"));
before(async () => {
	writeFileSync(join(home, ".profile"), "export WEB_TEST_KEY=var-key-1\n");
	Object.assign(process.env, { HOME: home, SHELL: "/bin/sh" });
	s = await testServer({ plugins: [ROOT] }, context);
	ownerOf = await owner(s, context);
	const store = await thingsStore(s.host, context);
	editor = await person(s, { name: "Bob", in: [store.pi], role: "editor" }, context);
	const workspace = await store.makeWorkspace(
		{
			kind: SessionWorkspace.name,
			workspace: store.pi,
			name: "Web",
			input: {},
			by: { kind: "person", person: ownerOf.person },
		},
		context,
	);
	worker = { kind: "worker", session: sessionOf(workspace) };
	// Pi's file vault is made when its kind registers: a key kept before it is refused.
	await s.host.root(
		async (ctx) =>
			until(
				(await ctx.get(OneThing, { kind: FileVaultKind.name })).thing,
				(id) => id !== "",
				within("the vault", ctx),
			),
		context,
	);
});
after(async () => {
	await s?.close(context);
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(home, { recursive: true, force: true });
});

/** `fn` as `principal`, in a call scope of its own. */
const as = <T>(principal: PiRoamPrincipal, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) =>
	s.host.root(fn, context, { principal });

it("keeps an owner's keys in Secrets and gives them to a session's worker for a call", async () => {
	await as(ownerOf, async (ctx) => {
		const keys = await ctx.get(WebKeys, {});
		await keys.setKey({ provider: "exa", key: "exa-1" }, ctx);
		await keys.setKey({ provider: "tavily", key: "tavily-1" }, ctx);
		await until(keys.keys, (kept) => kept.length === 2, within("two kept", ctx));
		assert.deepEqual(keys.keys.value, [
			{ provider: "exa", source: { kind: "key" } },
			{ provider: "tavily", source: { kind: "key" } },
		]);
	});
	assert.deepEqual(await as(worker, async (ctx) => (await ctx.get(CallKeys, {})).keys({ use: "search" }, ctx)), {
		exa: "exa-1",
		parallel: null,
		jina: null,
		tavily: "tavily-1",
		problems: {},
	});
	// A fetch asks Exa and Jina Reader only: it gets no other key.
	assert.deepEqual(await as(worker, async (ctx) => (await ctx.get(CallKeys, {})).keys({ use: "fetch" }, ctx)), {
		exa: "exa-1",
		parallel: null,
		jina: null,
		tavily: null,
		problems: {},
	});
	await as(ownerOf, async (ctx) => {
		const keys = await ctx.get(WebKeys, {});
		// Replaced, and two at once both hold.
		await Promise.all([
			keys.setKey({ provider: "exa", key: "exa-2" }, ctx),
			keys.setKey({ provider: "jina", key: "jina-1" }, ctx),
		]);
		await keys.removeKey({ provider: "tavily" }, ctx);
		await keys.removeKey({ provider: "parallel" }, ctx);
	});
	assert.deepEqual(await as(worker, async (ctx) => (await ctx.get(CallKeys, {})).keys({ use: "search" }, ctx)), {
		exa: "exa-2",
		parallel: null,
		jina: "jina-1",
		tavily: null,
		problems: {},
	});
	await as(ownerOf, async (ctx) => {
		const keys = await ctx.get(WebKeys, {});
		await keys.removeKey({ provider: "exa" }, ctx);
		await keys.removeKey({ provider: "jina" }, ctx);
		await until(keys.keys, (kept) => kept.length === 0, within("none kept", ctx));
	});
});

/** The keys a worker's call of `search` gets now. */
const callKeys = () => as(worker, async (ctx) => (await ctx.get(CallKeys, {})).keys({ use: "search" }, ctx));

/** Keeps `key` for `provider` as the owner. */
const setKey = (provider: "exa" | "jina", key: string) =>
	as(ownerOf, async (ctx) => (await ctx.get(WebKeys, {})).setKey({ provider, key }, ctx));

/** Forgets every key kept, as the owner. */
const removeAll = () =>
	as(ownerOf, async (ctx) => {
		const keys = await ctx.get(WebKeys, {});
		for (const provider of ["exa", "parallel", "jina", "tavily"] as const) await keys.removeKey({ provider }, ctx);
	});

it("resolves a reference at each call: a variable of the login shell, a command's output, never kept or shown", async () => {
	try {
		await setKey("exa", "$WEB_TEST_KEY");
		// A command counting its runs in the home folder: each call runs it again.
		await setKey(
			"jina",
			'!n=$(cat "$HOME/runs" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$HOME/runs"; printf cmd-$n',
		);
		const sources = await as(ownerOf, async (ctx) => {
			const keys = await ctx.get(WebKeys, {});
			return (await until(keys.keys, (kept) => kept.length === 2, within("two kept", ctx))).toSorted((a, b) =>
				a.provider.localeCompare(b.provider),
			);
		});
		assert.deepEqual(sources, [
			{ provider: "exa", source: { kind: "variables", names: ["WEB_TEST_KEY"] } },
			{ provider: "jina", source: { kind: "command" } },
		]);
		assert.deepEqual(await callKeys(), {
			exa: "var-key-1",
			parallel: null,
			jina: "cmd-1",
			tavily: null,
			problems: {},
		});
		assert.deepEqual(await callKeys(), {
			exa: "var-key-1",
			parallel: null,
			jina: "cmd-2",
			tavily: null,
			problems: {},
		});
		// `${NAME}` reads the same variable, and literal text around it stays.
		await setKey("exa", `pre-$\u007BWEB_TEST_KEY}`);
		assert.equal((await callKeys()).exa, "pre-var-key-1");
		// A key with no reference in it, its escapes read: `$!` a leading `!`, `$$` a `$`.
		await setKey("exa", "$!literal-key");
		assert.equal((await callKeys()).exa, "!literal-key");
		await setKey("exa", "a$$B");
		assert.equal((await callKeys()).exa, "a$B");
		const exa = await as(ownerOf, async (ctx) =>
			(await ctx.get(WebKeys, {})).keys.value.find(({ provider }) => provider === "exa"),
		);
		assert.deepEqual(exa, { provider: "exa", source: { kind: "key" } });
	} finally {
		await removeAll();
	}
});

it("takes a key not set here from the login shell's variable Pi reads, as the shell has it now; one set here wins", async () => {
	const profile = join(home, ".profile");
	/** The providers whose key comes from the environment, once `done` holds of them. */
	const environment = (done: (providers: readonly string[]) => boolean) =>
		as(ownerOf, async (ctx) =>
			until((await ctx.get(WebKeys, {})).environment, done, within("the environment's keys", ctx)),
		);
	try {
		// Unset: none, and the keyless providers answer.
		assert.equal((await callKeys()).parallel, null);
		assert.deepEqual(await environment(() => true), []);
		// Set in a startup file: the shell is read again, and the next call has it.
		writeFileSync(profile, "export WEB_TEST_KEY=var-key-1\nexport PARALLEL_API_KEY=env-parallel\n");
		await environment((providers) => providers.includes("parallel"));
		assert.equal((await callKeys()).parallel, "env-parallel");
		// Set here: it wins, and Settings no longer says the environment.
		await as(ownerOf, async (ctx) =>
			(await ctx.get(WebKeys, {})).setKey({ provider: "parallel", key: "set-here" }, ctx),
		);
		assert.equal((await callKeys()).parallel, "set-here");
		assert.deepEqual(await environment((providers) => !providers.includes("parallel")), []);
		// Removed here: the environment's again.
		await removeAll();
		assert.equal((await callKeys()).parallel, "env-parallel");
	} finally {
		await removeAll();
		writeFileSync(profile, "export WEB_TEST_KEY=var-key-1\n");
		await environment((providers) => providers.length === 0);
	}
});

it("says why a reference can't be resolved, naming no value or command, and leaves the other keys theirs", async () => {
	/** Exa's problem in a call, with Jina's key beside it. */
	const problem = async () => {
		const keys = await callKeys();
		assert.equal(keys.jina, "jina-1");
		assert.equal(keys.exa, null);
		return JSON.stringify(keys.problems);
	};
	try {
		await setKey("jina", "jina-1");
		await setKey("exa", "$WEB_MISSING_KEY");
		assert.equal(await problem(), '{"exa":"key reads $WEB_MISSING_KEY, which isn\'t set in the login shell"}');
		// A name an object has of its own is no variable.
		await setKey("exa", "$constructor");
		assert.equal(await problem(), '{"exa":"key reads $constructor, which isn\'t set in the login shell"}');
		await setKey("exa", "!echo leaked-out; echo leaked-err >&2; exit 3");
		assert.equal(await problem(), '{"exa":"key command failed"}');
		// A command's output no request header takes is refused without it.
		await setKey("exa", "!printf 'two words'");
		assert.equal(await problem(), '{"exa":"key isn\'t one a request header takes"}');
	} finally {
		await removeAll();
	}
});

it("resolves one provider's key one call at a time, and again from the newest when it changed meanwhile", async () => {
	const log = join(home, "turns");
	const started = join(home, "started");
	try {
		// Two calls at once: the second command starts after the first ended.
		await setKey("exa", `!echo start >> "${log}"; sleep 0.3; echo end >> "${log}"; printf cmd-exa`);
		const both = await Promise.all([callKeys(), callKeys()]);
		assert.deepEqual(
			both.map(({ exa }) => exa),
			["cmd-exa", "cmd-exa"],
		);
		assert.equal(readFileSync(log, "utf8"), "start\nend\nstart\nend\n");
		// Removed while its command runs (its own mark says it started): the command is stopped, never writing its end,
		// and the call answers from the newest, none.
		rmSync(log);
		await setKey("exa", `!touch "${started}"; sleep 5; echo end >> "${log}"; printf old-exa`);
		const call = callKeys();
		while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 10));
		await as(ownerOf, async (ctx) => (await ctx.get(WebKeys, {})).removeKey({ provider: "exa" }, ctx));
		const answer = await call;
		assert.deepEqual([answer.exa, answer.problems], [null, {}]);
		assert.equal(existsSync(log), false);
	} finally {
		await removeAll();
	}
});

it("refuses the owners' keys to anyone else, a key no request header takes, and a call's keys to anyone but a worker", async () => {
	for (const key of ["two words", "line\nbreak", "ключ"])
		await refused(
			as(ownerOf, async (ctx) => (await ctx.get(WebKeys, {})).setKey({ provider: "exa", key }, ctx)),
			"invalid",
		);
	await refused(
		as(editor, async (ctx) => (await ctx.get(WebKeys, {})).setKey({ provider: "exa", key: "x" }, ctx)),
		"forbidden",
	);
	await refused(
		as(worker, async (ctx) => (await ctx.get(WebKeys, {})).setKey({ provider: "exa", key: "x" }, ctx)),
		"forbidden",
	);
	await refused(
		as(ownerOf, async (ctx) => (await ctx.get(CallKeys, {})).keys({ use: "search" }, ctx)),
		"forbidden",
	);
	await refused(
		as(editor, async (ctx) => (await ctx.get(CallKeys, {})).keys({ use: "search" }, ctx)),
		"forbidden",
	);
});
