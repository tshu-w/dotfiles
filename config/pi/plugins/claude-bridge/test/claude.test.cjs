const assert = require("node:assert/strict");
const { test, before } = require("node:test");
const { createHash } = require("node:crypto");
const { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, relative } = require("node:path");
const { pathToFileURL } = require("node:url");
// Keep the once-per-process orphan cleanup away from the real state directory.
globalThis[Symbol.for("pi-custom:claude-orphans-removed")] = true;

const { PI_PACKAGE, createPiJiti } = require("./pi-loader.cjs");
const CUSTOM = join(__dirname, "..");
const directory = mkdtempSync(join(tmpdir(), "pi-claude-test-"));
process.env.CLAUDE_CONFIG_DIR = join(directory, "claude");
process.env.XDG_STATE_HOME = join(directory, "state");
const jiti = createPiJiti(__filename);
let createClaudeBridge, ai, sessions, Client, InMemoryTransport, model, buildSystemPromptState, loader, core;
const user = (content) => ({ role: "user", content, timestamp: Date.now() });
const tool = { name: "echo", description: "Echo input", parameters: {
  type: "object", properties: { value: { anyOf: [{ type: "string" }, { type: "object", additionalProperties: { type: "number" } }] } }, required: ["value"],
} };
const result = (id, text) => ({ role: "toolResult", toolCallId: id, toolName: "echo", content: [{ type: "text", text }], isError: false, timestamp: Date.now() });
const aborted = (id) => ({ ...result(id, "Operation aborted"), isError: true });
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await tick(); }
  throw new Error("Expected asynchronous state was not reached");
}
const streamOn = (bridge, messages, options = {}, tools = [tool], selectedModel = model) => bridge.streamSimple(
  selectedModel, ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools, messages }), { sessionId: "pi-main", ...options });
const appendToolResults = (sessionId, uuid, items) => appendFileSync(sessions.getSessionPath(sessionId, directory),
  JSON.stringify({ type: "user", uuid, message: { role: "user", content: items.map(([tool_use_id, content]) => ({ type: "tool_result", tool_use_id, content })) } }) + "\n");
function createSecondaryBridge(t, query, overrides = {}) {
  const bridge = createClaudeBridge({ cwd: () => directory, sessionId: () => "pi-main", save() {}, clear() {}, forkSources: () => [], query, ...overrides });
  t.after(() => bridge.reset());
  return bridge;
}

before(async () => {
  ({ createClaudeBridge } = await jiti.import(join(CUSTOM, "core/bridge.ts")));
  ai = await jiti.import("@earendil-works/pi-ai");
  sessions = await import("cc-session-io");
  ({ Client } = await import("@modelcontextprotocol/sdk/client/index.js"));
  ({ InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js"));
  ({ buildSystemPromptState } = await import(pathToFileURL(join(PI_PACKAGE, "dist/core/system-prompt.js"))));
  loader = await import(pathToFileURL(join(PI_PACKAGE, "dist/core/extensions/loader.js")));
  core = await import(pathToFileURL(join(PI_PACKAGE, "dist/index.js")));
  model = { ...ai.getModel("anthropic", "claude-haiku-4-5"), provider: "claude-code", api: "claude-code" };
});

function harness(t, accountInfo = async () => ({ apiProvider: "firstParty", subscriptionType: "max" })) {
  const calls = [], saved = [], traces = [];
  let initless = false;
  const query = ({ prompt, options }) => {
    const queue = [];
    let wake, failure, closed = false;
    const session = sessions.createSession({ projectPath: directory, ...options.forkSession && options.sessionId ? { sessionId: options.sessionId } : {} });
    session.addUserMessage("fixture");
    const uuid = session.addAssistantMessage([{ type: "text", text: "fixture" }]);
    session.save();
    const call = {
      options, accountInfo, prompts: [], sessionId: options.forkSession ? session.sessionId : options.resume ?? session.sessionId, uuid,
      get closed() { return closed; },
      emit(message) { queue.push(message); wake?.(); wake = undefined; },
      event(event) { this.emit({ type: "stream_event", parent_tool_use_id: null, event }); },
      close() { closed = true; wake?.(); wake = undefined; },
      async return() { this.close(); return { done: true, value: undefined }; },
      fail(error) { failure = error; wake?.(); wake = undefined; },
      async interrupt() {},
      async *[Symbol.asyncIterator]() {
        while (!closed) {
          if (!queue.length && !failure) await new Promise((resolve) => { wake = resolve; });
          while (queue.length && !closed) yield queue.shift();
          if (failure) throw failure;
        }
      },
      begin() { this.event({ type: "message_start", message: { id: "msg-test", model: model.id, usage: { input_tokens: 7, cache_read_input_tokens: 2000, cache_creation_input_tokens: 40 } } }); },
      text(text) {
        this.begin();
        this.event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        this.event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
        // Claude Code records each block it keeps before the block's stop, with the API message's id.
        this.emit({ type: "assistant", uuid: this.uuid, message: { id: "msg-test", content: [{ type: "text", text }] } });
        this.event({ type: "content_block_stop", index: 0 });
        this.event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } });
        this.event({ type: "message_stop" });
      },
      // Claude Code's record of the tool uses, which makes the tool gap a resume point.
      record(ids, uuid = "uuid-tools") { this.emit({ type: "assistant", uuid, message: { content: ids.map((id) => ({ type: "tool_use", id })) } }); },
      tools(specs = ["call-a", "call-b"], outputTokens = 20, uuid = "uuid-tools") {
        this.begin();
        for (const [index, spec] of specs.entries()) {
          const { id, name = "mcp__pi__echo", input = {}, partialJson = JSON.stringify({ value: id }), recorded = true } = typeof spec === "string" ? { id: spec } : spec;
          this.event({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input } });
          if (partialJson !== null) this.event({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: partialJson } });
          if (recorded) {
            let kept = input; try { kept = partialJson === null ? input : JSON.parse(partialJson); } catch {}
            this.emit({ type: "assistant", uuid, message: { id: "msg-test", content: [{ type: "tool_use", id, name, input: kept }] } });
          }
          this.event({ type: "content_block_stop", index });
        }
        this.event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: outputTokens } });
        this.event({ type: "message_stop" });
      },
      finish() {
        this.emit({ type: "assistant", uuid: this.uuid });
        this.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
      },
      async client() {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "test", version: "1" });
        await this.options.mcpServers.pi.instance.connect(serverSide);
        await client.connect(clientSide);
        t.after(() => client.close());
        return client;
      },
    };
    calls.push(call);
    if (!initless) call.emit({ type: "system", subtype: "init", session_id: call.sessionId });
    void (async () => { try { for await (const message of prompt) call.prompts.push(message); } catch {} })();
    return call;
  };
  const bridge = createClaudeBridge({ cwd: () => directory, sessionId: () => "pi-main", save: (state) => saved.push(state), clear() { saved.cleared = saved.length; }, forkSources: () => [], query, trace: (message) => traces.push(message) });
  t.after(() => bridge.reset());
  const stream = (messages, options = {}, tools = [tool]) => streamOn(bridge, messages, options, tools);
  const start = async (messages, options = {}, tools = [tool]) => {
    const index = calls.length, active = stream(messages, options, tools);
    await until(() => calls.length === index + 1);
    return { stream: active, call: calls[index] };
  };
  const turn = async (messages, text = "done", options = {}, tools = [tool]) => {
    const { stream: active, call } = await start(messages, options, tools);
    call.text(text); call.finish();
    return active.result();
  };
  return { bridge, calls, saved, traces, stream, start, turn, query, initless: (value = true) => { initless = value; } };
}

// The bridge's trace of each Claude Code message and block, beside its own decisions.
const SDK_TRACE = /^(stream|record|user|block|system|result|rate_limit_event) /;
const callTool = (client, id) => client.callTool({ name: "echo", arguments: { value: id }, _meta: { "claudecode/toolUseId": id } });

test("subscription requests strip API keys and fix the entrypoint without changing the parent environment", async (t) => {
  const h = harness(t), original = process.env.ANTHROPIC_API_KEY;
  const originalEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;
  process.env.ANTHROPIC_API_KEY = "parent-key";
  process.env.CLAUDE_CODE_ENTRYPOINT = "parent-entrypoint";
  t.after(() => {
    if (original === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = original;
    if (originalEntrypoint === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT; else process.env.CLAUDE_CODE_ENTRYPOINT = originalEntrypoint;
  });
  const stream = h.stream([user("hello")], { env: {
    ANTHROPIC_API_KEY: "request-key", CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CLAUDE_CODE_ENTRYPOINT: "request-entrypoint",
    HTTPS_PROXY: "http://127.0.0.1:7890", CLAUDE_CODE_USE_BEDROCK: "false",
    CLAUDE_CODE_RETRY_WATCHDOG: "1", CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS: "600000", CLAUDE_CODE_EXTRA_BODY: "{}",
  } });
  await until(() => h.calls.length === 1);
  const env = h.calls[0].options.env;
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(process.env.ANTHROPIC_API_KEY, "parent-key");
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, "cli");
  assert.equal(process.env.CLAUDE_CODE_ENTRYPOINT, "parent-entrypoint");
  assert.equal(env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR);
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.deepEqual([env.CLAUDE_CODE_SILENT_TURN_REMINDER, env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, env.CLAUDE_CODE_ELEGANT_MEADOW, env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH], ["0", "off", "0", "16384"]);
  assert.deepEqual([env.CLAUDE_CODE_RETRY_WATCHDOG, env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS, env.CLAUDE_CODE_EXTRA_BODY], [undefined, undefined, undefined]);
  h.calls[0].text("hello"); h.calls[0].finish();
  assert.equal((await stream.result()).stopReason, "stop");
});

test("subscription requests reject auth and backend overrides before launching the SDK", { timeout: 1000 }, async (t) => {
  const h = harness(t);
  for (const env of [
    { ANTHROPIC_AUTH_TOKEN: "secret-value" },
    { CLAUDE_CODE_USE_BEDROCK: "1" },
    { ANTHROPIC_CUSTOM_HEADERS: "X-Test: allowed\nAuthorization: Bearer secret-value" },
  ]) {
    const answer = await h.stream([user("blocked")], { env }).result();
    assert.match(answer.errorMessage, /Claude Code billing/);
    assert.doesNotMatch(answer.errorMessage, /secret-value/);
    assert.equal(ai.isRetryableAssistantError(answer), false);
  }
  const answer = await h.stream([user("blocked")], { headers: { "x-api-key": "secret-value" } }).result();
  assert.match(answer.errorMessage, /Claude Code billing/);
  assert.equal(h.calls.length, 0);
});

test("a working directory that does not exist or is not accessible fails before launching the SDK", { timeout: 3000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-claude-cwd-")), file = join(root, "file"), locked = join(root, "locked");
  writeFileSync(file, "");
  mkdirSync(locked, { mode: 0o600 });
  t.after(() => chmodSync(locked, 0o700));
  for (const [cwd, message] of [[join(root, "missing"), "does not exist"], [file, "does not exist"], [join(file, "below"), "does not exist"], ...(process.getuid?.() === 0 ? [] : [[locked, "is not accessible"], [join(locked, "child"), "is not accessible"]])]) {
    let launched = false;
    const bridge = createSecondaryBridge(t, () => { launched = true; throw new Error("launched"); }, { cwd: () => cwd });
    const answer = await streamOn(bridge, [user("hi")]).result();
    assert.equal(answer.errorMessage, `Working directory ${message}: ${cwd}\nCannot start Claude Code.`);
    assert.equal(launched, false);
  }
});

test("account verification precedes prompts and refuses non-subscription logins", { timeout: 3000 }, async (t) => {
  for (const account of [
    {}, { apiProvider: "gateway", subscriptionType: "max" },
    { apiProvider: "firstParty", subscriptionType: "max", apiKeySource: "apiKeyHelper" },
  ]) {
    const h = harness(t, async () => account);
    const stream = h.stream([user("must not send")]);
    await until(() => h.calls.length === 1);
    await tick();
    assert.equal(h.calls[0].prompts.length, 0);
    const answer = await stream.result();
    assert.match(answer.errorMessage, /subscription login/);
    assert.equal(ai.isRetryableAssistantError(answer), false);
    await until(() => h.calls[0].closed);
  }
  let resolve;
  const h = harness(t, () => new Promise((done) => { resolve = done; }));
  const controller = new AbortController();
  const stream = h.stream([user("cancel before login check")], { signal: controller.signal });
  await until(() => h.calls.length === 1);
  controller.abort();
  assert.equal((await stream.result()).stopReason, "aborted");
  await until(() => h.calls[0].closed);
  resolve({ apiProvider: "firstParty", subscriptionType: "max" });
  await tick();
  assert.equal(h.calls[0].prompts.length, 0);
});

test("streams text, usage and payload edits; resumes and restores unchanged history", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("hello")];
  const first = h.stream(history, { onPayload: (p) => ({ ...p, systemPrompt: "Modified by Pi" }) });
  await until(() => h.calls.length === 1);
  assert.equal(h.calls[0].options.systemPrompt, "Modified by Pi");
  assert.deepEqual(h.calls[0].options.thinking, { type: "disabled" });
  h.calls[0].text("hello back"); h.calls[0].finish();
  const answer = await first.result();
  assert.equal(answer.stopReason, "stop");
  assert.deepEqual(answer.content, [{ type: "text", text: "hello back" }]);
  assert.equal(answer.usage.totalTokens, 2059);
  assert.ok(answer.usage.cost.total > 0);
  assert.equal(answer.responseId, "msg-test");
  await until(() => h.calls[0].closed);
  assert.equal(h.saved.length, 1);
  const events = []; for await (const event of first) events.push(event.type);
  assert.deepEqual(events, ["start", "text_start", "text_delta", "text_end", "done"]);
  h.bridge.reset(); h.bridge.restore(h.saved[0]);
  const second = h.stream([...history, answer, user("again")]);
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  assert.equal(h.calls[1].options.resume, h.saved[0].sessionId);
  assert.equal(h.calls[1].options.resumeSessionAt, h.saved[0].lastUuid);
  assert.deepEqual(h.calls[1].prompts[0].message.content, [{ type: "text", text: "again" }]);
  h.calls[1].text("again back"); h.calls[1].finish();
  assert.equal((await second.result()).stopReason, "stop");
});

