#!/usr/bin/env node
// One real history import through a bridge, with synthetic data: the history below is imported into a new native
// session (agy's or Claude Code's), the model answers one question about it, and every native session the run made is
// removed again. Usage: node real-import.mjs antigravity|claude [plugins dir]. Prints one JSON line: the answer, what
// was removed, and what remains (agy keeps log lines naming its sessions; they are left alone).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [bridgeName, pluginsArg] = process.argv.slice(2);
if (bridgeName !== "antigravity" && bridgeName !== "claude") {
	console.error("usage: real-import.mjs antigravity|claude [plugins dir]");
	process.exit(2);
}
const plugin = resolve(pluginsArg ?? join(import.meta.dirname, "../../../../config/pi/plugins"), `${bridgeName}-bridge`);
const load = (file) => import(pathToFileURL(join(plugin, file)).href);
// A package as the plugin resolves it.
const dependency = (name, entry = ".") => {
	const pkg = join(plugin, "node_modules", name);
	return import(pathToFileURL(join(pkg, JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).exports[entry].import)).href);
};
const { normalizeContext } = await dependency("@earendil-works/pi-ai");
const { getModels } = await dependency("@earendil-works/pi-ai", "./compat");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "verify-bridge-import-")));
const tools = [{ name: "echo", description: "Echoes text.", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }];
const call = (id, text, extra = {}) => ({ type: "toolCall", id, name: "echo", arguments: { text }, ...extra });
const reply = (content, stopReason) => ({ role: "assistant", content, stopReason, api: "x", provider: "x", model: "x", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 0 });
const result = (id, content) => ({ role: "toolResult", toolCallId: id, toolName: "echo", content, isError: false, timestamp: 0 });
// The shapes an import changes most: an answer cut off, an empty message, text around a call, a namespaced call, an
// empty result, a call whose arguments were not JSON, a call cut off, a call left without a result.
const messages = [
	{ role: "user", content: "Say hello, then echo alpha, beta and gamma.", timestamp: 0 },
	reply([{ type: "text", text: "Hello" }], "length"),
	{ role: "user", content: [], timestamp: 0 },
	reply([{ type: "text", text: "Echoing alpha" }, call("a", "alpha"), { type: "text", text: "and beta." }, call("b", "beta", { namespace: "tools" })], "toolUse"),
	result("a", [{ type: "text", text: "alpha" }]),
	result("b", []),
	reply([call("d", "", { arguments: {}, argumentsError: "Arguments were not JSON: {text: delta" })], "toolUse"),
	{ ...result("d", [{ type: "text", text: "Validation failed for tool \"echo\": text is required" }]), isError: true },
	reply([call("e", "epsilon")], "length"),
	{ ...result("e", [{ type: "text", text: 'Tool call "echo" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.' }]), isError: true },
	reply([call("c", "gamma")], "toolUse"),
	{ role: "user", content: "Without calling any tool: list every echo call in order, including any without arguments, and what each returned. One short line each.", timestamp: 0 },
];
const context = normalizeContext({ systemPrompt: "Answer briefly.", tools, messages });

