// The hooks' decisions without a harness: what each tool's call names, and what a result becomes.

import assert from "node:assert/strict";
import { it } from "node:test";
import { blockReason, REDACTION_MESSAGE } from "../../core/guard.ts";
import { redacted, targetOf } from "../guard.ts";

const NETRC = `.net${"rc"}`;
const TOKEN = `sk-${"a".repeat(24)}`;

it("names a file tool's path and a shell's or terminal's typed command", () => {
	assert.deepEqual(targetOf("edit", { path: "a.ts", edits: [] }), { path: "a.ts" });
	// PowerShell's backslashes separate a path's parts.
	const powershell = targetOf("powershell", { command: `Get-Content C:\\Users\\me\\.aws\\${"credentials"}` });
	assert.equal(blockReason(powershell!), `Sensitive path in command (.aws/${"credentials"})`);
	// A terminal may run a POSIX shell or PowerShell.
	const opened = targetOf("pi__terminals__tools__open", { command: `type C:\\Users\\me\\.aws\\${"credentials"}` });
	assert.equal(blockReason(opened!), `Sensitive path in command (.aws/${"credentials"})`);
	const escaped = targetOf("pi__terminals__tools__open", { command: `cat ~/.ne\\trc` });
	assert.equal(blockReason(escaped!), `Sensitive path in command (${NETRC})`);
	// A path split across elements still shows; key names only add text.
	const sent = targetOf("pi__terminals__tools__send", { window: 1, keys: ["cat ~/.ne", "trc", "Enter"] });
	assert.equal(blockReason(sent!), `Sensitive path in command (${NETRC})`);
	assert.deepEqual(targetOf("read", { path: `file:///Users/me/%2E${NETRC.slice(1)}` }), {
		path: `/Users/me/${NETRC}`,
	});
	assert.deepEqual(targetOf("read", { path: "file:///app/config.json#top" }), { path: "/app/config.json" });
	// A Windows share's, as a Windows machine opens it.
	assert.deepEqual(targetOf("read", { path: "file://server/share/config.yaml#top" }), {
		path: "//server/share/config.yaml",
	});
	assert.equal(targetOf("read", { path: 1 }), undefined);
	assert.equal(targetOf("mcp__files__read", { path: `~/${NETRC}` }), undefined);
});

it("scrubs text, structured output and diagnostics, keeps images, and adds the notice first", () => {
	const image = { type: "image" as const, data: `AIza${"x".repeat(35)}`, mimeType: "image/png" };
	const result = redacted(
		"bash",
		{ command: "env" },
		{
			output: [{ type: "text", text: `API_TOKEN=${TOKEN}` }, image],
			structuredOutput: { output: `API_TOKEN=${TOKEN}`, exitCode: 0, image: { ...image, _meta: { key: TOKEN } } },
			diagnostics: [{ severity: "error", message: `failed with ${TOKEN}` }],
			details: { kept: true },
		},
	);
	assert.deepEqual(result, {
		output: [{ type: "text", text: "API_TOKEN=[REDACTED]" }, image],
		structuredOutput: {
			output: "API_TOKEN=[REDACTED]",
			exitCode: 0,
			image: { ...image, _meta: { key: "[REDACTED]" } },
		},
		diagnostics: [
			{ severity: "warn", code: "secret_redacted", message: REDACTION_MESSAGE },
			{ severity: "error", message: "failed with [REDACTED]" },
		],
		details: { kept: true },
	});
});

it("keeps each field the same object while nothing in it changed, and scrubs keys", () => {
	const output = [{ type: "text" as const, text: "clean" }];
	const result = redacted("bash", {}, { output, structuredOutput: { [TOKEN]: 1 }, diagnostics: [] });
	assert.equal(result!.output, output);
	assert.deepEqual(result!.structuredOutput, { "[REDACTED]": 1 });
});

it("adds the notice to a script's result that passes on a nested call's redaction", () => {
	const passed = redacted("codemode", { code: "" }, { output: [{ type: "text", text: "token=[REDACTED]" }] });
	assert.deepEqual(passed!.diagnostics, [{ severity: "warn", code: "secret_redacted", message: REDACTION_MESSAGE }]);
	assert.equal(redacted("bash", {}, { output: [{ type: "text", text: "token=[REDACTED]" }] }), undefined);
});

it("leaves a clean result alone, and a source read's declarations", () => {
	assert.equal(
		redacted("bash", {}, { output: [{ type: "text", text: "ok" }], structuredOutput: [1, null] }),
		undefined,
	);
	const source = 'const API_KEY = "local-value";';
	assert.equal(redacted("read", { path: "main.ts" }, { output: [{ type: "text", text: source }] }), undefined);
	assert.notEqual(
		redacted("read", { path: ".env" }, { output: [{ type: "text", text: "API_KEY=local-value" }] }),
		undefined,
	);
	const field = { output: [{ type: "text" as const, text: "password: example-value" }] };
	assert.notEqual(redacted("read", { path: "file:///app/config.yaml#top" }, field), undefined);
	// A Windows machine's config file is one too.
	const windows = { path: "C:\\app\\.env" };
	assert.notEqual(redacted("read", windows, { output: [{ type: "text", text: "API_KEY=local-value" }] }), undefined);
});
