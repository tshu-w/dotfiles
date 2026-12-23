// The guard as one Durable extension of tool hooks, for every conversation of every session: `beforeTool` blocks a call
// naming a credential path (a file tool's path, a shell command, a terminal's typed text); `afterTool` redacts secrets
// from every result before it is committed, the model's calls' and code mode's nested calls' alike (MCP tools
// included), so neither the model nor a script reads them.

import { fileURLToPath } from "node:url";
import { agentTool } from "@earendil-works/pi-roam/v1";
import { TerminalToolsKind } from "@earendil-works/pi-roam/v1/terminals";
import {
	CODEMODE_TOOL_NAME,
	defineExtension,
	hook,
	type JsonObject,
	type ToolDiagnostic,
	type ToolExecutionResult,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import { blockReason, REDACTION_MESSAGE, scrubJson, scrubOptions, type Target } from "../core/guard.ts";
import { guardPlugin } from "./plugin.ts";

/** The terminal tools that type into a shell: `open`'s command, `send`'s keys. */
const OPEN_TERMINAL = agentTool(TerminalToolsKind.name, "open");
const SEND_TERMINAL = agentTool(TerminalToolsKind.name, "send");

/**
 * Before the result's own diagnostics: the transcript reads how a call ended (interrupted, cancelled) from its last one.
 * Diagnostics follow the output, so a cut output keeps it.
 */
const REDACTED: ToolDiagnostic = { severity: "warn", code: "secret_redacted", message: REDACTION_MESSAGE };

/**
 * A file tool's path as matched: a `file://` URL's path as Durable opens it here or on a Windows machine (else decoded
 * whole), backslashes as separators (a Windows machine's).
 */
function pathOf(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	let path = value;
	if (path.startsWith("file://")) {
		const url = path;
		const parses = [
			() => fileURLToPath(url),
			() => fileURLToPath(url, { windows: true }),
			() => decodeURIComponent(url),
		];
		for (const parse of parses) {
			try {
				path = parse();
				break;
			} catch {}
		}
	}
	return path.replaceAll("\\", "/");
}

/**
 * A terminal's typed text, read both as a POSIX shell's (backslashes escape) and as PowerShell's (backslashes separate
 * paths): a terminal may run either.
 */
const eitherShell = (command: string): Target => ({ command: `${command}\n${command.replaceAll("\\", "/")}` });

/** What a call names that may reach a credential file, by tool. */
export function targetOf(tool: string, args: JsonObject): Target | undefined {
	const text = (value: unknown) => (typeof value === "string" ? value : undefined);
	switch (tool) {
		case "read":
		case "write":
		case "edit": {
			const path = pathOf(args.path);
			return path === undefined ? undefined : { path };
		}
		case "powershell": {
			// A backslash separates its paths: no escape to take out.
			const command = text(args.command);
			return command === undefined ? undefined : { command: command.replaceAll("\\", "/") };
		}
		case "bash": {
			const command = text(args.command);
			return command === undefined ? undefined : { command };
		}
		case OPEN_TERMINAL: {
			const command = text(args.command);
			return command === undefined ? undefined : eitherShell(command);
		}
		case SEND_TERMINAL:
			// Joined without a separator: a path split across elements still matches; key names only add text.
			return Array.isArray(args.keys)
				? eitherShell(args.keys.filter((key) => typeof key === "string").join(""))
				: undefined;
		default:
			return undefined;
	}
}

/** `result` with its text, structured output and diagnostics scrubbed, the notice added; `undefined` when clean. */
export function redacted(tool: string, args: JsonObject, result: ToolExecutionResult): ToolExecutionResult | undefined {
	const { configLike: _, ...options } = scrubOptions(tool, pathOf(args.path));
	// Each field the same object while nothing in it changed: Durable keeps the truncation of an output it gets back.
	const output = scrubJson(result.output, options);
	const diagnostics = scrubJson(result.diagnostics, options);
	const structuredOutput = scrubJson(result.structuredOutput, options);
	if (output === result.output && diagnostics === result.diagnostics && structuredOutput === result.structuredOutput) {
		// A script passing on what a nested call's redaction left: code mode doesn't pass on that call's notice.
		const passed =
			tool === CODEMODE_TOOL_NAME && output?.some((part) => part.type === "text" && part.text.includes("[REDACTED"));
		return passed ? { ...result, diagnostics: [REDACTED, ...(diagnostics ?? [])] } : undefined;
	}
	return {
		...result,
		...(output === undefined ? {} : { output }),
		...(structuredOutput === undefined ? {} : { structuredOutput }),
		diagnostics: [REDACTED, ...(diagnostics ?? [])],
	};
}

/** The guard's extension, installed in every conversation (`HarnessPlugins`). */
export const secretGuard = defineExtension({
	name: guardPlugin.id("secret-guard"),
	hooks: [
		hook(ToolTask, {
			beforeTool: (call) => {
				const target = targetOf(call.name, call.arguments);
				const block = target && blockReason(target);
				return block === undefined ? undefined : { block };
			},
			afterTool: (call, result) => redacted(call.name, call.arguments, result),
		}),
	],
});