test("mid-conversation system patches resume as user text without changing the prompt", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("hello")];
  const patched = { ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: true } };
  const stream = (messages) => streamOn(h.bridge, messages, {}, [tool], patched);
  const first = stream(history);
  await until(() => h.calls.length === 1);
  h.calls[0].text("hello back"); h.calls[0].finish();
  const answer = await first.result();
  const patch = { role: "system", content: "", sections: { memory: "New memory" }, timestamp: Date.now() };
  const second = stream([...history, answer, patch, user("again")]);
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  assert.equal(h.calls[1].options.resume, h.saved[0].sessionId);
  assert.deepEqual(h.calls[1].options.systemPrompt, h.calls[0].options.systemPrompt);
  assert.deepEqual(h.calls[1].prompts[0].message.content, [
    { type: "text", text: "<system-reminder>\nUpdated system prompt section \"memory\":\n\nNew memory\n</system-reminder>" },
    { type: "text", text: "again" },
  ]);
  h.calls[1].text("again back"); h.calls[1].finish();
  assert.equal((await second.result()).stopReason, "stop");
});

test("Claude preset retains current Pi constraints and routes their tool references through MCP", { timeout: 10000 }, async (t) => {
  const state = buildSystemPromptState({
    cwd: directory, selectedTools: ["read", "echo"],
    toolSnippets: { read: "Read files", echo: "Echo input" },
    toolGuidelines: { read: ["Use the read tool to inspect fixtures."], echo: ["Use echo to inspect input.", "Use `echo` before echo(value)."] },
    promptGuidelines: ["Keep read-only paths and echo.txt unchanged."],
    appendSystemPrompt: "Require confirmation before publishing.",
    contextFiles: [{ path: "/project/AGENTS.md", content: "Never upload customer data." }],
    skills: [{ name: "audit", description: "Audit changes", filePath: "/skills/audit/SKILL.md", baseDir: "/skills/audit", source: "user", disableModelInvocation: false }],
    sections: { "custom-policy": "Obsolete policy.", obsolete: "REMOVE_ME" },
  });
  const read = { name: "read", description: "Read files", parameters: { type: "object", properties: { path: { type: "string" } } } };
  const messages = [
    { role: "system", ...state, toolsAdded: [tool, read], timestamp: 0 },
    { role: "system", content: "An extension added this later.", sections: {
      "custom-policy": "<custom-policy>Updated policy.</custom-policy>", obsolete: null,
      ssh: "<ssh>Tools execute on the remote host.</ssh>",
    }, timestamp: 1 },
    user("check"),
  ];
  const before = structuredClone(messages), h = harness(t);
  const stream = h.bridge.streamSimple(model, { messages }, { sessionId: "pi-main" });
  await until(() => h.calls.length === 1);
  const q = h.calls[0], prompt = q.options.systemPrompt;
  assert.equal(prompt.preset, "claude_code");
  assert.equal(prompt.append.split("\n\n")[0], "Use only the Pi tools exposed through MCP. Short tool names in the following instructions refer to their mcp__pi__<name> counterparts.");
  assert.ok(!prompt.append.includes(state.sections.preamble));
  assert.ok(!prompt.append.includes(state.sections.docs));
  for (const text of [state.sections.addendum, state.sections.project_context, state.sections.cwd,
    "<custom-policy>Updated policy.</custom-policy>", "An extension added this later.", "<ssh>Tools execute on the remote host.</ssh>", "/skills/audit/SKILL.md"]) {
    assert.ok(prompt.append.includes(text), text);
  }
  assert.doesNotMatch(prompt.append, /Obsolete policy|REMOVE_ME/);
  assert.match(prompt.append, /- mcp__pi__echo: Echo input/);
  assert.match(prompt.append, /Use mcp__pi__echo to inspect input/);
  assert.match(prompt.append, /`mcp__pi__echo` before mcp__pi__echo\(value\)/);
  assert.match(prompt.append, /Use the mcp__pi__read tool to inspect fixtures/);
  assert.match(prompt.append, /Keep read-only paths and echo\.txt unchanged/);
  const client = await q.client();
  for (const { name } of (await client.listTools()).tools) assert.ok(prompt.append.includes(`mcp__pi__${name}`));
  assert.deepEqual(messages, before);
  q.text("checked"); q.finish();
  assert.equal((await stream.result()).stopReason, "stop");
});

test("old Pi install paths do not leak the default docs into Claude", { timeout: 10000 }, async (t) => {
  const native = buildSystemPromptState({ cwd: directory });
  const staleDocs = native.sections.docs.replace(
    /^(- (?:Main documentation|Additional docs|Examples): )\S+?(?=\/@earendil-works\/pi-coding-agent\/)/gm,
    "$1/previous-pi-install",
  );
  assert.notEqual(staleDocs, native.sections.docs);
  const h = harness(t);
  for (const [i, docs] of [staleDocs, staleDocs.replace("</docs>", "Extra user instructions.\n</docs>")].entries()) {
    const stream = h.bridge.streamSimple(model, { messages: [
      { role: "system", ...native, sections: { ...native.sections, docs }, toolsAdded: [tool], timestamp: 0 }, user("check"),
    ] }, { sessionId: "pi-main" });
    await until(() => h.calls.length === i + 1);
    const prompt = h.calls[i].options.systemPrompt;
    assert.equal(prompt.preset, "claude_code");
    assert.equal(prompt.append.includes(docs), i === 1);
    h.calls[i].text("done"); h.calls[i].finish();
    assert.equal((await stream.result()).stopReason, "stop");
  }
});

// Default Pi sections from a session saved by an older Pi; Anthropic bills prompts carrying this docs guide as a third-party app.
const OLD_PREAMBLE = "You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.";
const OLD_DOCS = "<docs>\nPi documentation (read only when the user asks about pi itself, its SDK, extensions, themes, skills, or TUI):\n- Main documentation: /previous-pi-install/@earendil-works/pi-coding-agent/README.md\n- Additional docs: /previous-pi-install/@earendil-works/pi-coding-agent/docs\n- Examples: /previous-pi-install/@earendil-works/pi-coding-agent/examples (extensions, custom tools, SDK)\n- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory\n- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), pi packages (docs/packages.md), environment variables (docs/environment-variables.md), MCP servers (docs/mcp.md), codemode scripts and non-LLM models such as classifiers and image models (docs/codemode.md)\n- When working on pi topics, read the docs and examples, and follow .md cross-references before implementing\n- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)\n</docs>";

test("default Pi docs and identity from older Pi versions never reach Claude", { timeout: 10000 }, async (t) => {
  const native = buildSystemPromptState({ cwd: directory });
  const h = harness(t), history = [
    { role: "system", ...native, sections: { ...native.sections, preamble: OLD_PREAMBLE, docs: OLD_DOCS }, toolsAdded: [tool], timestamp: 0 },
    user("hello"),
  ];
  const patched = { ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: true } };
  const stream = (messages) => h.bridge.streamSimple(patched, { messages }, { sessionId: "pi-main" });
  const first = stream(history);
  await until(() => h.calls.length === 1);
  const prompt = h.calls[0].options.systemPrompt.append;
  assert.ok(!prompt.includes("docs/custom-provider.md") && !prompt.includes("inside pi"));
  assert.ok(prompt.includes(native.sections.rules));
  h.calls[0].text("hello back"); h.calls[0].finish();
  const answer = await first.result();
  const patch = { role: "system", content: "", sections: { preamble: native.sections.preamble, docs: null, memory: "New memory" }, timestamp: 0 };
  const second = stream([...history, answer, patch, user("again")]);
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  const sent = JSON.stringify(h.calls[1].prompts[0].message.content);
  assert.ok(sent.includes("New memory") && !sent.includes("docs/custom-provider.md") && !sent.includes("inside pi") && !sent.includes("Removed system prompt section"));
  h.calls[1].text("again back"); h.calls[1].finish();
  assert.equal((await second.result()).stopReason, "stop");
});

test("custom sections survive projection and full prompt overrides remain exact", { timeout: 10000 }, async (t) => {
  const native = buildSystemPromptState({ cwd: directory });
  const state = buildSystemPromptState({
    cwd: directory, customPrompt: "User-defined identity. Use echo for approvals.",
    appendSystemPrompt: "Keep the customer's exact wording.",
    sections: { docs: "Consult /project/manual.md before changing the API.", "other-extension": "Preserve this new extension." },
  });
  const withDocsAddition = { ...native, sections: {
    ...native.sections, docs: native.sections.docs.replace("</docs>", "Extra user instructions.\n</docs>"),
  } };
  const forced = buildSystemPromptState({ cwd: directory, forceSystemPrompt: "<docs>Use echo exactly as written.</docs>" });
  const explicitDefault = buildSystemPromptState({ cwd: directory, customPrompt: native.sections.preamble });
  const extendedDefault = buildSystemPromptState({ cwd: directory, customPrompt: `${native.sections.preamble}\nKeep the customer's tone.` });
  const appendedDefault = buildSystemPromptState({ cwd: directory, customPrompt: `${native.sections.preamble} Always answer in Chinese.` });
  const cases = [
    { state, retained: Object.values(state.sections) },
    // Pi's default identity is dropped on its own, also beside a custom docs section.
    { state: explicitDefault, retained: [], stripped: [native.sections.preamble] },
    { state: withDocsAddition, retained: [withDocsAddition.sections.docs], stripped: [native.sections.preamble] },
    { state: extendedDefault, retained: [extendedDefault.sections.preamble] },
    { state: appendedDefault, retained: [appendedDefault.sections.preamble] },
    { state: forced, exact: forced.content },
    { state: native, hook: (p) => { p.systemPrompt = "Exact payload-hook override."; }, exact: "Exact payload-hook override." },
  ];
  const h = harness(t);
  for (const [i, fixture] of cases.entries()) {
    const stream = h.bridge.streamSimple(model, { messages: [
      { role: "system", ...fixture.state, toolsAdded: [tool], timestamp: 0 }, user("check"),
    ] }, { sessionId: "pi-main", onPayload: fixture.hook });
    await until(() => h.calls.length === i + 1);
    const q = h.calls[i];
    if (fixture.exact !== undefined) assert.equal(q.options.systemPrompt, fixture.exact);
    else {
      assert.equal(q.options.systemPrompt.preset, "claude_code");
      for (const text of fixture.retained) assert.ok(q.options.systemPrompt.append.includes(text), text);
      for (const text of fixture.stripped ?? []) assert.ok(!q.options.systemPrompt.append.includes(text), text);
    }
    q.text("done"); q.finish();
    assert.equal((await stream.result()).stopReason, "stop");
  }
});

