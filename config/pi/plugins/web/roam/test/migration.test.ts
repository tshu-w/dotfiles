// The keys document's version 1 (commit 6099e8b: tokens only, every key as typed) opened by this version: its keys stay
// keys, read as they were typed, a `$` or a `!` in one included, and the opening's cleanup keeps their secrets. The old
// plugin is that commit's tree, run on the same data directory first; a checkout without that commit (a shallow clone)
// skips the case, saying so.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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
import { owner, type TestServer, testServer, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import { CallKeys, WebKeys } from "../own.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const V1 = "6099e8b";

/** Whether this checkout has version 1's commit. */
const hasV1 = (() => {
	try {
		execFileSync("git", ["-C", ROOT, "cat-file", "-e", `${V1}^{commit}`], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

const saved = { HOME: process.env.HOME, SHELL: process.env.SHELL };
const scratch = mkdtempSync(join(tmpdir(), "pi-web-v1-"));
after(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(scratch, { recursive: true, force: true });
});

/** `fn` as `principal` on `s`. */
const as = <T>(s: TestServer, principal: PiRoamPrincipal, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) =>
	s.host.root(fn, context, { principal });

it(
	"keeps version 1's keys as typed keys, a `$` or a `!` in them read as it is",
	{ skip: !hasV1 && `no commit ${V1} here` },
	async () => {
		// No key from the environment: an empty home folder and `/bin/sh`.
		const home = join(scratch, "home");
		mkdirSync(home);
		Object.assign(process.env, { HOME: home, SHELL: "/bin/sh" });
		// Version 1's tree, with this repository's packages.
		const old = join(scratch, "pi-web");
		mkdirSync(old);
		execFileSync("sh", ["-c", `git -C "${ROOT}" archive ${V1} | tar -x -C "${old}"`]);
		symlinkSync(join(ROOT, "node_modules"), join(old, "node_modules"));
		const dataDir = join(scratch, "data");

		const first = await testServer({ plugins: [old], dataDir }, context);
		try {
			// Version 1's own contract: its keys object took keys only, and answered which were kept.
			const v1 = (await import(pathToFileURL(join(old, "roam", "own.ts")).href)) as { WebKeys: typeof WebKeys };
			const principal = await owner(first, context);
			await as(first, principal, async (ctx) => {
				await until(
					(await ctx.get(OneThing, { kind: FileVaultKind.name })).thing,
					(id) => id !== "",
					within("the vault", ctx),
				);
				const keys = await ctx.get(v1.WebKeys, {});
				await keys.setKey({ provider: "exa", key: "$NOT_A_VARIABLE" }, ctx);
				await keys.setKey({ provider: "jina", key: "!not-a-command" }, ctx);
			});
		} finally {
			// Stopped, its data directory left for the next server (a close removes it).
			await first.stop(context);
		}

		const s = await testServer({ plugins: [ROOT], dataDir }, context);
		try {
			const principal = await owner(s, context);
			const store = await thingsStore(s.host, context);
			const workspace = await store.makeWorkspace(
				{
					kind: SessionWorkspace.name,
					workspace: store.pi,
					name: "Web",
					input: {},
					by: { kind: "person", person: principal.person },
				},
				context,
			);
			const sources = await as(s, principal, async (ctx) => {
				const keys = await ctx.get(WebKeys, {});
				return until(keys.keys, (kept) => kept.length === 2, within("two kept", ctx));
			});
			assert.deepEqual(sources, [
				{ provider: "exa", source: { kind: "key" } },
				{ provider: "jina", source: { kind: "key" } },
			]);
			const worker: PiRoamPrincipal = { kind: "worker", session: sessionOf(workspace) };
			assert.deepEqual(
				await as(s, worker, async (ctx) => (await ctx.get(CallKeys, {})).keys({ use: "fetch" }, ctx)),
				{
					exa: "$NOT_A_VARIABLE",
					parallel: null,
					jina: "!not-a-command",
					tavily: null,
					problems: {},
				},
			);
		} finally {
			await s.close(context);
		}
	},
);
