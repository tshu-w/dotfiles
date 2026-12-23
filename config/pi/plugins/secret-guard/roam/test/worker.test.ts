// The guard in a conversation, on a faux model (`testHarness`): the coding tools on This device in a temporary home,
// and a fixture plugin's tool with a structured output schema (the shape of an MCP tool) beside them. Calls naming a
// credential path are blocked, the model's and a script's; secrets are redacted from what the model and scripts get.

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { REDACTION_MESSAGE } from "../../core/guard.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../test/roam-fixture/", import.meta.url));
const PLUGINS = [ROOT, FIXTURE];
// The coding tools and their machine are built-ins the server loads anyway; the worker loads them as named.
const WORKER = [...PLUGINS, builtInPlugin("tools"), builtInPlugin("environments")];

// Assembled at run time, so this file carries no literal secret or credential path.
const NETRC = `.net${"rc"}`;
const TOKEN = `sk-${"a".repeat(24)}`;
const NOTICE = `[warn] ${REDACTION_MESSAGE}\n</harness>`;

let t: TestServer;
let h: TestHarness;
let home: string;
beforeEach(async () => {
	t = await testServer({ plugins: [...PLUGINS, TEST_MODEL_PROVIDER] }, context);
	const one = await t.host.get(OneThing, { kind: ThisDevice.name }, context);
	const machine = await until(one.thing, (id) => id !== "", within("This device", context));
	home = t.home;
	const location = { machine, folder: home } as Location;
	h = await testHarness(t, { plugins: WORKER, location }, context);
	await mkdir(join(home, "app"));
	await writeFile(join(home, "app", "config.json"), `{"client_secret": "example-value", "safe": "ok"}\n`);
	await writeFile(join(home, "app", "main.ts"), `const API_KEY = process.env.API_KEY;\nconst key = "${TOKEN}";\n`);
	await writeFile(join(home, "app", "env.sh"), `export API_TOKEN="example-value"\n`);
});
afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
	}
});

/** Runs the model's tool calls, one round, and answers; the round's results as the model got them. */
async function round(calls: readonly ReturnType<typeof fauxToolCall>[]) {
	h.respond([fauxAssistantMessage([...calls], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Done.")])]);
	assert.equal((await h.ask("Go.", context)).status, "done");
	return h.results();
}

const script = (code: string) => fauxToolCall("codemode", { code });

it("blocks the model's calls naming a credential path", async () => {
	const results = await round([
		fauxToolCall("read", { path: `~/${NETRC}` }),
		fauxToolCall("bash", { command: `cat ~/'${NETRC}'` }),
		fauxToolCall("write", { path: "~/.ssh/id_ed25519", content: "x" }),
		fauxToolCall("read", { path: "app/main.ts" }),
	]);
	assert.deepEqual(
		results.map(({ isError }) => isError),
		[true, true, true, false],
	);
	assert.match(results[0]!.text, new RegExp(`Tool call blocked: Sensitive file \\(\\${NETRC}\\)`));
	assert.match(results[1]!.text, new RegExp(`Tool call blocked: Sensitive path in command \\(\\${NETRC}\\)`));
});

it("redacts the model's results by the reading tool's rules, the notice after the output", async () => {
	const [config, source, shell] = await round([
		fauxToolCall("read", { path: "app/config.json" }),
		fauxToolCall("read", { path: "app/main.ts" }),
		fauxToolCall("bash", { command: "cat app/env.sh app/main.ts" }),
	]);
	assert.match(config!.text, /"client_secret": "\[REDACTED\]", "safe": "ok"/);
	assert.ok(config!.text.trimEnd().endsWith(NOTICE), config!.text);
	// A source read keeps its declarations; a known token shape goes everywhere.
	assert.match(source!.text, /const API_KEY = process\.env\.API_KEY;\nconst key = "\[REDACTED\]";/);
	assert.match(shell!.text, /export API_TOKEN="\[REDACTED\]"/);
	assert.ok(!`${config!.text}${source!.text}${shell!.text}`.includes(TOKEN));
});

it("keeps the notice when the output is cut", async () => {
	const [long] = await round([fauxToolCall("bash", { command: `seq 1 50000; echo "API_TOKEN=${TOKEN}"` })]);
	assert.match(long!.text, /API_TOKEN=\[REDACTED\]\n/);
	// Durable shows its own cut only while a hook keeps the output; bash still names its full output.
	assert.match(long!.text, /\[info\] Full output: /);
	assert.ok(long!.text.includes(NOTICE.split("\n")[0]!), long!.text.slice(-500));
	assert.ok(!long!.text.includes(TOKEN));
});

it("passes a clean result unchanged", async () => {
	const [clean] = await round([fauxToolCall("bash", { command: "echo safe" })]);
	assert.equal(clean!.isError, false);
	assert.ok(!clean!.text.includes(REDACTION_MESSAGE));
});

it("blocks a script's nested calls and redacts what scripts get, the notice passed on", async () => {
	const [result] = await round([
		script(
			[
				"const out = {};",
				'out.read = await tools.read({ path: "app/config.json" });',
				'out.bash = await tools.bash({ command: "cat app/env.sh" });',
				`try { await tools.read({ path: "~/${NETRC}" }); out.blocked = "no"; } catch (e) { out.blocked = String(e.message); }`,
				"out.fixture = await tools.fixture_secret({});",
				"out.printed = await tools.fixture_printed({});",
				"return JSON.stringify(out);",
			].join("\n"),
		),
	]);
	const text = result!.text;
	// The script's value, then the notice for what its nested calls' redaction left in it.
	assert.ok(text.endsWith(NOTICE), text);
	assert.deepEqual(JSON.parse(text.slice(text.indexOf("Output:\n") + 8, text.indexOf("<harness>"))), {
		read: '{"client_secret": "[REDACTED]", "safe": "ok"}\n',
		bash: { output: 'export API_TOKEN="[REDACTED]"\n', truncated: false, exitCode: 0 },
		blocked: `Tool call blocked: Sensitive file (${NETRC})`,
		fixture: { token: "[REDACTED]", nested: ["Authorization: Bearer [REDACTED]"] },
		printed: "API_TOKEN=[REDACTED]\n",
	});
});

it("redacts what a script returns itself", async () => {
	const [result] = await round([script('return "sk-" + "a".repeat(24);')]);
	assert.ok(!result!.text.includes(TOKEN), result!.text);
	assert.ok(result!.text.endsWith(NOTICE), result!.text);
});