test("changed extension constraints restart a paused query with the updated prompt", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const messages = [
    { role: "system", content: "", sections: { policy: "<policy>Read-only.</policy>" }, toolsAdded: [tool], timestamp: 0 },
    user("tool"),
  ];
  const first = h.bridge.streamSimple(model, { messages }, { sessionId: "pi-main" });
  await until(() => h.calls.length === 1);
  h.calls[0].tools(["call-a"]);
  const answer = await first.result();
  const next = h.bridge.streamSimple(model, { messages: [...messages, answer, result("call-a", "done"),
    { role: "system", content: "", sections: { policy: "<policy>Require approval.</policy>" }, timestamp: 1 },
  ] }, { sessionId: "pi-main" });
  await until(() => h.calls.length === 2);
  await until(() => h.calls[0].closed);
  assert.match(h.calls[1].options.systemPrompt.append, /Require approval/);
  assert.doesNotMatch(h.calls[1].options.systemPrompt.append, /Read-only/);
  h.calls[1].text("awaiting approval"); h.calls[1].finish();
  assert.equal((await next.result()).stopReason, "stop");
});

test("Pi executes parallel tools; MCP pairs out of order and steering is written first", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("use tools")];
  const first = h.stream(history);
  await until(() => h.calls.length === 1);
  const q = h.calls[0], client = await q.client();
  assert.deepEqual((await client.listTools()).tools[0].inputSchema, tool.parameters);
  q.tools();
  const answer = await first.result();
  assert.equal(answer.stopReason, "toolUse");
  assert.deepEqual(answer.content.map((b) => b.arguments), [{ value: "call-a" }, { value: "call-b" }]);
  let acknowledgedAtResolution = false;
  const pendingB = callTool(client, "call-b").then((r) => {
    acknowledgedAtResolution = q.prompts.some((m) => m.priority === "next"); return r;
  });
  const image = { type: "image", data: "YQ==", mimeType: "image/png" };
  const resultB = result("call-b", "second"); resultB.content.push(image); resultB.isError = true;
  const second = h.stream([...history, answer, result("call-a", "first"), user("steer now"), resultB]);
  const receivedB = await pendingB;
  assert.equal(acknowledgedAtResolution, true);
  assert.equal(receivedB.isError, true);
  assert.deepEqual(receivedB.content, resultB.content);
  assert.equal((await callTool(client, "call-a")).content[0].text, "first");
  q.emit({ type: "assistant", uuid: "late-tool-echo", message: { content: [{ type: "tool_use", id: "call-a" }] } });
  q.text("finished"); q.finish();
  assert.deepEqual((await second.result()).content, [{ type: "text", text: "finished" }]);
  assert.equal(h.calls.length, 1);
  // The tool gap's resume point, then the answer's.
  assert.equal(h.saved.length, 2);
});

test("an aborted response keeps the resume point and the next turn resumes without it", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("hello")];
  const answer = await h.turn(history, "hello back"), state = h.saved[0], controller = new AbortController();
  const second = h.stream([...history, answer, user("long task")], { signal: controller.signal });
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  h.calls[1].begin();
  controller.abort();
  const aborted = await second.result();
  assert.equal(aborted.stopReason, "aborted");
  const third = h.stream([...history, answer, user("long task"), aborted, user("shorter")]);
  await until(() => h.calls.length === 3 && h.calls[2].prompts.length === 1);
  assert.equal(h.calls[2].options.resume, state.sessionId);
  assert.equal(h.calls[2].options.resumeSessionAt, state.lastUuid);
  assert.deepEqual(h.calls[2].prompts[0].message.content, [{ type: "text", text: "long task" }, { type: "text", text: "shorter" }]);
  h.calls[2].text("done"); h.calls[2].finish();
  assert.equal((await third.result()).stopReason, "stop");
});

test("abort during the tool gap releases MCP and resumes at Claude Code's interrupted result", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("tool")], controller = new AbortController();
  const { stream: first, call: q } = await h.start(history, { signal: controller.signal });
  const client = await q.client();
  q.tools(["call-a"]); q.record(["call-a"]); const answer = await first.result();
  const pending = callTool(client, "call-a");
  // Claude Code answers the tool use itself when its query is closed.
  await until(() => h.saved.length === 1);
  appendToolResults(q.sessionId, "uuid-interrupted", [["call-a", "The tool call was interrupted."]]);
  await tick(); controller.abort();
  assert.equal((await pending).isError, true);
  await until(() => q.closed);
  assert.equal(answer.stopReason, "toolUse");
  await until(() => h.saved.at(-1).answered);
  const retry = h.stream([...history, answer, aborted("call-a"), user("next")]);
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  assert.equal(h.calls[1].options.resume, q.sessionId);
  assert.equal(h.calls[1].options.resumeSessionAt, "uuid-interrupted");
  assert.deepEqual(h.calls[1].prompts[0].message.content, [{ type: "text", text: "next" }]);
  h.calls[1].text("recovered"); h.calls[1].finish();
  assert.equal((await retry.result()).stopReason, "stop");
});

test("a finished tool's result reaches Claude Code before an abort ends the batch", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("tools")], controller = new AbortController();
  const { stream: first, call: q } = await h.start(history, { signal: controller.signal });
  const client = await q.client();
  q.tools(["call-a", "call-b"]); q.record(["call-a", "call-b"]);
  const answer = await first.result();
  await until(() => h.saved.length === 1);
  const [a, b] = [callTool(client, "call-a"), callTool(client, "call-b")];
  // call-a finishes in Pi while call-b still runs; then the user aborts.
  h.bridge.deliver("call-a", [{ type: "text", text: "real output" }], false);
  assert.deepEqual((await a).content, [{ type: "text", text: "real output" }]);
  appendToolResults(q.sessionId, "uuid-interrupted", [["call-a", "real output"], ["call-b", "The tool call was interrupted."]]);
  controller.abort();
  assert.equal((await b).isError, true);
  await until(() => h.saved.at(-1).answered);
  const retry = h.stream([...history, answer, result("call-a", "real output"), aborted("call-b"), user("next")]);
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  assert.equal(h.calls[1].options.resume, q.sessionId);
  assert.equal(h.calls[1].options.resumeSessionAt, "uuid-interrupted");
  assert.deepEqual(h.calls[1].prompts[0].message.content, [{ type: "text", text: "next" }]);
  h.calls[1].text("recovered"); h.calls[1].finish();
  await retry.result();
});

test("the batch's last result waits for Pi's continuation", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("tools")];
  const { stream: first, call: q } = await h.start(history);
  const client = await q.client();
  q.tools(["call-a", "call-b"]);
  const answer = await first.result();
  const [a, b] = [callTool(client, "call-a"), callTool(client, "call-b")];
  let lastDelivered = false;
  b.then(() => { lastDelivered = true; });
  // Sequential tools finish one after the other; only the last one is held back.
  h.bridge.deliver("call-a", [{ type: "text", text: "A" }], false);
  assert.deepEqual((await a).content, [{ type: "text", text: "A" }]);
  h.bridge.deliver("call-b", [{ type: "text", text: "B" }], false);
  await tick(); await tick();
  assert.equal(lastDelivered, false);
  const next = h.stream([...history, answer, result("call-a", "A"), result("call-b", "B"), user("steer")]);
  assert.deepEqual((await b).content, [{ type: "text", text: "B" }]);
  assert.equal(q.prompts.at(-1).message.content, "steer");
  assert.equal(h.calls.length, 1);
  q.text("done"); q.finish();
  await next.result();
});

test("a result that differs from what was handed over early rebuilds", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("tools")];
  const { stream: first, call: q } = await h.start(history);
  const client = await q.client();
  q.tools(["call-a", "call-b"]);
  const answer = await first.result();
  void callTool(client, "call-a"); void callTool(client, "call-b");
  h.bridge.deliver("call-a", [{ type: "text", text: "early" }], false);
  const { stream: next, call: rebuilt } = await h.start([...history, answer, result("call-a", "changed later"), result("call-b", "B")]);
  await until(() => q.closed);
  assert.notEqual(rebuilt.options.resume, q.sessionId);
  rebuilt.text("rebuilt"); rebuilt.finish();
  await next.result();
});

test("history rewrites use a new imported session and leave the old session untouched", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const answer = await h.turn([user("old secret")], "old answer"), old = h.saved[0];
  const path = sessions.getSessionPath(old.sessionId, directory), before = readFileSync(path, "utf8");
  const { stream: next, call: rebuilt } = await h.start([user("summary only"), answer, user("next")]);
  const resume = rebuilt.options.resume;
  assert.notEqual(resume, old.sessionId);
  const imported = readFileSync(sessions.getSessionPath(resume, directory), "utf8");
  assert.match(imported, /summary only/); assert.doesNotMatch(imported, /old secret/);
  assert.equal(readFileSync(path, "utf8"), before);
  rebuilt.text("new answer"); rebuilt.finish();
  assert.equal((await next.result()).stopReason, "stop");
});

test("concurrent independent requests do not overwrite main-session state", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const main = h.stream([user("main")]);
  const auxiliary = h.stream([user("summarize")], { sessionId: "summary" }, []);
  await until(() => h.calls.length === 2);
  assert.equal(h.calls[1].options.persistSession, false);
  h.calls[1].text("summary"); h.calls[1].finish();
  await auxiliary.result(); assert.equal(h.saved.length, 0);
  h.calls[0].text("main answer"); h.calls[0].finish();
  await main.result(); assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0].sessionId, h.calls[0].sessionId);
});

test("other requests extending the main history fork its CC session and remove the fork", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("hello")];
  const answer = await h.turn(history, "hello back"), state = structuredClone(h.saved[0]);
  const compaction = h.stream([...history, answer, user("summarize")], { sessionId: "compaction" });
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  assert.equal(h.calls[1].options.resume, state.sessionId);
  assert.equal(h.calls[1].options.forkSession, true);
  h.calls[1].text("summary"); h.calls[1].finish();
  assert.equal((await compaction.result()).stopReason, "stop");
  assert.equal(h.saved.length, 1);
  await until(() => !existsSync(sessions.getSessionPath(h.calls[1].sessionId, directory)));
  assert.equal(existsSync(sessions.getSessionPath(state.sessionId, directory)), true);
  await h.turn([...history, answer, user("again")], "warm", { disableContinuation: true });
  assert.equal(h.calls[2].options.forkSession, true);
  assert.equal(h.saved.length, 1);
  await h.turn([...history, answer, user("again")], "again back");
  assert.equal(h.calls[3].options.resume, state.sessionId);
  assert.equal(h.calls[3].options.forkSession, undefined);
});

test("a side request that imports history removes its private session once Claude Code exits", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const answer = await h.turn([user("hello")], "hello back");
  const { stream: side, call } = await h.start([user("rewritten"), answer, user("summarize")], { disableContinuation: true });
  const path = sessions.getSessionPath(call.options.resume, directory);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  call.text("summary"); call.finish();
  await side.result();
  await until(() => !existsSync(path));
});

test("a replay that stops at a tool call is closed with its fork", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("hello")];
  const answer = await h.turn(history, "hello back");
  const { stream: warm, call: q } = await h.start([...history, answer, user("again")], { disableContinuation: true });
  q.tools(["call-a"]);
  assert.equal((await warm.result()).stopReason, "toolUse");
  await until(() => q.closed);
  await until(() => !existsSync(sessions.getSessionPath(q.sessionId, directory)));
});

test("a side fork whose account check fails removes its fork file", { timeout: 10000 }, async (t) => {
  let checks = 0;
  const h = harness(t, async () => {
    if (checks++) throw new Error("account lookup failed");
    return { apiProvider: "firstParty", subscriptionType: "max" };
  });
  const answer = await h.turn([user("hello")], "hello back");
  const side = await h.stream([user("hello"), answer, user("side")], { sessionId: "side" }).result();
  assert.equal(side.stopReason, "error");
  const fork = h.calls[1].options.sessionId;
  assert.equal(h.calls[1].options.forkSession, true);
  await until(() => !existsSync(sessions.getSessionPath(fork, directory)));
});

test("requests extending the running main query at its tool gap fork there with the tool results", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("tool")];
  const { stream: first, call: q } = await h.start(history);
  q.tools(["call-a"], 20, "uuid-gap");
  const answer = await first.result();
  await until(() => h.saved.length === 1);
  assert.equal(h.saved[0].lastUuid, "uuid-gap");
  const side = h.stream([...history, answer, result("call-a", "side result"), user("side task")], { sessionId: "side" });
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  assert.equal(q.closed, false);
  assert.equal(h.calls[1].options.resume, q.sessionId);
  assert.equal(h.calls[1].options.resumeSessionAt, "uuid-gap");
  assert.equal(h.calls[1].options.forkSession, true);
  const [toolResult, text] = h.calls[1].prompts[0].message.content;
  assert.equal(toolResult.type, "tool_result"); assert.equal(toolResult.tool_use_id, "call-a");
  assert.deepEqual(text, { type: "text", text: "side task" });
  h.calls[1].text("side done"); h.calls[1].finish();
  assert.equal((await side.result()).stopReason, "stop");
});