const removed = [], remaining = [];
let answer;
try {
	if (bridgeName === "antigravity") {
		const { createAntigravityBridge } = await load("core/bridge.ts");
		const { createAcpConnection } = await load("core/transport.ts");
		const { antigravityModel } = await load("core/models.ts");
		const geminiHome = realpathSync(process.env.GEMINI_HOME || join(homedir(), ".gemini"));
		const conversations = join(geminiHome, "antigravity-cli/conversations");
		// The conversations there before the run, by name only: a session agy reports that is one of them is not the run's.
		const before = new Set(existsSync(conversations) ? readdirSync(conversations).map((n) => n.toLowerCase().replace(/\.db.*$/, "")) : []);
		const sessions = new Set();
		const connect = async (...args) => {
			const c = await createAcpConnection(...args);
			const request = c.request.bind(c);
			c.request = async (method, params, options) => {
				const r = await request(method, params, options);
				// Only a session agy made for this run; a resumed one is one of these.
				if (method === "session/new" && UUID.test(r?.sessionId ?? "") && !before.has(r.sessionId.toLowerCase())) sessions.add(r.sessionId);
				return r;
			};
			return c;
		};
		const bridge = createAntigravityBridge({ cwd: () => cwd, piSessionId: () => "00000000-0000-4000-8000-00000000b001", connect });
		const model = { ...antigravityModel(getModels("google").find((m) => m.id === "gemini-4-hydrogen")), api: "antigravity", provider: "antigravity", baseUrl: "x" };
		try {
			answer = await bridge.streamSimple(model, context, { reasoning: "low", env: { GEMINI_HOME: geminiHome } }).result();
		} finally {
			await bridge.reset();
			const agy = (...args) => execFileSync(process.env.AGY_ACP_BIN || "agy", ["conversations", "clean", ...args], { env: { ...process.env, GEMINI_HOME: geminiHome }, encoding: "utf8", stdio: "pipe" });
			for (const id of sessions) {
				const brain = join(geminiHome, "antigravity-cli/brain", id);
				let gone = false;
				try {
					agy("--dry-run", id);
					agy("--yes", id);
					rmSync(brain, { recursive: true, force: true });
				} catch {}
				// Gone when agy no longer finds it; any other answer is not proof.
				try { agy("--dry-run", id); } catch (e) { gone = `${e.stderr}${e.stdout}`.includes(`conversation "${id}" not found`); }
				(gone && !existsSync(brain) ? removed : remaining).push(`agy conversation ${id}`);
			}
			remaining.push("agy log lines naming these sessions (antigravity-cli/log)");
		}
	} else {
		const { createClaudeBridge } = await load("core/bridge.ts");
		const model = { ...getModels("anthropic").find((m) => m.id === "claude-haiku-4-5"), provider: "claude-code", api: "claude-code" };
		const bridge = createClaudeBridge({ cwd: () => cwd, sessionId: () => "verify-bridge-import", save() {}, clear() {}, forkSources: () => [] });
		const { getProjectDir } = await dependency("cc-session-io");
		const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), project = getProjectDir(cwd, process.env.CLAUDE_CONFIG_DIR);
		// The folder Claude Code keeps this run's sessions in is new, so all in it is the run's.
		if (existsSync(project)) throw new Error(`${project} exists already`);
		try {
			answer = await bridge.streamSimple(model, context, { sessionId: "verify-bridge-import" }).result();
		} finally {
			await bridge.reset();
			// The run's sessions and their files elsewhere in Claude Code's folder; swept three times over 6 s, as Claude Code
			// may still be writing while it exits (the bridge closes it up to 2 s after its reset).
			// A folder that cannot be read is not known to be clean.
			const ids = new Set(), unread = new Set(), names = (dir) => {
				try { unread.delete(dir); return readdirSync(dir); } catch (e) { if (e.code !== "ENOENT") unread.add(dir); return []; }
			};
			const leftovers = () => [...ids].flatMap((id) => ["session-env", "file-history", "todos"].flatMap((dir) => names(join(config, dir)).filter((name) => name.startsWith(id)).map((name) => join(config, dir, name))));
			for (let sweep = 0; sweep < 3; sweep++) {
				if (sweep) await new Promise((done) => setTimeout(done, 3000));
				for (const f of names(project)) if (f.endsWith(".jsonl") && UUID.test(f.slice(0, -6))) ids.add(f.slice(0, -6));
				for (const path of [project, ...leftovers()]) try { rmSync(path, { recursive: true, force: true }); } catch {}
			}
			if (ids.size || existsSync(project) || unread.size) (existsSync(project) || leftovers().length || unread.size ? remaining : removed).push(`Claude Code project folder of ${cwd} (sessions ${[...ids].join(", ") || "none"})`);
		}
	}
} finally {
	rmSync(cwd, { recursive: true, force: true });
}
const text = answer?.content.filter((b) => b.type === "text").map((b) => b.text).join("") ?? "";
console.log(JSON.stringify({ bridge: bridgeName, stopReason: answer?.stopReason, error: answer?.errorMessage, answer: text, removed, remaining }));
process.exit(answer?.stopReason === "stop" && remaining.every((r) => r.startsWith("agy log lines")) ? 0 : 1);