test("diverging history at a tool gap stops the old main query so later turns resume", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("compact me")];
  const { stream: first, call: oldQuery } = await h.start(history);
  oldQuery.tools(["call-compact"], 20, "uuid-gap");
  await first.result();

  // Compaction replaces history so it no longer extends the paused tool-gap query.
  const compacted = [user("compacted summary")];
  const { stream: second, call: secondCall } = await h.start(compacted);
  assert.equal(oldQuery.closed, true);
  assert.equal(secondCall.options.persistSession, true);
  secondCall.text("after compact"); secondCall.finish();
  const secondAnswer = await second.result();
  assert.equal(secondAnswer.stopReason, "stop");

  // The next turn resumes the new main session instead of rebuilding every turn.
  const thirdAnswer = await h.turn([...compacted, secondAnswer, user("follow up")], "resumed");
  assert.equal(h.calls[2].options.resume, secondCall.sessionId);
  assert.equal(h.calls[2].options.forkSession, undefined);
  assert.equal(thirdAnswer.stopReason, "stop");
});

test("continuing a concurrent same-session tool gap leaves the paused main query intact", { timeout: 10000 }, async (t) => {
  const h = harness(t), mainHistory = [user("main task")];
  const mainTurn = h.stream(mainHistory);
  await until(() => h.calls.length === 1);
  const mainQuery = h.calls[0];

  // Start a concurrent same-session request while main is still streaming, then pause both at tool gaps.
  const forkHistory = [user("fork task")];
  const forkTurn = h.stream(forkHistory);
  await until(() => h.calls.length === 2);
  const forkQuery = h.calls[1];
  const forkClient = await forkQuery.client();
  mainQuery.tools(["call-main"]);
  await mainTurn.result();
  forkQuery.tools(["call-fork"]);
  const forkAnswer = await forkTurn.result();
  const forkMcp = callTool(forkClient, "call-fork");

  // Continuing the fork must resume the fork query and leave the paused main query open.
  const forkCont = h.stream([...forkHistory, forkAnswer, result("call-fork", "fork output")]);
  assert.equal((await forkMcp).content[0].text, "fork output");
  assert.equal(mainQuery.closed, false);
  assert.equal(h.calls.length, 2);
  forkQuery.tools(["call-fork-2"]);
  const forkAnswer2 = await forkCont.result();

  // Rebuilding the fork on a configuration change must stop only the fork and keep the paused main query open.
  const forkRebuild = h.stream([...forkHistory, forkAnswer, result("call-fork", "fork output"), forkAnswer2, result("call-fork-2", "fork output 2")], { maxTokens: 1024 });
  await until(() => h.calls.length === 3);
  await until(() => forkQuery.closed);
  assert.equal(mainQuery.closed, false);
  h.calls[2].text("fork rebuilt"); h.calls[2].finish();
  assert.equal((await forkRebuild.result()).stopReason, "stop");
});

test("a paused main query whose CLI is still exiting is forked instead of resumed in place", { timeout: 10000 }, async (t) => {
  const h = harness(t), u1 = user("turn 1");
  const a1 = await h.turn([u1], "answer 1");
  await until(() => h.calls[0].closed);

  // Second turn resumes the same CC session and pauses at a tool gap with a slow exit.
  const { stream: second, call: paused } = await h.start([u1, a1, user("turn 2")]);
  assert.equal(paused.options.resume, h.calls[0].sessionId);
  let releaseInterrupt;
  paused.interrupt = () => new Promise((resolve) => { releaseInterrupt = resolve; });
  paused.tools(["call-2"]);
  await second.result();

  // A diverging history that still matches the earlier checkpoint must fork while the old CLI is exiting.
  const { stream: third, call: branched } = await h.start([u1, a1, user("branch 2")]);
  assert.equal(paused.closed, false);
  assert.equal(branched.options.resume, h.calls[0].sessionId);
  assert.equal(branched.options.forkSession, true);
  releaseInterrupt();
  await until(() => paused.closed);
  branched.text("branched"); branched.finish();
  assert.equal((await third.result()).stopReason, "stop");
});

test("compact stops only the main query and leaves independent side/fork requests running", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const { stream: mainTurn, call: mainQuery } = await h.start([user("main")]);
  mainQuery.tools(["call-main"]);
  await mainTurn.result();

  const { stream: sideTurn, call: sideQuery } = await h.start([user("side")], { sessionId: "side" });
  h.bridge.compact();
  await until(() => mainQuery.closed);
  assert.equal(sideQuery.closed, false);
  sideQuery.text("side ok"); sideQuery.finish();
  assert.equal((await sideTurn.result()).stopReason, "stop");
});

test("compact invalidates a pre-compaction main request awaiting onPayload without killing side or fork continuations", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  // Start a main query and a concurrent same-session fork, then pause the fork at a tool gap.
  const mainTurn = h.stream([user("main")]);
  await until(() => h.calls.length === 1);
  const forkHistory = [user("fork")];
  const forkTurn = h.stream(forkHistory);
  await until(() => h.calls.length === 2);
  const forkQuery = h.calls[1];
  const forkClient = await forkQuery.client();
  h.calls[0].text("main done"); h.calls[0].finish();
  await mainTurn.result();
  forkQuery.tools(["call-fork"]);
  const forkAnswer = await forkTurn.result();
  const forkMcp = callTool(forkClient, "call-fork");

  let releaseStaleMain, releaseForkCont, releaseSide;
  const staleMain = h.stream([user("before compact")], { onPayload: () => new Promise((resolve) => { releaseStaleMain = resolve; }) });
  const forkCont = h.stream([...forkHistory, forkAnswer, result("call-fork", "fork output")], {
    onPayload: () => new Promise((resolve) => { releaseForkCont = resolve; }),
  });
  const sideTurn = h.stream([user("side")], { sessionId: "side", onPayload: () => new Promise((resolve) => { releaseSide = resolve; }) });
  await until(() => releaseStaleMain && releaseForkCont && releaseSide);

  h.bridge.compact();
  releaseStaleMain();
  releaseForkCont();
  releaseSide();

  assert.match((await staleMain.result()).errorMessage, /session context changed/);
  assert.equal((await forkMcp).content[0].text, "fork output");
  forkQuery.text("fork ok"); forkQuery.finish();
  assert.equal((await forkCont.result()).stopReason, "stop");
  await until(() => h.calls.length === 3);
  h.calls[2].text("side ok"); h.calls[2].finish();
  assert.equal((await sideTurn.result()).stopReason, "stop");

  const afterCompact = h.stream([user("compacted summary")]);
  await until(() => h.calls.length === 4);
  assert.equal(h.calls[3].options.persistSession, true);
  h.calls[3].text("new main"); h.calls[3].finish();
  assert.equal((await afterCompact.result()).stopReason, "stop");
});

test("a tool-gap point restored after a hard exit resumes at Claude Code's interrupted result", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("tool")];
  const { stream: first, call: q } = await h.start(history);
  q.tools(["call-a"]); q.record(["call-a"]);
  const answer = await first.result();
  await until(() => h.saved.length === 1);
  assert.deepEqual(h.saved[0].pending, ["call-a"]);
  // Pi was killed: the next process restores the persisted gap point without a reset.
  appendToolResults(q.sessionId, "uuid-interrupted", [["call-a", "The tool call was interrupted."]]);
  const restarted = createSecondaryBridge(t, h.query);
  restarted.restore(structuredClone(h.saved[0]));
  const next = streamOn(restarted, [...history, answer, aborted("call-a"), user("next")]);
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  assert.equal(h.calls[1].options.resume, q.sessionId);
  assert.equal(h.calls[1].options.resumeSessionAt, "uuid-interrupted");
  assert.deepEqual(h.calls[1].prompts[0].message.content, [{ type: "text", text: "next" }]);
  h.calls[1].text("done"); h.calls[1].finish();
  await next.result();
});

test("a restored tool-gap point with only part of the batch interrupted rebuilds", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("tools")];
  const { stream: first, call: q } = await h.start(history);
  q.tools(["call-a", "call-b"]); q.record(["call-a", "call-b"]);
  const answer = await first.result();
  await until(() => h.saved.length === 1);
  appendToolResults(q.sessionId, "uuid-partial", [["call-a", "The tool call was interrupted."]]);
  const restarted = createSecondaryBridge(t, h.query);
  restarted.restore(structuredClone(h.saved[0]));
  const next = streamOn(restarted, [...history, answer, result("call-a", "a"), result("call-b", "b"), user("next")]);
  await until(() => h.calls.length === 2);
  assert.notEqual(h.calls[1].options.resume, q.sessionId);
  h.calls[1].text("done"); h.calls[1].finish();
  await next.result();
});

test("restoring legacy state records the absolute Pi session file path", async () => {
  const { registerClaude } = await jiti.import(join(CUSTOM, "pi/index.ts"));
  const id = "review-main", piSessionFile = join(directory, "relative-session.jsonl");
  const stateDir = join(process.env.XDG_STATE_HOME, "pi", "claude-bridge");
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, `${createHash("sha256").update(id).digest("hex")}.json`);
  writeFileSync(path, JSON.stringify({ piSessionId: id, sessionId: "fixture-cc", cwd: directory, prefix: [] }));
  writeFileSync(piSessionFile, "");
  const handlers = new Map();
  registerClaude({ registerProvider() {}, on: (name, handler) => handlers.set(name, handler) });
  const ctx = { cwd: directory, sessionManager: { getSessionId: () => id, getSessionFile: () => relative(process.cwd(), piSessionFile) } };
  handlers.get("session_start")({ reason: "startup" }, ctx);
  const stored = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(stored.piSessionFile, piSessionFile);
  assert.equal(stored.sessionId, "fixture-cc");
  assert.equal(stored.size, 0);
  assert.equal(stored.points[0].piSessionFile, undefined);
  handlers.get("session_shutdown")();
});

test("a new Session linked to a parent may fork from the parent's resume points but keeps none, and an unreadable parent gives none", async () => {
  const { registerClaude, parentPoints } = await jiti.import(join(CUSTOM, "pi/index.ts"));
  const stateDir = join(process.env.XDG_STATE_HOME, "pi", "claude-bridge");
  mkdirSync(stateDir, { recursive: true });
  const statePath = (id) => join(stateDir, `${createHash("sha256").update(id).digest("hex")}.json`);
  const parentId = "linked-parent", parentFile = join(directory, "linked-parent.jsonl");
  writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: parentId, timestamp: "2026-01-01T00:00:00.000Z", cwd: directory })}\n`);
  const point = { sessionId: "parent-cc", cwd: directory, size: 2, tip: "t", lastUuid: "u" };
  writeFileSync(statePath(parentId), JSON.stringify({ piSessionId: parentId, sessionId: "parent-cc", cwd: directory, size: 2, tip: "t", lastUuid: "u", points: [point, { ...point, sessionId: "pending-cc", pending: ["c"] }] }));
  const ids = (r) => ({ inherited: r.inherited.map((p) => p.sessionId), linked: r.linked.map((p) => p.sessionId) });
  assert.deepEqual(ids(parentPoints({ reason: "new" }, "child", { parentSession: parentFile })), { inherited: [], linked: ["parent-cc"] });
  assert.deepEqual(ids(parentPoints({ reason: "fork", previousSessionFile: parentFile }, "child", undefined)), { inherited: ["parent-cc", "pending-cc"], linked: [] });
  assert.deepEqual(ids(parentPoints({ reason: "new" }, "child", {})), { inherited: [], linked: [] });
  assert.deepEqual(ids(parentPoints({ reason: "resume" }, "child", { parentSession: parentFile })), { inherited: [], linked: ["parent-cc"] });
  // A FIFO with no writer, read in a process of its own so that a blocking open fails the test instead of hanging it.
  const fifo = join(directory, "parent.fifo"), { execFileSync, spawnSync } = require("node:child_process");
  execFileSync("mkfifo", [fifo]);
  const probe = spawnSync(process.execPath, ["-e", `const { createPiJiti } = require(${JSON.stringify(join(__dirname, "pi-loader.cjs"))}); createPiJiti(${JSON.stringify(__filename)}).import(${JSON.stringify(join(CUSTOM, "pi/index.ts"))}).then(({ parentPoints }) => process.stdout.write(JSON.stringify(parentPoints({ reason: "new" }, "child", { parentSession: ${JSON.stringify(fifo)} }))));`], { env: process.env, timeout: 30000, encoding: "utf8" });
  assert.equal(probe.signal, null, "the FIFO did not block");
  assert.deepEqual(JSON.parse(probe.stdout), { inherited: [], linked: [] });
  for (const missing of [join(directory, "missing.jsonl"), directory]) assert.deepEqual(ids(parentPoints({ reason: "new" }, "child", { parentSession: missing })), { inherited: [], linked: [] });
  for (const points of [{}, [null, 1]]) {
    writeFileSync(statePath(parentId), JSON.stringify({ piSessionId: parentId, points }));
    assert.deepEqual(ids(parentPoints({ reason: "new" }, "child", { parentSession: parentFile })), { inherited: [], linked: [] });
  }
  writeFileSync(statePath(parentId), JSON.stringify({ piSessionId: parentId, sessionId: "parent-cc", cwd: directory, size: 2, tip: "t", lastUuid: "u", points: [point] }));
  // The linked Session starts without the parent's points as its own, so its state never names them.
  const handlers = new Map();
  registerClaude({ registerProvider() {}, on: (name, handler) => handlers.set(name, handler) });
  const ctx = { cwd: directory, sessionManager: { getSessionId: () => "linked-child", getSessionFile: () => undefined, getHeader: () => ({ type: "session", id: "linked-child", parentSession: parentFile }) } };
  handlers.get("session_start")({ reason: "new" }, ctx);
  assert.deepEqual(globalThis[Symbol.for("pi-custom:claude-bridges")].get("linked-child").points(), []);
  handlers.get("session_shutdown")();
});

test("a Side Chat's first request forks the parent's Claude Code session when its history matches, and keeps only its own", { timeout: 10000 }, async (t) => {
  const { registerClaude } = await jiti.import(join(CUSTOM, "pi/index.ts"));
  const h = harness(t);
  const u1 = user("first"), a1 = await h.turn([u1], "answer 0");
  const parentState = h.saved.at(-1), stateDir = join(process.env.XDG_STATE_HOME, "pi", "claude-bridge");
  mkdirSync(stateDir, { recursive: true });
  const statePath = (id) => join(stateDir, `${createHash("sha256").update(id).digest("hex")}.json`);
  const parentFile = join(directory, "side-parent.jsonl");
  writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: "side-parent", timestamp: "2026-01-01T00:00:00.000Z", cwd: directory })}\n`);
  writeFileSync(statePath("side-parent"), JSON.stringify({ ...parentState, piSessionId: "side-parent" }));
  const open = (id, reason = "new") => {
    const handlers = new Map(), providers = [];
    registerClaude({ registerProvider: (_name, config) => providers.push(config), on: (name, handler) => handlers.set(name, handler) }, { query: h.query });
    const file = join(directory, `${id}.jsonl`);
    const ctx = { cwd: directory, modelRegistry: {}, sessionManager: { getSessionId: () => id, getSessionFile: () => file, getHeader: () => ({ type: "session", id, parentSession: parentFile }) } };
    // A resumed Session names the session it leaves, never its parent.
    const startup = join(directory, `${id}-startup.jsonl`);
    writeFileSync(startup, `${JSON.stringify({ type: "session", version: 3, id: `${id}-startup`, timestamp: "2026-01-01T00:00:00.000Z", cwd: directory })}\n`);
    handlers.get("session_start")({ reason, previousSessionFile: startup }, ctx);
    t.after(() => handlers.get("session_shutdown")());
    const stream = providers.findLast((config) => config.streamSimple).streamSimple;
    return (messages) => stream(model, ai.normalizeContext({ systemPrompt: "Use Pi tools only.", tools: [tool], messages }), { sessionId: id });
  };
  // Opened as a new Session, or written first and opened as a resumed one.
  for (const [id, messages, forks, reason] of [["side-match", [u1, a1, user("aside")], true], ["side-resumed", [u1, a1, user("aside")], true, "resume"], ["side-other", [user("unrelated"), a1, user("aside")], false]]) {
    const index = h.calls.length, active = open(id, reason)(messages);
    await until(() => h.calls.length === index + 1);
    const { options } = h.calls[index];
    assert.equal(options.forkSession === true && options.resume === parentState.sessionId, forks, id);
    h.calls[index].text("ok"); h.calls[index].finish();
    await active.result();
    const saved = JSON.parse(readFileSync(statePath(id), "utf8"));
    assert.equal([saved, ...saved.points].some((point) => point.sessionId === parentState.sessionId), false, id);
  }
});

test("state of deleted Pi sessions is removed with a Claude Code session no other state uses", async () => {
  const { removeOrphanedStates } = await jiti.import(join(CUSTOM, "pi/index.ts"));
  const root = mkdtempSync(join(tmpdir(), "pi-claude-orphans-")), stateDir = join(root, "state");
  mkdirSync(join(root, "custom-sessions"), { recursive: true }); mkdirSync(stateDir);
  const live = "01a00000-0000-7000-8000-00000000000a";
  const liveFile = join(root, "custom-sessions", `2026-11-01T00-00-00-000Z_${live}.jsonl`);
  const namedFile = join(root, "2026-11-01T00-00-00-000Z_review-main.jsonl");
  writeFileSync(liveFile, ""); writeFileSync(namedFile, "");
  const cc = (id) => { const s = sessions.createSession({ projectPath: directory, sessionId: id }); s.addUserMessage("x"); s.save(); return sessions.getSessionPath(id, directory); };
  const [shared, own, recent, parent] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"].map((id) => ({ id, path: cc(id) }));
  const now = Date.now(), old = new Date(now - 120_000);
  const state = (name, piSessionId, sessionId, mtime = old, points = [], piSessionFile = join(root, `${piSessionId}.jsonl`)) => {
    const path = join(stateDir, `${name}.json`);
    writeFileSync(path, JSON.stringify({ piSessionId, piSessionFile: piSessionFile ?? undefined, sessionId, cwd: directory, size: 0, tip: "", points }));
    utimesSync(path, mtime, mtime);
    return path;
  };
  // The live Session was forked from a deleted one and still holds a point into its CC session.
  const kept = state("live", live, shared.id, old, [{ piSessionId: "01a00000-0000-7000-8000-00000000000e", sessionId: parent.id, cwd: directory, size: 1, tip: "t" }], liveFile);
  const named = state("named", "review-main", shared.id, old, [], namedFile);
  const legacy = state("legacy", "legacy-id", recent.id, old, [], null);
  const forkedFrom = state("parent", "01a00000-0000-7000-8000-00000000000e", parent.id);
  const sharing = state("sharing", "01a00000-0000-7000-8000-00000000000b", shared.id);
  const orphan = state("orphan", "01a00000-0000-7000-8000-00000000000c", own.id);
  const fresh = state("fresh", "01a00000-0000-7000-8000-00000000000d", recent.id, new Date(now));
  removeOrphanedStates(stateDir, now);
  assert.deepEqual([kept, named, legacy, sharing, orphan, fresh, forkedFrom].map(existsSync), [true, true, true, false, false, true, false]);
  assert.deepEqual([shared.path, own.path, recent.path, parent.path].map(existsSync), [true, false, true, true]);
});

test("an empty tool result is imported with Claude Code's no-output placeholder", async () => {
  const { convertPiMessages } = await jiti.import(join(CUSTOM, "core/convert.ts"));
  const { anthropicMessages } = convertPiMessages([
    { role: "assistant", provider: "claude-code", content: [{ type: "toolCall", id: "call-a", name: "bash", arguments: {} }] },
    { role: "toolResult", toolCallId: "call-a", toolName: "bash", content: [], isError: true },
  ], "claude-sonnet-5-5");
  assert.deepEqual(anthropicMessages[1].content, [{ type: "tool_result", tool_use_id: "call-a", content: "(mcp__pi__bash completed with no output)", is_error: true }]);
});

test("thinking keeps its signature only for the model that signed it", async () => {
  const { convertPiMessages } = await jiti.import(join(CUSTOM, "core/convert.ts"));
  const answer = (model) => ({ role: "assistant", provider: "claude-code", model, content: [
    { type: "thinking", thinking: "plan", thinkingSignature: "signed" }, { type: "text", text: "done" }] });
  const { anthropicMessages } = convertPiMessages([user("a"), answer("claude-sonnet-5-5"), user("b"), answer("claude-opus-5-5"), user("c")], "claude-opus-5-5");
  assert.deepEqual(anthropicMessages[1].content, [{ type: "text", text: "done" }]);
  assert.deepEqual(anthropicMessages[3].content, [{ type: "thinking", thinking: "plan", signature: "signed" }, { type: "text", text: "done" }]);
});

test("/tree, a restart and a fork resume an earlier point instead of rebuilding", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const u1 = user("first"), a1 = await h.turn([u1], "answer 0");
  const u2 = user("second"); await h.turn([u1, a1, u2], "answer 1");
  const first = h.saved.find((state) => state.size === 2), state = structuredClone(h.saved.at(-1));
  assert.equal(state.points.length, 2);
  // /tree back to the first answer, then a new prompt.
  h.bridge.navigate();
  await h.turn([u1, a1, user("other")], "branch");
  assert.deepEqual([h.calls[2].options.resume, h.calls[2].options.resumeSessionAt, h.calls[2].options.forkSession], [first.sessionId, first.lastUuid, true]);
  // A restarted Pi and a forked Session find the points in the state files.
  for (const [i, restored] of [[3, (b) => b.restore(state)], [4, (b) => b.restore(undefined, state.points)]]) {
    const other = createSecondaryBridge(t, h.query);
    restored(other);
    const next = streamOn(other, [u1, a1, user("again")]);
    await until(() => h.calls.length === i + 1);
    assert.deepEqual([h.calls[i].options.resumeSessionAt, h.calls[i].options.forkSession], [first.lastUuid, true]);
    h.calls[i].text("again"); h.calls[i].finish(); await next.result();
  }
});

test("a history changed after a resume point keeps Claude Code's records up to it", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const u1 = user("first"), a1 = await h.turn([u1], "answer 0");
  const u2 = user("second"); await h.turn([u1, a1, u2], "answer 1");
  const first = h.saved.find((state) => state.size === 2);
  // The second answer was edited: no point continues, but the first one is still a prefix.
  const edited = { ...a1, content: [{ type: "text", text: "edited answer" }] };
  const next = h.stream([u1, a1, u2, edited, user("third")]);
  await until(() => h.calls.length === 3 && h.calls[2].prompts.length === 1);
  const options = h.calls[2].options;
  assert.notEqual(options.resume, first.sessionId);
  assert.equal(options.resumeSessionAt, undefined);
  assert.equal(options.forkSession, undefined);
  const records = readFileSync(sessions.getSessionPath(options.resume, directory), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const at = records.findIndex((r) => r.uuid === first.lastUuid);
  assert.ok(at >= 0, "the kept prefix ends at the point's record");
  assert.deepEqual(records.slice(at + 1).map((r) => r.message?.content).filter(Boolean).map((c) => JSON.stringify(c)).join(" ").match(/second|edited answer/g), ["second", "edited answer"]);
  assert.equal(records[at + 1].parentUuid, first.lastUuid);
  assert.ok(records.every((r) => !r.sessionId || r.sessionId === options.resume));
  assert.deepEqual(h.calls[2].prompts[0].message.content, [{ type: "text", text: "third" }]);
  h.calls[2].text("done"); h.calls[2].finish();
  await next.result();
});

test("an Agent forked with the caller's context starts from the caller's CC session", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("hello")];
  const answer = await h.turn(history, "hello back"), childSaved = [];
  const child = createSecondaryBridge(t, h.query, { sessionId: () => "child", save: (state) => childSaved.push(state), forkSources: () => h.bridge.points() });
  const stream = streamOn(child, [...history, answer, user("forked task")], { sessionId: "child" });
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  assert.equal(h.calls[1].options.resume, h.saved[0].sessionId);
  assert.equal(h.calls[1].options.forkSession, true);
  h.calls[1].text("child done"); h.calls[1].finish();
  await stream.result();
  assert.equal(childSaved[0].sessionId, h.calls[1].sessionId);
  assert.equal(existsSync(sessions.getSessionPath(h.calls[1].sessionId, directory)), true);
});

test("unknown tool names are left to Claude Code instead of ending the turn", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const { stream, call: q } = await h.start([user("run it")]);
  q.tools([{ id: "call-x", name: "mcp:pi__echo", partialJson: "{}" }], 5);
  q.text("retried"); q.finish();
  const answer = await stream.result();
  assert.equal(answer.stopReason, "stop");
  assert.deepEqual(answer.content, [{ type: "text", text: "retried" }]);
  // Both API calls count toward output and cost; context tokens come from the last call.
  const single = ai.calculateCost(model, { input: 7, output: 0, cacheRead: 2000, cacheWrite: 40, totalTokens: 0, cost: {} });
  assert.equal(answer.usage.output, 17);
  assert.equal(answer.usage.totalTokens, 2059);
  assert.ok(Math.abs(answer.usage.cost.cacheRead - 2 * single.cacheRead) < 1e-12);
});

test("a tool gap with an unknown tool name is not a resume point until the results are recorded", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const { stream: first, call: q } = await h.start([user("run both")]);
  q.tools([{ id: "call-a", name: "mcp__pi__echo" }, { id: "call-x", name: "mcp:pi__echo" }], 5);
  q.record(["call-a", "call-x"]);
  const answer = await first.result();
  assert.equal(answer.stopReason, "toolUse");
  await tick(); await tick();
  assert.equal(h.saved.length, 0);
});

// A streamed attempt Claude Code never records: text, then a call whose input never streamed, up to message_stop.
function droppedAttempt(q, id = "call-empty") {
  q.event({ type: "message_start", message: { id: "msg-dropped", model: model.id, usage: { input_tokens: 7 } } });
  q.event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  q.event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "dropped draft" } });
  q.event({ type: "content_block_stop", index: 0 });
  q.event({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id, name: "mcp__pi__echo", input: {} } });
  q.event({ type: "content_block_stop", index: 1 });
  q.event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } });
  q.event({ type: "message_stop" });
}
const fallbackRecord = (q, id = "call-b") => q.emit({ type: "assistant", uuid: "uuid-fallback", message: { id: "msg-fallback", model: model.id, usage: { input_tokens: 7, output_tokens: 9 },
  content: [{ type: "tool_use", id, name: "mcp__pi__echo", input: { value: id } }] } });

test("a streamed attempt Claude Code drops and sends again without streaming reaches Pi once, as sent again", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("run it")];
  const { stream: first, call: q } = await h.start(history);
  const client = await q.client();
  let ended = false; void first.result().then(() => { ended = true; });
  droppedAttempt(q);
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(ended, false, "the unrecorded call is not handed over");
  fallbackRecord(q);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const called = callTool(client, "call-b");
  for (let i = 0; i < 20; i++) await tick();
  t.mock.timers.tick(5000);
  const answer = await first.result();
  assert.equal(answer.stopReason, "toolUse");
  assert.deepEqual(answer.content, [{ type: "toolCall", id: "call-b", name: "echo", arguments: { value: "call-b" } }]);
  const second = h.stream([...history, answer, result("call-b", "done")]);
  assert.equal((await called).content[0].text, "done");
  q.text("finished"); q.finish();
  assert.deepEqual((await second.result()).content, [{ type: "text", text: "finished" }]);
  assert.equal(h.calls.length, 1);
});

test("a dropped attempt sent again with streaming leaves only the kept one", { timeout: 10000 }, async (t) => {
  const h = harness(t), { stream, call: q } = await h.start([user("run it")]);
  droppedAttempt(q);
  q.tools(["call-b"]);
  const answer = await stream.result();
  assert.equal(answer.stopReason, "toolUse");
  assert.deepEqual(answer.content, [{ type: "toolCall", id: "call-b", name: "echo", arguments: { value: "call-b" } }]);
  assert.ok(h.traces.some((line) => line.startsWith("discarded msg-dropped")));
});

test("a dropped text answer is replaced by the one Claude Code kept without streaming", { timeout: 10000 }, async (t) => {
  const h = harness(t), { stream, call: q } = await h.start([user("say it")]);
  q.event({ type: "message_start", message: { id: "msg-dropped", model: model.id, usage: { input_tokens: 7 } } });
  q.event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  q.event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "dropped draft" } });
  q.emit({ type: "assistant", uuid: q.uuid, message: { id: "msg-kept", model: model.id, stop_reason: "end_turn", usage: { input_tokens: 7, output_tokens: 3 }, content: [{ type: "text", text: "kept answer" }] } });
  q.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
  const answer = await stream.result();
  assert.equal(answer.stopReason, "stop");
  assert.deepEqual(answer.content, [{ type: "text", text: "kept answer" }]);
});

test("an attempt whose first block Claude Code kept still drops its unrecorded tool call when sent again", { timeout: 10000 }, async (t) => {
  const h = harness(t), { stream, call: q } = await h.start([user("run it")]);
  q.event({ type: "message_start", message: { id: "msg-dropped", model: model.id, usage: { input_tokens: 7 } } });
  q.event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  q.event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "kept draft" } });
  q.emit({ type: "assistant", uuid: q.uuid, message: { id: "msg-dropped", content: [{ type: "text", text: "kept draft" }] } });
  q.event({ type: "content_block_stop", index: 0 });
  q.event({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call-empty", name: "mcp__pi__echo", input: {} } });
  q.tools(["call-b"]);
  const answer = await stream.result();
  assert.deepEqual(answer.content, [{ type: "toolCall", id: "call-b", name: "echo", arguments: { value: "call-b" } }]);
});

test("a dropped attempt that Claude Code answers with text it did not stream ends with that text", { timeout: 10000 }, async (t) => {
  const h = harness(t), { stream, call: q } = await h.start([user("run it")]);
  droppedAttempt(q);
  q.emit({ type: "assistant", uuid: q.uuid, message: { id: "msg-kept", model: model.id, stop_reason: "end_turn", content: [{ type: "text", text: "kept answer" }] } });
  q.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
  const answer = await stream.result();
  assert.equal(answer.stopReason, "stop");
  assert.deepEqual(answer.content, [{ type: "text", text: "kept answer" }]);
});

test("an unrecorded tool call never reaches Pi, also without message_stop, nor in an aborted response", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const cut = await h.start([user("run it")]);
  cut.call.begin();
  cut.call.event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: {} } });
  cut.call.event({ type: "content_block_stop", index: 0 });
  cut.call.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
  const ended = await cut.stream.result();
  assert.equal(ended.stopReason, "error");
  assert.deepEqual(ended.content, []);
  const controller = new AbortController(), held = await h.start([user("run it again")], { signal: controller.signal });
  droppedAttempt(held.call);
  for (let i = 0; i < 20; i++) await tick();
  controller.abort();
  const aborted = await held.stream.result();
  assert.equal(aborted.stopReason, "aborted");
  assert.deepEqual(aborted.content, []);
});

test("a recorded tool call reaches Pi only at its message's stop", { timeout: 10000 }, async (t) => {
  const h = harness(t), { stream, call: q } = await h.start([user("run it")]);
  q.begin();
  q.event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: {} } });
  q.emit({ type: "assistant", uuid: "uuid-tools", message: { id: "msg-test", content: [{ type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: { value: "call-a" } }] } });
  q.event({ type: "content_block_stop", index: 0 });
  q.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
  const ended = await stream.result();
  assert.equal(ended.stopReason, "error");
  assert.deepEqual(ended.content, []);
});

test("a message Claude Code kept without streaming comes before the next one it streams", { timeout: 10000 }, async (t) => {
  const h = harness(t), { stream, call: q } = await h.start([user("say it")]);
  q.emit({ type: "assistant", uuid: q.uuid, message: { id: "msg-kept", model: model.id, stop_reason: "tool_use", content: [{ type: "text", text: "before the call" }] } });
  q.emit({ type: "assistant", uuid: q.uuid, message: { id: "msg-kept", model: model.id, stop_reason: "tool_use", content: [{ type: "tool_use", id: "call-x", name: "Bash", input: {} }] } });
  q.text("final"); q.finish();
  assert.deepEqual((await stream.result()).content, [{ type: "text", text: "before the call" }, { type: "text", text: "final" }]);
});

test("a dropped attempt's refusal does not stand for the kept answer, and a kept refusal stands", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const attempt = (q, kept) => {
    q.event({ type: "message_start", message: { id: "msg-dropped", model: model.id, usage: { input_tokens: 7 } } });
    q.event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    q.event({ type: "content_block_stop", index: 0 });
    q.event({ type: "message_delta", delta: { stop_reason: kept === "end_turn" ? "refusal" : "end_turn" }, usage: { output_tokens: 1 } });
    q.event({ type: "message_stop" });
    q.emit({ type: "assistant", uuid: q.uuid, message: { id: "msg-kept", model: model.id, stop_reason: kept, content: [{ type: "text", text: "kept answer" }] } });
    q.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
  };
  const first = await h.start([user("say it")]);
  attempt(first.call, "end_turn");
  const answer = await first.stream.result();
  assert.equal(answer.stopReason, "stop");
  assert.deepEqual(answer.content, [{ type: "text", text: "kept answer" }]);
  const second = await h.start([user("say it again")]);
  attempt(second.call, "refusal");
  assert.equal((await second.stream.result()).stopReason, "error");
});

test("a tool call waits for Claude Code's record of every block of its message", { timeout: 10000 }, async (t) => {
  const h = harness(t), { stream, call: q } = await h.start([user("run it")]);
  let ended = false; void stream.result().then(() => { ended = true; });
  q.begin();
  q.event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: {} } });
  q.emit({ type: "assistant", uuid: "uuid-tools", message: { id: "msg-test", content: [{ type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: { value: "call-a" } }] } });
  q.event({ type: "content_block_stop", index: 0 });
  q.event({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
  q.event({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "after" } });
  q.event({ type: "content_block_stop", index: 1 });
  q.event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } });
  q.event({ type: "message_stop" });
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(ended, false);
  q.emit({ type: "assistant", uuid: "uuid-tools", message: { id: "msg-test", content: [{ type: "text", text: "after" }] } });
  const answer = await stream.result();
  assert.equal(answer.stopReason, "toolUse");
  assert.deepEqual(answer.content.map((b) => b.type), ["toolCall", "text"]);
});

test("messages Claude Code kept without streaming are replayed one by one, the last one's stop standing", { timeout: 10000 }, async (t) => {
  const h = harness(t), { stream, call: q } = await h.start([user("say it")]);
  q.emit({ type: "assistant", uuid: q.uuid, message: { id: "msg-one", model: model.id, stop_reason: "tool_use", content: [{ type: "text", text: "before" }] } });
  q.emit({ type: "assistant", uuid: q.uuid, message: { id: "msg-one", model: model.id, stop_reason: "tool_use", content: [{ type: "tool_use", id: "call-x", name: "Bash", input: {} }] } });
  q.emit({ type: "assistant", uuid: q.uuid, message: { id: "msg-two", model: model.id, stop_reason: "max_tokens", usage: { input_tokens: 9, output_tokens: 4 }, content: [{ type: "text", text: "cut short" }] } });
  q.emit({ type: "result", subtype: "success", is_error: false, result: "done" });
  const answer = await stream.result();
  assert.equal(answer.stopReason, "length");
  assert.equal(answer.responseId, "msg-two");
  assert.deepEqual(answer.content, [{ type: "text", text: "before" }, { type: "text", text: "cut short" }]);
});

test("Pi runs a tool call with the input Claude Code recorded", { timeout: 10000 }, async (t) => {
  const h = harness(t), { stream, call: q } = await h.start([user("run it")]);
  q.begin();
  q.event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: {} } });
  q.event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"value":"stream' } });
  q.emit({ type: "assistant", uuid: "uuid-tools", message: { id: "msg-test", content: [{ type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: { value: "recorded" } }] } });
  q.event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: 'ed"}' } });
  q.event({ type: "content_block_stop", index: 0 });
  q.event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } });
  q.event({ type: "message_stop" });
  assert.deepEqual((await stream.result()).content.map((b) => b.arguments), [{ value: "recorded" }]);
});

test("a tool call Claude Code never records ends the request as an error, at its limit or at the query's end", { timeout: 10000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness(t);
  const waiting = await h.start([user("run it")]);
  waiting.call.tools([{ id: "call-a", recorded: false }]);
  for (let i = 0; i < 20; i++) await tick();
  t.mock.timers.tick(600_000 - 1);
  for (let i = 0; i < 20; i++) await tick();
  t.mock.timers.tick(1);
  const timedOut = await waiting.stream.result();
  assert.equal(timedOut.stopReason, "error");
  assert.equal(timedOut.errorMessage, "Claude Code did not confirm its tool calls within 600 seconds.");
  assert.equal(timedOut.content.some((b) => b.type === "toolCall"), false);
  const ending = await h.start([user("run it again")]);
  ending.call.tools([{ id: "call-b", recorded: false }]); ending.call.finish();
  const ended = await ending.stream.result();
  assert.match(ended.errorMessage, /finished without a complete streamed response/);
  assert.equal(ended.content.some((b) => b.type === "toolCall"), false);
});

test("PI_CLAUDE_BRIDGE_TRACE traces event types, ids and lengths to its file, never content", { timeout: 10000 }, async (t) => {
  const file = join(directory, "trace.log"), h = harness(t);
  process.env.PI_CLAUDE_BRIDGE_TRACE = file;
  t.after(() => { delete process.env.PI_CLAUDE_BRIDGE_TRACE; });
  const bridge = createSecondaryBridge(t, h.query);
  const stream = streamOn(bridge, [user("secret question")]);
  await until(() => h.calls.length === 1);
  h.calls[0].text("secret answer"); h.calls[0].finish();
  assert.equal((await stream.result()).stopReason, "stop");
  const lines = readFileSync(file, "utf8");
  assert.match(lines, /stream message_start msg-test/);
  assert.match(lines, /record msg-test text/);
  assert.match(lines, /block text length=13/);
  assert.doesNotMatch(lines, /secret/);
  assert.equal((statSync(file).mode & 0o777).toString(8), "600");
});

test("SDK errors, early abort and malformed schemas terminate rather than hang", { timeout: 10000 }, async (t) => {
  const h = harness(t), controller = new AbortController(); controller.abort();
  assert.equal((await h.stream([user("abort")], { signal: controller.signal }).result()).stopReason, "aborted");
  assert.equal(h.calls.length, 0);
  const invalid = h.stream([user("invalid")], {}, [{ ...tool, parameters: { type: "string" } }]);
  assert.match((await invalid.result()).errorMessage, /must be an object schema/);
  const failed = h.stream([user("failure")]);
  await until(() => h.calls.length === 1);
  h.calls[0].emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["transport failed"] });
  assert.equal((await failed.result()).errorMessage, "Claude Code: server_error\ntransport failed");
  await until(() => h.calls[0].closed);
  assert.equal(h.saved.length, 0);
});

test("errors name their retry class from Claude Code's structured signals", async (t) => {
  const h = harness(t);
  const typed = (error, text, status) => (call) => {
    if (status) call.emit({ type: "rate_limit_event", rate_limit_info: { status } });
    call.emit({ type: "assistant", error, message: { content: [{ type: "text", text }] } });
    // A rejected request's result follows with its status.
    if (error === "invalid_request") call.emit({ type: "result", subtype: "success", is_error: true, result: text, api_error_status: 400 });
  };
  for (const [label, fail, retryable] of [
    ["dropped connection", typed("server_error", "API Error: Connection dropped (ECONNRESET)"), true],
    ["overload", typed("overloaded", "API Error: 529 Overloaded"), true],
    ["throttle", typed("rate_limit", "API Error: Rate limit reached", "allowed_warning"), true],
    ["reached plan limit", typed("rate_limit", "You've hit your weekly limit · resets Mon 9am", "rejected"), false],
    ["reached spend cap", typed("rate_limit", "You're out of usage credits", "rejected"), false],
    ["limit wording without a rejected event", typed("rate_limit", "You've hit your weekly limit"), true],
    ["organization policy", typed("rate_limit", "Your usage allocation has been disabled by your admin"), false],
    ["unknown", typed("unknown", "Something odd"), true],
    ["authentication", typed("authentication_failed", "Please run /login"), false],
    ["invalid request", typed("invalid_request", "API Error: 400 messages: text content blocks must be non-empty"), false],
    ["billing", typed("billing_error", "Credit balance is too low"), false],
    ["model", typed("model_not_found", "There's an issue with the selected model"), false],
    ["execution error", (call) => call.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Aborted by user"] }), true],
    ["process exit", (call) => call.fail(new Error("Claude Code process exited with code 1")), true],
    ["incomplete stream", (call) => call.emit({ type: "result", subtype: "success", is_error: false, result: "" }), true],
    ["closed stream", (call) => call.close(), true],
    ["unsupported stream", (call) => { call.begin(); call.event({ type: "content_block_start", index: 0, content_block: { type: "future_block" } }); }, false],
  ]) {
    const response = h.stream([user(label)]);
    const index = h.calls.length;
    await until(() => h.calls.length === index + 1);
    fail(h.calls[index]);
    const answer = await response.result();
    assert.equal(answer.stopReason, "error", label);
    assert.equal(ai.isRetryableAssistantError(answer), retryable, `${label}: ${answer.errorMessage}`);
    assert.equal(ai.isContextOverflow(answer, model.contextWindow), false, label);
  }
});

test("a resume rejected before init retries by rebuilding, never at the same point", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const u1 = user("first"), a1 = await h.turn([u1], "answer 0");
  const u2 = user("second"), a2 = await h.turn([u1, a1, u2], "answer 1");
  const history = [u1, a1, u2, a2, user("third")], resumes = [];
  h.initless();
  // The saved point is rejected, then the prefix session cut at the first point; Pi's retries then rebuild.
  for (const i of [2, 3, 4]) {
    const response = h.stream(history);
    await until(() => h.calls.length === i + 1);
    const call = h.calls[i];
    resumes.push(call.options.resume);
    assert.equal(call.options.resumeSessionAt, i === 2 ? h.saved.at(-1).lastUuid : undefined);
    if (i === 3) assert.ok(h.traces.includes("prefix: Pi history changed after a resume point"));
    call.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [`No message found with message.uuid of: ${call.options.resumeSessionAt}`] });
    const answer = await response.result();
    assert.equal(ai.isRetryableAssistantError(answer), true, answer.errorMessage);
    assert.equal(h.calls.length, i + 1);
  }
  assert.equal(new Set(resumes).size, 3);
  // After a restart, the rejected points are gone from the saved state.
  const restarted = harness(t);
  restarted.bridge.restore(h.saved.cleared === h.saved.length ? undefined : structuredClone(h.saved.at(-1)));
  const { stream: response, call } = await restarted.start(history);
  assert.deepEqual(restarted.traces.filter((line) => !SDK_TRACE.test(line)), ["rebuild: Pi history changed or no saved session"]);
  call.text("rebuilt"); call.finish();
  await response.result();
});

test("Pi's text reaches Claude Code verbatim, without command dispatch or file expansion", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const stream = h.stream([user("/cost @/etc/hosts")]);
  await until(() => h.calls.length === 1 && h.calls[0].prompts.length === 1);
  assert.equal(h.calls[0].options.verbatimPrompts, true);
  assert.deepEqual(h.calls[0].prompts[0].message.content, [{ type: "text", text: "/cost @/etc/hosts" }]);
  h.calls[0].text("ok"); h.calls[0].finish();
  await stream.result();
});

test("refusals and safety stops end as errors Pi does not retry; a full context window ends as length", async (t) => {
  const h = harness(t);
  const stopWith = async (reason, details) => {
    const response = h.stream([user(reason)]);
    const index = h.calls.length;
    await until(() => h.calls.length === index + 1);
    const q = h.calls[index];
    q.begin();
    q.event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    q.event({ type: "content_block_stop", index: 0 });
    q.event({ type: "message_delta", delta: { stop_reason: reason, ...details && { stop_details: details } }, usage: { output_tokens: 1 } });
    q.event({ type: "message_stop" });
    q.finish();
    return response.result();
  };
  const refused = await stopWith("refusal", { type: "refusal", explanation: "This request asks for harmful content." });
  assert.equal(refused.stopReason, "error");
  assert.match(refused.errorMessage, /This request asks for harmful content\./);
  assert.equal(ai.isRetryableAssistantError(refused), false);
  const retryWords = await stopWith("refusal", { type: "refusal", explanation: "I cannot help bypass rate limits." });
  assert.equal(retryWords.stopReason, "error");
  assert.equal(ai.isRetryableAssistantError(retryWords), false);
  const bare = await stopWith("refusal");
  assert.equal(bare.stopReason, "error");
  assert.equal(ai.isRetryableAssistantError(bare), false);
  const flagged = await stopWith("sensitive");
  assert.equal(flagged.stopReason, "error");
  assert.match(flagged.errorMessage, /safety filter/i);
  assert.equal(ai.isRetryableAssistantError(flagged), false);
  assert.equal((await stopWith("model_context_window_exceeded")).stopReason, "length");
});

test("Pi's timeout ends a silent Claude Code, but never inside an API message or the tool gap", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const silent = h.stream([user("hang")], { timeoutMs: 50 });
  await until(() => h.calls.length === 1);
  const timedOut = await silent.result();
  assert.match(timedOut.errorMessage, /Claude Code timed out:/);
  assert.equal(ai.isRetryableAssistantError(timedOut), true);
  // A long silence inside an API message (thinking) and in the tool gap is left alone.
  const thinking = h.stream([user("think")], { timeoutMs: 50 });
  await until(() => h.calls.length === 2);
  const q = h.calls[1];
  q.begin();
  await new Promise((resolve) => setTimeout(resolve, 150));
  q.event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: {} } });
  q.event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } });
  q.emit({ type: "assistant", uuid: "uuid-tools", message: { id: "msg-test", content: [{ type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: {} }] } });
  q.event({ type: "content_block_stop", index: 0 });
  q.event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } });
  q.event({ type: "message_stop" });
  const toolUse = await thinking.result();
  assert.equal(toolUse.stopReason, "toolUse");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(q.closed, false);
});

test("context errors enable compaction instead of retrying unchanged history", async (t) => {
  const h = harness(t), { stream, call } = await h.start([user("large")]);
  call.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["prompt is too long: 210000 tokens"] });
  const answer = await stream.result();
  assert.equal(ai.isContextOverflow(answer, model.contextWindow), true);
  assert.equal(ai.isRetryableAssistantError(answer), false);
});

test("an API error result with HTTP status 413 is a context overflow, whatever its text", async (t) => {
  // Claude Code reports a rejected request as an invalid_request assistant message, then a result with its status.
  for (const [status, rejected] of [[413, true], [413, false], [400, true]]) {
    const h = harness(t), { stream, call } = await h.start([user("large")]);
    const text = "Request failed";
    if (rejected) call.emit({ type: "assistant", uuid: "uuid-error", error: "invalid_request", message: { content: [{ type: "text", text }] } });
    call.emit({ type: "result", subtype: "success", is_error: true, result: text, api_error_status: status });
    const answer = await stream.result();
    assert.equal(answer.stopReason, "error");
    assert.equal(ai.isContextOverflow(answer), status === 413, `${status} ${rejected}`);
    const base = rejected ? `Claude Code: invalid_request\n${text}` : text;
    assert.equal(answer.errorMessage, status === 413 ? `context_length_exceeded: ${base}` : base);
  }
});

test("usage-credit rejections never retry or launch subsequent requests", async (t) => {
  const h = harness(t), { stream, call } = await h.start([user("billing")]);
  call.emit({ type: "assistant", error: "rate_limit", message: {
    content: [{ type: "text", text: "429: third-party apps now draw from your extra usage" }],
  } });
  const answer = await stream.result();
  assert.equal(answer.stopReason, "error");
  assert.equal(ai.isRetryableAssistantError(answer), false);
  assert.equal((await h.stream([user("blocked retry")]).result()).stopReason, "error");
  assert.equal(h.calls.length, 1);
});

test("usage-credit events stop generation and block later requests, including a tool-gap event", { timeout: 3000 }, async (t) => {
  for (const gap of [false, true]) {
    const h = harness(t), history = [user("credits")], { stream, call: q } = await h.start(history);
    let answer, pending;
    if (gap) {
      const client = await q.client();
      q.tools(["call-a"]); answer = await stream.result();
      pending = callTool(client, "call-a");
      await tick();
    }
    q.emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } });
    await tick();
    await until(() => q.closed);
    if (pending) assert.equal((await pending).isError, true);
    else {
      answer = await stream.result();
      assert.equal(answer.stopReason, "error");
      assert.equal(ai.isRetryableAssistantError(answer), false);
    }
    h.bridge.reset();
    const next = await h.stream(gap ? [...history, answer, result("call-a", "done")] : history).result();
    assert.match(next.errorMessage, /Claude Code billing/);
    assert.equal(h.calls.length, 1);
    // A tool gap's resume point is taken back when the query stops.
    assert.equal(h.saved.cleared ?? 0, h.saved.length);
  }
});

test("usage-credit stop closes concurrent initialization and pending MCP results", async (t) => {
  let checks = 0, finishCheck;
  const h = harness(t, () => ++checks === 2
    ? new Promise((resolve) => { finishCheck = resolve; })
    : Promise.resolve({ apiProvider: "firstParty", subscriptionType: "max", apiKeySource: "oauth" }));
  const { stream: first } = await h.start([user("active")]);
  const { stream: initializing } = await h.start([user("waiting for auth")], { sessionId: "auxiliary" });
  assert.equal(h.calls[1].prompts.length, 0);
  const { stream: toolStream, call: toolCall } = await h.start([user("pending tool")], { sessionId: "tool-session" });
  const client = await toolCall.client();
  toolCall.tools(["call-a"]); await toolStream.result();
  const pending = callTool(client, "call-a"); await tick();
  h.calls[0].emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } });
  assert.match((await first.result()).errorMessage, /Claude Code billing/);
  assert.match((await initializing.result()).errorMessage, /Claude Code billing/);
  assert.equal((await pending).isError, true);
  assert.ok(h.calls.every((call) => call.closed));
  finishCheck({ apiProvider: "firstParty", subscriptionType: "max" });
  await tick();
  assert.equal(h.calls[1].prompts.length, 0);
});

test("credits_required refuses generation without waiting for an overage charge", async (t) => {
  const h = harness(t), { stream, call } = await h.start([user("credits required")]);
  call.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", errorCode: "credits_required" } });
  const answer = await stream.result();
  assert.match(answer.errorMessage, /Claude Code billing/);
  assert.match(answer.errorMessage, /ensure usage credits are disabled, then restart Pi before retrying\.$/);
  assert.equal(ai.isRetryableAssistantError(answer), false);
  await until(() => call.closed);
});

test("ordinary subscription rate-limit events do not stop responses", async (t) => {
  const h = harness(t), { stream, call } = await h.start([user("plan")]);
  call.emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", isUsingOverage: false } });
  call.text("plan response"); call.finish();
  assert.equal((await stream.result()).stopReason, "stop");
});

test("changed tool declarations rebuild a paused query and none suppresses all tools", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("tool")];
  const { stream: first, call: paused } = await h.start(history);
  paused.tools(["call-a"]); const answer = await first.result();
  const { stream: next, call: rebuilt } = await h.start([...history, answer, result("call-a", "done")], { toolChoice: "none" });
  await until(() => paused.closed);
  assert.deepEqual(rebuilt.options.mcpServers, {});
  rebuilt.text("done"); rebuilt.finish();
  assert.equal((await next.result()).stopReason, "stop");
});

test("thinking budgets, redacted signatures and authentication errors survive the SDK boundary", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  const stream = h.stream([user("think")], { reasoning: "low", maxTokens: 2000, thinkingBudgets: { low: 1200 } });
  await until(() => h.calls.length === 1);
  const q = h.calls[0];
  assert.deepEqual(q.options.thinking, { type: "enabled", budgetTokens: 1200, display: "summarized" });
  assert.equal(q.options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "3200");
  q.begin();
  q.event({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
  q.event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "considering" } });
  q.event({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signed" } });
  q.event({ type: "content_block_stop", index: 0 });
  q.event({ type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque" } });
  q.event({ type: "content_block_stop", index: 1 });
  q.event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } });
  q.event({ type: "message_stop" }); q.finish();
  const answer = await stream.result();
  assert.equal(answer.content[0].thinkingSignature, "signed");
  assert.equal(answer.content[1].redacted, true);
  const imported = h.stream([user("rewritten"), answer, user("continue")]);
  await until(() => h.calls.length === 2);
  const history = readFileSync(sessions.getSessionPath(h.calls[1].options.resume, directory), "utf8");
  const blocks = history.trim().split("\n").map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "assistant")
    .flatMap((entry) => entry.message.content);
  assert.deepEqual(blocks.filter((block) => block.type === "redacted_thinking"), [
    { type: "redacted_thinking", data: "opaque" },
  ]);
  h.calls[1].emit({ type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "Token expired: log in again" }] } });
  assert.match((await imported.result()).errorMessage, /Token expired: log in again/);
  const short = h.stream([user("short thought")], { reasoning: "minimal", maxTokens: 128 });
  await until(() => h.calls.length === 3);
  assert.deepEqual(h.calls[2].options.thinking, { type: "enabled", budgetTokens: 1024, display: "summarized" });
  assert.equal(h.calls[2].options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "2048");
  h.calls[2].text("short answer"); h.calls[2].finish();
  assert.equal((await short.result()).stopReason, "stop");
});

test("session changes during an asynchronous payload hook cannot launch stale requests", { timeout: 10000 }, async (t) => {
  const h = harness(t);
  let resume;
  const pending = h.stream([user("stale")], { onPayload: () => new Promise((resolve) => { resume = resolve; }) });
  h.bridge.reset();
  resume();
  assert.match((await pending.result()).errorMessage, /session context changed/);
  assert.equal(h.calls.length, 0);
});

async function startExtensionSession(runtime) {
  const loaded = await loader.loadExtensions([join(CUSTOM, "pi/index.ts")], directory);
  assert.deepEqual(loaded.errors, []);
  const session = core.SessionManager.inMemory(directory);
  const registry = new core.ModelRegistry(runtime);
  const runner = new core.ExtensionRunner(loaded.extensions, loaded.runtime, directory, session, registry);
  const errors = []; runner.onError((error) => errors.push(error));
  runner.bindCore({}, { getModel: () => undefined, getScopedModels: () => [], isIdle: () => true, isProjectTrusted: () => true, getSignal: () => undefined, hasPendingMessages: () => false });
  await runner.emit({ type: "session_start", reason: "startup" });
  return { session, registry, runner, errors };
}

test("production loader registers the provider and session lifecycle without plugin dependencies", async () => {
  const runtime = await core.ModelRuntime.create({ modelsPath: null, authPath: join(directory, "auth.json"), refreshOnCreate: false });
  const { registry, runner, errors } = await startExtensionSession(runtime);
  const registeredModel = registry.find("claude-code", "claude-haiku-4-5");
  assert.ok(registeredModel);
  let observed;
  const intercepted = await registry.streamSimple(registeredModel,
    { systemPrompt: "Pi prompt", messages: [user("do not send")], tools: [tool] },
    { onPayload: (payload) => { observed = payload; throw new Error("test interception"); } }).result();
  assert.equal(intercepted.errorMessage, "test interception");
  assert.equal(observed.systemPrompt, "Pi prompt");
  assert.deepEqual(observed.tools, [tool]);
  assert.equal(observed.messages[0].content, "do not send");
  await runner.emit({ type: "session_tree", newLeafId: null, oldLeafId: null });
  await runner.emit({ type: "session_shutdown", reason: "new" });
  await runner.emit({ type: "session_start", reason: "new" });
  await runner.emit({ type: "session_shutdown", reason: "quit" });
  runner.invalidate();
  assert.deepEqual(errors, []);
});

test("a Session sharing the model runtime keeps its provider state after another Session ends", async () => {
  const runtime = await core.ModelRuntime.create({ modelsPath: null, authPath: join(directory, "auth.json"), refreshOnCreate: false });
  const main = await startExtensionSession(runtime);
  const child = await startExtensionSession(runtime);
  await child.runner.emit({ type: "session_shutdown", reason: "quit" });
  child.runner.invalidate();
  const registeredModel = main.registry.find("claude-code", "claude-haiku-4-5");
  const badRequest = { systemPrompt: "Pi prompt", messages: [user("do not send")], tools: [{ ...tool, parameters: { type: "string" } }] };
  // The invalid schema stops the request after Session state is read and before Claude Code starts.
  // Requests from an unregistered routing ID, as from a branch summary, or none, as from a consult,
  // must not read the ended Session's ctx.
  for (const options of [{ sessionId: main.session.getSessionId() }, { sessionId: "summary-request" }, {}]) {
    const reply = await main.registry.streamSimple(registeredModel, badRequest, options).result();
    assert.match(reply.errorMessage, /must be an object schema/);
  }
  await main.runner.emit({ type: "session_shutdown", reason: "quit" });
  main.runner.invalidate();
});

test("a turn that spoke through message_user tells Claude Code it gave a visible answer", async (t) => {
  for (const tools of [[tool, { ...tool, name: "message_user" }], [tool]]) {
    const h = harness(t), stream = h.stream([user("hello")], {}, tools);
    await until(() => h.calls.length === 1);
    assert.equal(h.calls[0].options.env.CLAUDE_CODE_TERMINAL_MCP_TOOLS, tools.length > 1 ? "mcp__pi__message_user" : undefined);
    h.calls[0].text("hello"); h.calls[0].finish();
    await stream.result();
  }
});

// The real Claude Code CLI against a fake Messages API on loopback: after message_user, a silent end of the turn gets no
// request for a visible answer with the bridge's setting, and the turn still goes on after the tool.
test("Claude Code asks for no visible answer after message_user, and goes on after it", { timeout: 60000 }, async (t) => {
  const { createServer } = require("node:http");
  const sdk = await import(pathToFileURL(require.resolve("@anthropic-ai/claude-agent-sdk")).href);
  const { z } = await import("zod");
  const sse = (res, events) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  };
  const start = { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } };
  const end = (reason) => [{ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 1 } }, { type: "message_stop" }];
  const call = (id, text) => [{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__pi__message_user", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ text }) } }, { type: "content_block_stop", index: 0 }];
  const text = [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "more" } }, { type: "content_block_stop", index: 0 }];
  // Each main request answers with the next of `replies`; others, as the title request, with text.
  const run = async (env, replies) => {
    const requests = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        if (!req.url.startsWith("/v1/messages") || req.url.includes("count_tokens")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ input_tokens: 1 })); return; }
        const request = JSON.parse(body);
        if (!(request.tools ?? []).some((each) => each.name === "mcp__pi__message_user")) return sse(res, [start, ...text, ...end("end_turn")]);
        requests.push(request);
        sse(res, [start, ...(replies[requests.length - 1] ?? text), ...end(replies[requests.length - 1]?.[0]?.content_block?.type === "tool_use" ? "tool_use" : "end_turn")]);
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const home = mkdtempSync(join(tmpdir(), "cc-terminal-"));
    const pi = sdk.createSdkMcpServer({ name: "pi", tools: [sdk.tool("message_user", "Send the user a message", { text: z.string() }, async () => ({ content: [{ type: "text", text: "Message sent." }] }))] });
    const q = sdk.query({ prompt: "hello", options: { cwd: home, model: "claude-sonnet-4-5", tools: [], mcpServers: { pi }, allowedTools: ["mcp__pi__message_user"], permissionMode: "dontAsk", settingSources: [], persistSession: false,
      env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_API_KEY: "sk-ant-fake", ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_SILENT_TURN_REMINDER: "0", ...env },
      extraArgs: { "strict-mcp-config": null } } });
    for await (const message of q) if (message.type === "result") break;
    return requests;
  };
  const nudged = (requests) => JSON.stringify(requests.at(-1).messages.at(-1)).includes("no visible output");
  const silent = [];
  assert.equal(nudged(await run({}, [call("toolu_1", "hi"), silent])), true, "Claude Code's request for a visible answer");
  const told = await run({ CLAUDE_CODE_TERMINAL_MCP_TOOLS: "mcp__pi__message_user" }, [call("toolu_1", "hi"), silent]);
  assert.equal(told.length, 2);
  assert.equal(nudged(told), false);
  assert.equal((await run({ CLAUDE_CODE_TERMINAL_MCP_TOOLS: "mcp__pi__message_user" }, [call("toolu_1", "hi"), call("toolu_2", "again"), text])).length, 3, "the turn goes on after message_user");
});

test("a rejection whose result never comes stands as it was", async (t) => {
  const h = harness(t);
  const stream = h.stream([user("hello")]);
  await until(() => h.calls.length === 1);
  h.calls[0].emit({ type: "assistant", uuid: "uuid-error", error: "invalid_request", message: { content: [{ type: "text", text: "Request failed" }] } });
  // The CLI exits before its result.
  await tick();
  h.calls[0].fail(new Error("Claude Code process exited with code 1"));
  const answer = await stream.result();
  assert.equal(answer.errorMessage, "Claude Code: invalid_request\nRequest failed");
  assert.equal(ai.isRetryableAssistantError(answer), false);
});

test("output that never matched a strict schema ends at once as an error Pi retries, with its tool calls not run", { timeout: 10000 }, async (t) => {
  const h = harness(t), history = [user("schema")];
  const response = h.stream(history);
  await until(() => h.calls.length === 1);
  const q = h.calls[0], client = await q.client();
  q.begin();
  q.event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-a", name: "mcp__pi__echo", input: {} } });
  q.event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } });
  q.event({ type: "content_block_stop", index: 0 });
  // Claude Code may run a call of the reply before the reply fails; it sends no result then.
  const pending = callTool(client, "call-a");
  q.event({ type: "message_delta", delta: { stop_reason: "schema_enforcement_failed" }, usage: { output_tokens: 1 } });
  const failed = await response.result();
  assert.equal(failed.stopReason, "error");
  assert.equal(failed.errorMessage, "Claude's output did not match a strict schema (schema_enforcement_failed); the request can be sent again");
  assert.equal((await pending).isError, true);
  await until(() => q.closed);
  // Pi sends the request again; the failed reply is not where Claude Code resumes.
  const retry = h.stream(history);
  await until(() => h.calls.length === 2 && h.calls[1].prompts.length === 1);
  assert.equal(h.calls[1].options.resumeSessionAt, undefined);
  h.calls[1].text("done"); h.calls[1].finish();
  assert.equal((await retry.result()).stopReason, "stop");
});
